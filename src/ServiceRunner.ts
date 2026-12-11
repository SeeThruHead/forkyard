import { Cause, Clock, Config, Effect, FileSystem, Metric, Path, PubSub, Semaphore, type Scope, Context, Layer } from "effect"
import { DaemonConfig } from "./DaemonConfig.ts"
import { HttpClient } from "effect/http"
import { daemonEnv, EnvResolver, owned, type OwnedEnv, telemetryDefaults } from "./Env.ts"
import { ownerOfWorktree, type Port, type WorktreeId } from "./Ids.ts"
import { instanceKey, Instances } from "./Instances.ts"
import * as Metrics from "./Metrics.ts"
import { type RunRef, ServiceState } from "./Model.ts"
import { allocatePort } from "./Ports.ts"
import { Proc, type Spawned } from "./Proc.ts"
import { pollUntilReady, unlessItExits } from "./Readiness.ts"
import { Router } from "./Router.ts"
import { crashed, describe, type Ending, endState, Outcome, reasonOf, restartDelay, shouldRestart } from "./ServiceOutcome.ts"
import { healthPathOf, readyLineOf, serviceAttributes, type Target, waitingViewOf, worktreeAttributes } from "./ServiceNodes.ts"
import {
  awaitDependencies,
  type DependencyFailed,
  type Readiness,
  type Ready,
  readyOf,
  signalFailed,
  signalReady,
  untilDependenciesRecover
} from "./ServiceReadiness.ts"
import {
  type Env,
  hostOf,
  type InfraError,
  Lifecycle,
  type OnExit,
  Readiness as ReadinessRule,
  type ServiceNode,
  urlOf,
  type Watch,
  type Worktree
} from "./Stack.ts"
import { Status } from "./Status.ts"
import { changesUnder } from "./Watch.ts"

export type ServiceEnv = Effect.Effect<OwnedEnv, InfraError, Scope.Scope>

export type Supervision = { readonly env: ServiceEnv; readonly readiness: Readiness; readonly moved: Effect.Effect<void> }

type Started = { readonly target: Target; readonly spawned: Spawned; readonly port: Port | undefined }

type Restartable = {
  readonly onExit: OnExit
  readonly env: ServiceEnv
  readonly ready: Ready
  readonly nextChange: Effect.Effect<void>
}

type Rerunnable = {
  readonly watch: Watch | undefined
  readonly env: ServiceEnv
  readonly ready: Ready
  readonly moved: Effect.Effect<void>
}

type Finished = { readonly run: RunRef; readonly code: number }

type Attempt = { readonly again: boolean; readonly failures: number }

export const restartKey = (id: WorktreeId, service: string) => `${id}/${service}`

const make = Effect.gen(function* () {
  const options = yield* DaemonConfig
  const proc = yield* Proc
  const router = yield* Router
  const instances = yield* Instances
  const status = yield* Status
  const env = yield* EnvResolver
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const basePath = yield* Config.String("PATH").pipe(Config.withDefault(""))
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  const startup = yield* Semaphore.make(options.startupConcurrency)
  const restarts = yield* PubSub.unbounded<string>()
  const daemonContext = { otlpUrl: options.otlpUrl, otlpHeaders: options.otlpHeaders, basePath }

  const withStartSlot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Semaphore.take(startup, 1).pipe(Effect.withSpan("Supervisor.awaitStartSlot")),
      () => effect,
      () => Semaphore.release(startup, 1)
    )

  const setState = ({ worktree, service }: Target, state: ServiceState) =>
    status.serviceState({ id: worktree.id, name: service.name }, state)

  const waitHealthy = (port: Port, healthPath: string) =>
    pollUntilReady(http.get(`http://127.0.0.1:${port}${healthPath}`), { what: healthPath, every: "100 millis", within: "60 seconds" }).pipe(
      Effect.asVoid,
      Effect.withSpan("Supervisor.waitHealthy", { attributes: { "server.port": port, "url.path": healthPath } })
    )

  const waitRouted = (base: string, healthPath: string) =>
    pollUntilReady(http.get(`${base}${healthPath}`), { what: base, every: "100 millis", within: "10 seconds" }).pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.logWarning(`${base} is healthy but not reachable through the proxy yet`)),
      Effect.withSpan("Supervisor.waitRouted", { attributes: { "url.full": `${base}${healthPath}` } })
    )

  const restartRequested = Effect.fnUntraced(function* ({ worktree, service }: Target) {
    const subscription = yield* PubSub.subscribe(restarts)
    const key = restartKey(worktree.id, service.name)

    return PubSub.take(subscription).pipe(
      Effect.repeat({ until: (requested) => requested === key }),
      Effect.as<Outcome>(Outcome.RestartRequested())
    )
  })

  const recordReady = ({ worktree, service }: Target, since: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Metric.update(
          Metric.withAttributes(Metrics.serviceReady, { "forkyard.service": service.name, "forkyard.project": worktree.project }),
          now - since
        )
      )
    )

  const recordEnd = (service: ServiceNode, outcome: Outcome) =>
    Metric.update(Metric.withAttributes(Metrics.restarts, { "forkyard.service": service.name, "forkyard.reason": describe(outcome) }), 1)

  const spawnProcess = ({ worktree, service }: Target, environment: Env) =>
    proc.spawn({
      owner: ownerOfWorktree(worktree.id),
      service: service.name,
      run: service.run,
      env: environment,
      cwd: `${worktree.root}/${service.cwd}`,
      ...readyLineOf(service),
      ...(service.stopTimeout ? { stopTimeout: service.stopTimeout } : {}),
      telemetry: { namespace: worktree.id, attributes: worktreeAttributes(worktree) }
    })

  const resolveEnv = ({ worktree, service }: Target, request: { readonly owned: OwnedEnv; readonly port: Port | undefined }) =>
    env.resolve(
      { worktree, service },
      {
        ...telemetryDefaults({ worktree, service }, daemonContext),
        ...request.owned,
        ...daemonEnv({ worktree, service, port: request.port }, daemonContext)
      }
    )

  const allocateNamedPorts = (service: ServiceNode) =>
    Effect.forEach(service.ports, (key) => allocatePort.pipe(Effect.map((port) => [key, String(port)] as const))).pipe(
      Effect.map((entries): OwnedEnv => owned("forkyard:ports", Object.fromEntries(entries)))
    )

  const healthCheck = ({ target, port }: Started) => {
    const health = healthPathOf(target.service.exposure)

    if (port === undefined) return Effect.void

    if (health === undefined) return Effect.void

    return waitHealthy(port, health)
  }

  const readinessCheck = (started: Started, rule: ReadinessRule) =>
    ReadinessRule.$match(rule, {
      Started: () => Effect.void,
      Healthy: () => healthCheck(started),
      LogLine: () => started.spawned.logged
    })

  const readyCheck = (started: Started) =>
    Lifecycle.$match(started.target.service.lifecycle, {
      LongRunning: ({ ready }) => readinessCheck(started, ready),
      RunOnce: () => Effect.void
    })

  const awaitReadiness = (started: Started) => readyCheck(started).pipe(unlessItExits(started.spawned), Effect.asVoid)

  const awaitRouted = ({ worktree, service }: Target) => {
    const health = healthPathOf(service.exposure)

    if (health === undefined) return Effect.void

    return waitRouted(urlOf(worktree, service.name), health)
  }

  const awaitStarted = Effect.fnUntraced(function* (started: Started) {
    const { target, port } = started

    if (port === undefined) return yield* awaitReadiness(started)

    yield* router.expose({ host: hostOf(target.worktree, target.service.name), port })
    yield* awaitReadiness(started)
    yield* awaitRouted(target)
    yield* instances.publish(instanceKey(target.worktree.id, target.service.name), port)
  })

  const startProcess = Effect.fn("Supervisor.startService", { root: true })(function* (target: Target, serviceEnv: ServiceEnv) {
    yield* Effect.annotateCurrentSpan(serviceAttributes(target))
    yield* setState(target, ServiceState.cases.Preparing.make({}))

    const port = healthPathOf(target.service.exposure) === undefined ? undefined : yield* allocatePort
    const namedPorts = yield* allocateNamedPorts(target.service)
    const environment = yield* resolveEnv(target, { owned: { ...(yield* serviceEnv), ...namedPorts }, port })
    const spawned = yield* spawnProcess(target, environment)

    yield* Effect.annotateCurrentSpan({ "forkyard.run": spawned.run.run, "process.pid": spawned.pid })
    yield* setState(target, ServiceState.cases.Starting.make({ run: spawned.run }))
    yield* awaitStarted({ target, spawned, port })

    return spawned
  })

  const markReady = Effect.fnUntraced(function* (
    target: Target,
    mark: { readonly run: RunRef; readonly ready: Ready; readonly since: number }
  ) {
    yield* setState(target, ServiceState.cases.Ready.make({ run: mark.run }))
    yield* signalReady(mark.ready)
    yield* recordReady(target, mark.since)
  })

  const markEnded = Effect.fnUntraced(
    function* (target: Target, ending: Ending) {
      yield* setState(target, endState(ending))
      yield* recordEnd(target.service, ending.outcome)
    },
    (effect, { worktree, service }, ending) =>
      effect.pipe(
        Effect.tap(() =>
          Effect.logWarning(`${worktree.id}/${service.name} ${describe(ending.outcome)}${ending.restarting ? ", restarting" : ""}`)
        )
      )
  )

  const exitOutcome = (spawned: Spawned) => spawned.exited.pipe(Effect.map((code): Outcome => Outcome.Exited({ code })))

  const watching = (worktree: Worktree, watch: Watch | undefined) => {
    if (!watch) return Effect.succeed(Effect.never)

    return changesUnder(worktree.root, watch).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
  }

  const runLongRunning = Effect.fnUntraced(function* (target: Target, plan: Restartable) {
    const restartWanted = yield* restartRequested(target)
    const began = yield* Clock.currentTimeMillis
    const spawned = yield* withStartSlot(startProcess(target, plan.env))

    yield* markReady(target, { run: spawned.run, ready: plan.ready, since: began })

    const changed = plan.nextChange.pipe(Effect.as<Outcome>(Outcome.FilesChanged()))
    const outcome = yield* Effect.raceAll([exitOutcome(spawned), restartWanted, changed])
    const restarting = shouldRestart(plan.onExit, outcome)

    yield* markEnded(target, { run: spawned.run, outcome, restarting })

    return { again: restarting, crashed: crashed(outcome) }
  }, Effect.scoped)

  const keepRunning = Effect.fnUntraced(function* (target: Target, plan: Rerunnable & { readonly onExit: OnExit }) {
    const nextChange = Effect.raceFirst(yield* watching(target.worktree, plan.watch), plan.moved)
    const restartable: Restartable = { onExit: plan.onExit, env: plan.env, ready: plan.ready, nextChange }
    const failed = (cause: Cause.Cause<unknown>) => setState(target, ServiceState.cases.Failed.make({ reason: reasonOf(cause) }))

    const outcomeOf = (failures: number) =>
      runLongRunning(target, restartable).pipe(
        Effect.map(({ again, crashed }): Attempt => ({ again, failures: crashed ? failures + 1 : 0 })),
        Effect.catchCause((cause) => Effect.as(failed(cause), { again: true, failures: failures + 1 }))
      )

    const attempt: (failures: number) => Effect.Effect<void> = Effect.fnUntraced(function* (failures: number) {
      const next = yield* outcomeOf(failures)

      if (!next.again) return

      yield* Effect.sleep(restartDelay(next.failures))
      yield* attempt(next.failures)
    })

    return yield* attempt(0)
  })

  const runToExit = Effect.fnUntraced(function* (target: Target, serviceEnv: ServiceEnv) {
    const environment = yield* resolveEnv(target, { owned: yield* serviceEnv, port: undefined })
    const spawned = yield* spawnProcess(target, environment)

    yield* setState(target, ServiceState.cases.Starting.make({ run: spawned.run }))

    return { run: spawned.run, code: yield* spawned.exited }
  }, Effect.scoped)

  const runOnce = Effect.fn("Supervisor.runTask", { root: true })(function* (target: Target, serviceEnv: ServiceEnv) {
    yield* Effect.annotateCurrentSpan(serviceAttributes(target))
    yield* setState(target, ServiceState.cases.Preparing.make({}))

    const finished = yield* withStartSlot(runToExit(target, serviceEnv))

    yield* Effect.annotateCurrentSpan({ "process.exit_code": finished.code })

    return finished
  })

  const settle = (target: Target, settled: { readonly state: ServiceState; readonly signal: Effect.Effect<void> }) =>
    Effect.all([setState(target, settled.state), settled.signal], { discard: true })

  const recordFinished = (target: Target, ready: Ready) => (finished: Finished) => {
    if (finished.code === 0)
      return settle(target, { state: ServiceState.cases.Done.make({ run: finished.run }), signal: signalReady(ready) })

    return settle(target, {
      state: ServiceState.cases.Failed.make({ reason: `exited with ${finished.code}`, run: finished.run }),
      signal: signalFailed(ready)
    })
  }

  const recordStartFailure = (target: Target, ready: Ready) => (cause: Cause.Cause<unknown>) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt

    return settle(target, { state: ServiceState.cases.Failed.make({ reason: reasonOf(cause) }), signal: signalFailed(ready) })
  }

  const runTaskOnce = (target: Target, plan: Rerunnable) =>
    runOnce(target, plan.env).pipe(
      Effect.flatMap(recordFinished(target, plan.ready)),
      Effect.catchCause(recordStartFailure(target, plan.ready))
    )

  const runTask = Effect.fnUntraced(function* (target: Target, plan: Rerunnable) {
    const nextChange = Effect.raceFirst(yield* watching(target.worktree, plan.watch), plan.moved)

    return yield* runTaskOnce(target, plan).pipe(Effect.andThen(nextChange), Effect.forever)
  })

  const superviseOnce = Effect.fnUntraced(function* (
    target: Target,
    supervision: Supervision
  ): Effect.fn.Return<void, DependencyFailed, Scope.Scope> {
    const { env: serviceEnv, readiness, moved } = supervision
    const ready = yield* readyOf(readiness, target.service.name)

    yield* status.service({ id: target.worktree.id, name: target.service.name }, waitingViewOf(target))
    yield* awaitDependencies(target.service, readiness)

    return yield* Lifecycle.$match(target.service.lifecycle, {
      LongRunning: ({ onExit, watch }) => keepRunning(target, { onExit, watch, env: serviceEnv, ready, moved }),
      RunOnce: ({ watch }) => runTask(target, { watch, env: serviceEnv, ready, moved })
    })
  })

  const failDependent = Effect.fnUntraced(function* (
    target: Target,
    dependency: { readonly failed: DependencyFailed; readonly readiness: Readiness }
  ) {
    const ready = yield* readyOf(dependency.readiness, target.service.name)
    const state = ServiceState.cases.Failed.make({ reason: `${dependency.failed.service} failed` })

    yield* settle(target, { state, signal: signalFailed(ready) })
  })

  const afterDependencyFailed = Effect.fnUntraced(function* (
    target: Target,
    recovery: { readonly failed: DependencyFailed; readonly supervision: Supervision }
  ) {
    const { failed, supervision } = recovery

    yield* failDependent(target, { failed, readiness: supervision.readiness })
    yield* untilDependenciesRecover(target.service, supervision.readiness)
    yield* supervise(target, supervision)
  })

  const supervise = (target: Target, supervision: Supervision): Effect.Effect<void, never, Scope.Scope> =>
    superviseOnce(target, supervision).pipe(
      Effect.catchTag("DependencyFailed", (failed) => afterDependencyFailed(target, { failed, supervision })),
      Effect.catchCause((cause) => setState(target, ServiceState.cases.Failed.make({ reason: reasonOf(cause) })))
    )

  return {
    supervise,
    requestRestart: (key: string) => PubSub.publish(restarts, key).pipe(Effect.asVoid)
  }
})

export class ServiceRunner extends Context.Service<ServiceRunner>()("forkyard/ServiceRunner", { make }) {
  static readonly layer = Layer.effect(ServiceRunner, ServiceRunner.make)
}
