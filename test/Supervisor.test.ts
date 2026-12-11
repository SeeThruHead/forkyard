import { request } from "node:http"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Array, Context, Effect, Fiber, FileSystem, Layer, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Changes } from "../src/Changes.ts"
import { DaemonConfig } from "../src/DaemonConfig.ts"
import * as Database from "../src/Database.ts"
import { defineStack } from "../src/Define.ts"
import { EnvResolver } from "../src/Env.ts"
import { AbsolutePath, BranchSlug, Port, ProjectName, ServiceName, WorktreeId } from "../src/Ids.ts"
import { InfraHolding } from "../src/InfraHolding.ts"
import type { InputsHook } from "../src/Inputs.ts"
import { Instances } from "../src/Instances.ts"
import { Pins } from "../src/Pins.ts"
import { QuietSleep } from "../src/QuietSleep.ts"
import { Router } from "../src/Router.ts"
import { ServiceRunner } from "../src/ServiceRunner.ts"
import { SharedCheckout } from "../src/SharedCheckout.ts"
import { SharedServices } from "../src/SharedServices.ts"
import { hostOf, Launch, launchOf, type Run, type Stack, type Worktree } from "../src/Stack.ts"
import { Status } from "../src/Status.ts"
import { Supervisor } from "../src/Supervisor.ts"
import { Waker } from "../src/Waker.ts"
import * as TestActivity from "./layers/Activity.ts"
import * as TestHttp from "./layers/Http.ts"
import { type FakeProcess, Processes } from "./layers/Proc.ts"
import * as TestProc from "./layers/Proc.ts"

type Checkouts = { readonly worktree: Worktree; readonly sharedRoot: string }

class Checkout extends Context.Service<Checkout, Checkouts>()("test/Checkout") {}

const inputs: InputsHook = (target) => Effect.succeed({ paths: [`apps/${target.name}`] })

const stack: Stack = {
  ...defineStack({
    name: "shop",
    infra: {},
    services: {
      api: { kind: "http", run: "node api.mjs" },
      web: { kind: "http", run: "node web.mjs" }
    }
  }),
  shared: { ref: "origin/main", sleepAfter: "20 minutes" },
  inputs
}

const gitAnswers = (changedOnBranch: string): Readonly<Record<string, string>> => ({
  "merge-base": "fork-point",
  diff: changedOnBranch,
  "ls-files": "",
  "rev-parse": "c0ffee1234567890"
})

const answersFor = (changedOnBranch: string) => {
  const answers = gitAnswers(changedOnBranch)

  return (run: Run) =>
    Launch.$match(launchOf(run), {
      Command: ({ args }) => answers[args[0] ?? ""] ?? "",
      Shell: () => ""
    })
}

const checkouts = Layer.effectContext(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "forkyard-supervisor-" })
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

const daemon = (changedOnBranch: string) => {
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
  const proc = TestProc.layer(answersFor(changedOnBranch))
  const router = Router.layerInMemory
  const status = Status.layer
  const instances = Instances.layer
  const pins = Pins.layer.pipe(Layer.provide(Database.layer(":memory:")))
  const changes = Changes.layer.pipe(Layer.provide(proc))
  const env = EnvResolver.layer.pipe(Layer.provide(Layer.mergeAll(proc, platform)))
  const waker = Waker.layer.pipe(Layer.provide(router))

  const runner = ServiceRunner.layer.pipe(
    Layer.provide(Layer.mergeAll(checkouts, proc, router, instances, status, env, TestHttp.layerAlwaysHealthy, platform))
  )

  const sharedServices = SharedServices.layer.pipe(Layer.provide(Layer.mergeAll(instances, router, status)))
  const quietSleep = QuietSleep.layer.pipe(Layer.provide(Layer.mergeAll(waker, TestActivity.layerNoRequests, pins, status)))
  const checkout = SharedCheckout.layer.pipe(Layer.provide(Layer.mergeAll(checkouts, changes, platform)))
  const infraHolding = Layer.mock(InfraHolding, {})

  const supervisor = Supervisor.layer.pipe(
    Layer.provide(Layer.mergeAll(pins, changes, status, env, platform, infraHolding, quietSleep, runner, checkout, sharedServices))
  )

  return Layer.mergeAll(supervisor, proc, pins, router, checkouts)
}

const running = (service: string, root: string) => (process: FakeProcess) =>
  process.running && process.service === service && process.cwd.startsWith(`${root}/`)

const runningAnywhere = (service: string) => (process: FakeProcess) => process.running && process.service === service

const askFor = (host: string, port: number) =>
  Effect.callback<void>((resume) => {
    const sent = request({ host: "127.0.0.1", port, path: "/", headers: { host } }, (response) => {
      response.resume()
      resume(Effect.void)
    })

    sent.on("error", () => resume(Effect.void))
    sent.end()
  })

const timePassing = TestClock.adjust("1 second").pipe(Effect.andThen(TestClock.withLive(Effect.sleep("20 millis"))), Effect.forever)

const settled = TestClock.withLive(Effect.sleep("100 millis"))

const answeredAsTimePasses = (request: Fiber.Fiber<void>) => Effect.raceFirst(Fiber.join(request), timePassing)

describe("supervisor journeys", () => {
  it.effect("a service changed on this branch is pinned here and runs from this worktree", () =>
    Effect.gen(function* () {
      const { worktree } = yield* Checkout
      const supervisor = yield* Supervisor
      const processes = yield* Processes
      const pins = yield* Pins

      yield* supervisor.run(stack, worktree).pipe(Effect.forkScoped)

      const table = yield* processes.until(Array.some(running("api", worktree.root)))
      const owned = yield* pins.changes({ id: worktree.id, kind: "own" }).pipe(Stream.runHead)

      expect(owned).toEqual(Option.some(new Set(["api"])))
      expect(table.filter(runningAnywhere("web"))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(daemon("apps/api/server.ts\n")))
  )

  it.effect("a shared service nobody asks for goes to sleep, and a request wakes it", () =>
    Effect.gen(function* () {
      const { worktree, sharedRoot } = yield* Checkout
      const supervisor = yield* Supervisor
      const processes = yield* Processes
      const router = yield* Router
      const webHost = hostOf(worktree, "web")

      yield* supervisor.run(stack, worktree).pipe(Effect.forkScoped)
      yield* supervisor.start(worktree.id, ServiceName.make("web"))
      yield* processes.until(Array.some(running("web", sharedRoot)))

      yield* TestClock.adjust("21 minutes")
      yield* processes.until(Array.every((process) => !runningAnywhere("web")(process)))

      const wakerRoute = yield* Effect.fromNullishOr((yield* router.routes)[webHost])

      const request = yield* askFor(webHost, wakerRoute.port).pipe(Effect.forkScoped)
      const table = yield* processes.until(Array.some(running("web", sharedRoot)))

      yield* answeredAsTimePasses(request)

      expect(table.filter((process) => process.service === "web").length).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(daemon("")))
  )

  it.effect("a service woken by a request stays up while its traffic counter has not moved yet", () =>
    Effect.gen(function* () {
      const { worktree, sharedRoot } = yield* Checkout
      const supervisor = yield* Supervisor
      const processes = yield* Processes
      const router = yield* Router
      const webHost = hostOf(worktree, "web")

      yield* supervisor.run(stack, worktree).pipe(Effect.forkScoped)
      yield* supervisor.start(worktree.id, ServiceName.make("web"))
      yield* processes.until(Array.some(running("web", sharedRoot)))

      yield* TestClock.adjust("21 minutes")
      yield* processes.until(Array.every((process) => !runningAnywhere("web")(process)))

      const wakerRoute = yield* Effect.fromNullishOr((yield* router.routes)[webHost])

      yield* askFor(webHost, wakerRoute.port).pipe(Effect.forkScoped, Effect.flatMap(answeredAsTimePasses))
      yield* TestClock.adjust("2 minutes")
      yield* settled

      const table = yield* processes.table

      expect(table.filter(running("web", sharedRoot)).length).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(daemon("")))
  )
})
