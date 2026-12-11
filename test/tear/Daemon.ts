import { createServer, request, type Server } from "node:http"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Context, Effect, FileSystem, Layer, Logger, Ref } from "effect"
import { TestClock } from "effect/testing"
import { Activity } from "../../src/Activity.ts"
import { Changes } from "../../src/Changes.ts"
import { DaemonConfig } from "../../src/DaemonConfig.ts"
import * as Database from "../../src/Database.ts"
import { defineStack } from "../../src/Define.ts"
import { EnvResolver } from "../../src/Env.ts"
import { AbsolutePath, BranchSlug, Port, ProjectName, WorktreeId } from "../../src/Ids.ts"
import { InfraHolding } from "../../src/InfraHolding.ts"
import type { InputsHook } from "../../src/Inputs.ts"
import { Instances } from "../../src/Instances.ts"
import { Pins } from "../../src/Pins.ts"
import { ProxyAddress } from "../../src/ProxyAddress.ts"
import { QuietSleep } from "../../src/QuietSleep.ts"
import { Router, routeId } from "../../src/Router.ts"
import { ServiceRunner } from "../../src/ServiceRunner.ts"
import { SharedCheckout } from "../../src/SharedCheckout.ts"
import { SharedServices } from "../../src/SharedServices.ts"
import { Launch, launchOf, type Run, type Stack, type Worktree } from "../../src/Stack.ts"
import { Status } from "../../src/Status.ts"
import { Supervisor } from "../../src/Supervisor.ts"
import { Waker } from "../../src/Waker.ts"
import * as TestHttp from "../layers/Http.ts"
import * as TestProc from "../layers/Proc.ts"

export class Checkout extends Context.Service<Checkout, { readonly worktree: Worktree; readonly sharedRoot: string }>()("tear/Checkout") {}

export class Traffic extends Context.Service<
  Traffic,
  { readonly served: (host: string) => Effect.Effect<void>; readonly ask: (host: string, port: number) => Effect.Effect<number> }
>()("tear/Traffic") {}

const inputs: InputsHook = (target) => Effect.succeed({ paths: [`apps/${target.name}`] })

export const stack: Stack = {
  ...defineStack({
    name: "shop",
    infra: {},
    services: { web: { kind: "http", run: "node web.mjs" } }
  }),
  shared: { ref: "origin/main", sleepAfter: "20 minutes" },
  inputs
}

const gitAnswers: Readonly<Record<string, string>> = {
  "merge-base": "fork-point",
  diff: "",
  "ls-files": "",
  "rev-parse": "c0ffee1234567890"
}

const answers = (run: Run) =>
  Launch.$match(launchOf(run), {
    Command: ({ args }) => gitAnswers[args[0] ?? ""] ?? "",
    Shell: () => ""
  })

const checkouts = Layer.effectContext(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "forkyard-tear-" })
    const sharedDir = `${home}/shared`
    const sharedRoot = `${sharedDir}/shop-shared`

    yield* fs.makeDirectory(`${home}/feature`, { recursive: true })
    yield* fs.makeDirectory(`${sharedRoot}/.git`, { recursive: true })

    const worktree: Worktree = {
      id: WorktreeId.make("feature.shop"),
      project: ProjectName.make("shop"),
      branch: BranchSlug.make("feature"),
      root: AbsolutePath.make(`${home}/feature`),
      profile: "default",
      domain: "feature.shop.localhost",
      proxyPort: Port.make(80)
    }

    const settings = { domain: "localhost", sharedDir, startupConcurrency: 4, otlpUrl: undefined, otlpHeaders: "" }

    return Context.make(Checkout, { worktree, sharedRoot }).pipe(Context.add(DaemonConfig, settings))
  })
).pipe(Layer.provide(NodeFileSystem.layer))

const metricsText = (counts: Readonly<Record<string, number>>) =>
  Object.entries(counts)
    .map(
      ([host, n]) =>
        `traefik_router_requests_total{code="200",method="GET",protocol="http",router="${routeId(host)}@file",service="x"} ${n}`
    )
    .join("\n")

const portOf = (address: ReturnType<Server["address"]>) => {
  if (address === null) return 0

  if (typeof address === "string") return 0

  return address.port
}

const listening = (server: Server) =>
  Effect.callback<number>((resume) => {
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(portOf(server.address()))))
  })

const askOnce = (host: string, port: number) =>
  Effect.callback<number>((resume) => {
    const sent = request({ host: "127.0.0.1", port, path: "/", headers: { host } }, (response) => {
      response.resume()
      resume(Effect.succeed(response.statusCode ?? 0))
    })

    sent.on("error", () => resume(Effect.succeed(0)))
    sent.end()

    return Effect.sync(() => sent.destroy())
  })

const proxyAndTraffic = Layer.effectContext(
  Effect.gen(function* () {
    const counts = yield* Ref.make<Readonly<Record<string, number>>>({})

    const server = createServer((_, response) => {
      response.end(metricsText(Effect.runSync(Ref.get(counts))))
    })

    yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))

    const port = Port.make(yield* listening(server))
    const served = (host: string) => Ref.update(counts, (all) => ({ ...all, [host]: (all[host] ?? 0) + 1 }))
    const proxy = ProxyAddress.of({ port, url: (host) => `http://${host}`, metricsHost: "metrics.localhost" })

    return Context.make(ProxyAddress, proxy).pipe(Context.add(Traffic, Traffic.of({ served, ask: askOnce })))
  })
)

export const daemon = () => {
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
  const proc = TestProc.layer(answers)
  const router = Router.layerInMemory
  const status = Status.layer
  const instances = Instances.layer
  const pins = Pins.layer.pipe(Layer.provide(Database.layer(":memory:")))
  const changes = Changes.layer.pipe(Layer.provide(proc))
  const env = EnvResolver.layer.pipe(Layer.provide(Layer.mergeAll(proc, platform)))
  const waker = Waker.layer.pipe(Layer.provide(router))
  const activity = Activity.layer.pipe(Layer.provide(proxyAndTraffic))

  const runner = ServiceRunner.layer.pipe(
    Layer.provide(Layer.mergeAll(checkouts, proc, router, instances, status, env, TestHttp.layerAlwaysHealthy, platform))
  )

  const sharedServices = SharedServices.layer.pipe(Layer.provide(Layer.mergeAll(instances, router, status)))
  const quietSleep = QuietSleep.layer.pipe(Layer.provide(Layer.mergeAll(waker, activity, pins, status)))
  const checkout = SharedCheckout.layer.pipe(Layer.provide(Layer.mergeAll(checkouts, changes, platform)))
  const infraHolding = Layer.mock(InfraHolding, {})

  const supervisor = Supervisor.layer.pipe(
    Layer.provide(Layer.mergeAll(pins, changes, status, env, platform, infraHolding, quietSleep, runner, checkout, sharedServices))
  )

  return Layer.mergeAll(supervisor, proc, pins, router, checkouts, proxyAndTraffic).pipe(
    Layer.provideMerge(daemonLog),
    Layer.provideMerge(TestClock.layer())
  )
}

export class DaemonLog extends Context.Service<DaemonLog, Ref.Ref<ReadonlyArray<string>>>()("tear/DaemonLog") {}

const secondsOf = (date: Date) => Math.floor(date.getTime() / 1000)

const withoutTempPaths = (text: string) => text.replaceAll(/\/\S*forkyard-tear-\w+/g, "<home>")

const lineOf = (message: unknown) => withoutTempPaths(Array.isArray(message) ? message.join(" ") : String(message))

const daemonLog = Layer.unwrap(
  Effect.gen(function* () {
    const lines = yield* Ref.make<ReadonlyArray<string>>([])

    const remember = Logger.make(({ message, date }) =>
      Effect.runSync(Ref.update(lines, (all) => [...all, `${secondsOf(date)}s ${lineOf(message)}`]))
    )

    return Layer.merge(Layer.succeed(DaemonLog, lines), Logger.layer([remember]))
  })
)
