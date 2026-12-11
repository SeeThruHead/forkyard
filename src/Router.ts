import { Array, Context, Effect, FileSystem, Layer, Path, Record, Result, type Scope, Stream, SubscriptionRef } from "effect"
import type { Port } from "./Ids.ts"

export type Route = { readonly host: string; readonly port: Port; readonly upstream?: string; readonly builtIn?: string }

export const routeId = (host: string) => host.replaceAll("-", "--").replaceAll(".", "-")

export const traefikConfig = (routes: Readonly<Record<string, Route>>, upstreamHost: string) => {
  const entries = Object.values(routes)

  return {
    http: {
      routers: Object.fromEntries(
        entries.map((route) => [routeId(route.host), { rule: `Host(\`${route.host}\`)`, service: route.builtIn ?? routeId(route.host) }])
      ),
      services: Object.fromEntries(
        Array.filterMap(entries, (route) =>
          route.builtIn === undefined
            ? Result.succeed([
                routeId(route.host),
                { loadBalancer: { servers: [{ url: `http://${route.upstream ?? upstreamHost}:${route.port}` }] } }
              ])
            : Result.failVoid
        )
      )
    }
  }
}

const hostsBegin = "# forkyard begin: names for running worktrees, managed by forkyard"
const hostsEnd = "# forkyard end"

const outsideHostsBlock = (content: string) => {
  const start = content.indexOf(hostsBegin)
  const end = content.indexOf(hostsEnd)

  if (start === -1) return content

  if (end === -1) return content

  return content.slice(0, start) + content.slice(end + hostsEnd.length)
}

export const withHostsBlock = (content: string, hosts: ReadonlyArray<string>) => {
  const base = outsideHostsBlock(content).replace(/\n+$/, "")

  if (hosts.length === 0) return `${base}\n`

  return `${base}\n${hostsBegin}\n${hosts.map((host) => `127.0.0.1 ${host}`).join("\n")}\n${hostsEnd}\n`
}

type Layers = { readonly exposed: Readonly<Record<string, Route>>; readonly fallbacks: Readonly<Record<string, Route>> }

const effective = (layers: Layers): Readonly<Record<string, Route>> => ({ ...layers.fallbacks, ...layers.exposed })

type RouteFiles = { readonly file: string; readonly upstreamHost: string; readonly hostsFile?: string | undefined }

const routeTable = Effect.gen(function* () {
  const state = yield* SubscriptionRef.make<Layers>({ exposed: {}, fallbacks: {} })

  const layered = (layer: keyof Layers) => (route: Route) =>
    Effect.acquireRelease(
      SubscriptionRef.update(state, (all) => ({ ...all, [layer]: Record.set(all[layer], route.host, route) })),
      () => SubscriptionRef.update(state, (all) => ({ ...all, [layer]: Record.remove(all[layer], route.host) }))
    ).pipe(Effect.asVoid)

  const router: Router["Service"] = {
    expose: layered("exposed"),
    fallback: layered("fallbacks"),
    routes: SubscriptionRef.get(state).pipe(Effect.map(effective))
  }

  return { router, changes: SubscriptionRef.changes(state).pipe(Stream.map(effective)) }
})

export class Router extends Context.Service<
  Router,
  {
    readonly expose: (route: Route) => Effect.Effect<void, never, Scope.Scope>
    readonly fallback: (route: Route) => Effect.Effect<void, never, Scope.Scope>
    readonly routes: Effect.Effect<Readonly<Record<string, Route>>>
  }
>()("forkyard/Router") {
  static readonly layerInMemory = Layer.effect(
    Router,
    Effect.map(routeTable, (table) => table.router)
  )

  static readonly layer = (options: RouteFiles) =>
    Layer.effect(
      Router,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const table = yield* routeTable

        const writeHosts = Effect.fn("Router.writeHosts")(function* (file: string, hosts: ReadonlyArray<string>) {
          const current = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
          const next = withHostsBlock(current, [...hosts].sort())

          if (next !== current) yield* fs.writeFileString(file, next)
        })

        const write = Effect.fn("Router.write")(
          function* (routes: Readonly<Record<string, Route>>) {
            const temp = `${options.file}.tmp`
            yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
            yield* fs.writeFileString(temp, JSON.stringify(traefikConfig(routes, options.upstreamHost), null, 2))
            yield* fs.rename(temp, options.file)

            if (options.hostsFile) yield* writeHosts(options.hostsFile, Object.keys(routes))
            yield* Effect.annotateCurrentSpan({ "forkyard.routes": Object.keys(routes).length })
          },
          Effect.catchCause((cause) => Effect.logError("could not write the routes; the next change retries", cause))
        )

        yield* table.changes.pipe(Stream.debounce("50 millis"), Stream.runForEach(write), Effect.forkScoped)

        return Router.of(table.router)
      })
    )
}
