import { Effect } from "effect"
import { InfraName } from "../Ids.ts"
import { cmd, type Env, type InfraError, type InfraSpec, type StartRequest, type TenantRequest } from "../Stack.ts"
import { fetchOk, port, readyOrExit, upperSnake } from "./Shared.ts"

export type TemporalTenant = {
  readonly address: string
  readonly httpUrl: string
  readonly uiUrl: string
  readonly namespace: (name: string) => string
}

type Options = {
  readonly name?: string
  readonly scope: "shared" | "worktree"
  readonly namespaces: ReadonlyArray<string>
  readonly env?: (temporal: TemporalTenant) => Env
}

const alreadyExists = (error: InfraError) => /already exists/i.test(error.message)

export const dev = (options: Options): InfraSpec => {
  const name = InfraName.make(options.name ?? "temporal")

  const start = Effect.fn("Temporal.start")(function* ({ tools }: StartRequest) {
    const grpc = yield* port(name)
    const ui = yield* port(name)
    const http = yield* port(name)
    const namespaces = options.scope === "worktree" ? options.namespaces.flatMap((namespace) => ["--namespace", namespace]) : []
    yield* Effect.annotateCurrentSpan({ "server.port": grpc, "forkyard.temporal.ui_port": ui, "forkyard.temporal.http_port": http })

    const started = yield* tools.spawn({
      name,
      run: cmd(
        "temporal",
        "server",
        "start-dev",
        "--ip",
        "127.0.0.1",
        "--port",
        String(grpc),
        "--ui-port",
        String(ui),
        "--http-port",
        String(http),
        "--log-level",
        "warn",
        ...namespaces
      ),
      env: {}
    })

    yield* readyOrExit(started, { infra: name, check: fetchOk(`http://127.0.0.1:${http}/api/v1/namespaces`), within: "60 seconds" })
    yield* readyOrExit(started, { infra: name, check: fetchOk(`http://127.0.0.1:${ui}/`), within: "30 seconds" })

    return { port: grpc, env: { TEMPORAL_HTTP_PORT: String(http) }, routes: { [name]: ui } }
  })

  const tenant = Effect.fn("Temporal.tenant")(function* ({ server, worktree, tools }: TenantRequest) {
    const namespace = (base: string) => (options.scope === "shared" ? `${worktree.id}-${base}` : base)

    const create = (base: string) =>
      tools
        .exec({
          name: "temporal namespace",
          run: cmd("temporal", "operator", "namespace", "create", "--address", `127.0.0.1:${server.port}`, "--namespace", namespace(base)),
          env: {},
          cwd: "/"
        })
        .pipe(
          Effect.scoped,
          Effect.asVoid,
          Effect.catchIf(alreadyExists, () => Effect.void)
        )

    if (options.scope === "shared") yield* Effect.forEach(options.namespaces, create, { discard: true })

    const tenant: TemporalTenant = {
      address: `127.0.0.1:${server.port}`,
      httpUrl: `http://127.0.0.1:${server.env.TEMPORAL_HTTP_PORT}`,
      uiUrl: server.urls[name] ?? "",
      namespace
    }

    yield* Effect.annotateCurrentSpan({
      "server.address": tenant.address,
      "forkyard.temporal.namespaces": options.namespaces.map(namespace).join(", ")
    })

    const defaults: Env = Object.fromEntries([
      ["TEMPORAL_ADDRESS", tenant.address],
      ["TEMPORAL_HTTP_URL", tenant.httpUrl],
      ["TEMPORAL_UI_URL", tenant.uiUrl],
      ...options.namespaces.map((base) => [`TEMPORAL_NAMESPACE_${upperSnake(base)}`, namespace(base)])
    ])

    return { ...defaults, ...options.env?.(tenant) }
  })

  return { name, scope: options.scope, start, tenant }
}
