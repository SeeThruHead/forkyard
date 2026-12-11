import { host } from "@anomaly/tear/mbt"
import { Array, Clock, Effect, Exit, type Layer, ManagedRuntime, Option, Record, Ref, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ServiceName } from "../../src/Ids.ts"
import { Pins } from "../../src/Pins.ts"
import { Router } from "../../src/Router.ts"
import { hostOf } from "../../src/Stack.ts"
import { Supervisor } from "../../src/Supervisor.ts"
import { type FakeProcess, Processes } from "../layers/Proc.ts"
import { Checkout, DaemonLog, daemon, stack, Traffic } from "./Daemon.ts"

export type Act = { readonly op: "wait"; readonly seconds: number } | { readonly op: "request" }

export type Snap = {
  readonly webProcesses: number
  readonly webWanted: boolean
  readonly answered: number
  readonly lastRequestSeconds: number | undefined
  readonly nowSeconds: number
  readonly log: ReadonlyArray<string>
}

type Services = ReturnType<typeof daemon> extends Layer.Layer<infer A, infer _E, infer _R> ? A : never

type App = {
  readonly runtime: ManagedRuntime.ManagedRuntime<Services, unknown>
  readonly scope: Scope.Closeable
  readonly answered: Ref.Ref<number>
  readonly lastRequest: Ref.Ref<Option.Option<number>>
}

const settle = TestClock.withLive(Effect.sleep("8 millis"))

const tickBy = (step: "1 second" | "10 seconds") => TestClock.adjust(step).pipe(Effect.andThen(settle))

const brief = Effect.repeat(tickBy("1 second"), { times: 4 })

const passTime = (seconds: number) => Effect.repeat(tickBy("10 seconds"), { times: Math.max(0, Math.floor(seconds / 10) - 1) })

const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000))

const webIn = (root: string) => (process: FakeProcess) => process.running && process.service === "web" && process.cwd.startsWith(`${root}/`)

const webProcesses = Effect.gen(function* () {
  const { sharedRoot } = yield* Checkout
  const table = yield* (yield* Processes).table

  return table.filter(webIn(sharedRoot)).length
})

const webWanted = Effect.gen(function* () {
  const { worktree } = yield* Checkout
  const started = yield* (yield* Pins).changes({ id: worktree.id, kind: "start" }).pipe(Stream.runHead)

  return Option.exists(started, (names) => names.has("web"))
})

const request = Effect.fnUntraced(function* ({ answered, lastRequest, scope }: App) {
  const { worktree } = yield* Checkout
  const traffic = yield* Traffic
  const host = hostOf(worktree, "web")
  const route = Record.get(yield* (yield* Router).routes, host)

  if (Option.isNone(route)) return

  yield* Ref.set(lastRequest, Option.some(yield* nowSeconds))
  yield* traffic
    .ask(host, route.value.port)
    .pipe(Effect.andThen(traffic.served(host)), Effect.andThen(Ref.update(answered, (n) => n + 1)), Effect.forkIn(scope))
})

const startDaemon = Effect.gen(function* () {
  const { worktree, sharedRoot } = yield* Checkout
  const supervisor = yield* Supervisor
  const processes = yield* Processes

  yield* TestClock.adjust("45 seconds")
  yield* supervisor.run(stack, worktree).pipe(Effect.forkScoped)
  yield* supervisor.start(worktree.id, ServiceName.make("web"))
  yield* processes.until(Array.some(webIn(sharedRoot)))
})

const snapshot = (app: App) =>
  Effect.all({
    webProcesses,
    webWanted,
    answered: Ref.get(app.answered),
    lastRequestSeconds: Effect.map(Ref.get(app.lastRequest), Option.getOrUndefined),
    nowSeconds,
    log: Effect.flatMap(DaemonLog, Ref.get)
  })

export const daemonHost = host<App, Act, number, Snap>({
  async open() {
    const runtime = ManagedRuntime.make(daemon())
    const scope = await runtime.runPromise(Scope.make())
    const answered = await runtime.runPromise(Ref.make(0))
    const lastRequest = await runtime.runPromise(Ref.make(Option.none<number>()))

    await runtime.runPromise(startDaemon.pipe(Scope.provide(scope)))

    return { runtime, scope, answered, lastRequest }
  },
  act: (app, action) => {
    const effect = action.op === "wait" ? passTime(action.seconds) : request(app).pipe(Effect.andThen(brief))

    return app.runtime.runPromise(effect.pipe(Effect.andThen(nowSeconds)))
  },
  observe: (app) => app.runtime.runPromise(snapshot(app)),
  async close(app) {
    await app.runtime.runPromise(passTime(240).pipe(Effect.andThen(Scope.close(app.scope, Exit.void))))
    await app.runtime.dispose()
  }
})
