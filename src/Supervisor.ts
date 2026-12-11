import { Array, Context, Effect, FileSystem, Layer, Path, RcMap, Ref, Result, type Scope, Stream, SubscriptionRef } from "effect"
import { Changes, type Session } from "./Changes.ts"
import { EnvResolver } from "./Env.ts"
import type { ServiceName, WorktreeId } from "./Ids.ts"
import { type InfraRequest, makeInfraHolding } from "./InfraHolding.ts"
import type { InputsTarget } from "./Inputs.ts"
import { Pins } from "./Pins.ts"
import { ownedNames } from "./Placement.ts"
import { plan } from "./Plan.ts"
import { makeQuietSleep } from "./QuietSleep.ts"
import { isLongRunning, type Target, worktreeAttributes } from "./ServiceNodes.ts"
import { type Readiness, readinessOf, readyOf } from "./ServiceReadiness.ts"
import { makeServiceRunner, restartKey } from "./ServiceRunner.ts"
import { makeSharedCheckout } from "./SharedCheckout.ts"
import { makeSharedServices, type SharedRun } from "./SharedServices.ts"
import { type Layout, layoutOf, Placement, placeStack } from "./StackPlacement.ts"
import { InfraError, type InfraNode, type ServiceNode, type Stack, type Worktree } from "./Stack.ts"
import { Status } from "./Status.ts"
import { changesUnder } from "./Watch.ts"

type StackRun = { readonly stack: Stack; readonly worktree: Worktree; readonly mode: "worktree" | "shared" }

type Running = { readonly stack: Stack; readonly worktree: Worktree }

type PlacedStack = Effect.Success<ReturnType<typeof placeStack>>

type Scene = { readonly layout: Layout; readonly placement: PlacedStack; readonly shared: SharedRun | undefined }

type Pinned = { readonly own: ReadonlySet<string>; readonly started: ReadonlySet<string> }

type ChangeWatch = {
  readonly session: Session
  readonly targets: ReadonlyArray<InputsTarget>
  readonly base: SubscriptionRef.SubscriptionRef<string>
}

const sharedKeyOf = (worktree: Worktree) => `${worktree.project}|${worktree.profile}`

const targetsOf = (services: ReadonlyArray<ServiceNode>, infra: ReadonlyArray<InfraNode>): ReadonlyArray<InputsTarget> => [
  ...services.map((service) => ({ name: service.name, kind: "service" as const })),
  ...infra.map((node) => ({ name: node.spec.name, kind: "infra" as const }))
]

const ownedLongRunning = (services: ReadonlyArray<ServiceNode>, own: ReadonlySet<string>) =>
  Array.filterMap(services, (service) => {
    if (!isLongRunning(service)) return Result.failVoid

    if (!own.has(service.name)) return Result.failVoid

    return Result.succeed(service.name)
  })

const rootsOf = (services: ReadonlyArray<ServiceNode>, { own, started }: Pinned) =>
  new Set([...ownedLongRunning(services, own), ...started])

const newlyTouched = (touched: ReadonlySet<string>, before: ReadonlySet<string>) => [...touched].filter((name) => !before.has(name))

const without = <A>(entries: Readonly<Record<string, A>>, key: string) =>
  Object.fromEntries(Object.entries(entries).filter(([entry]) => entry !== key))

export class Supervisor extends Context.Service<
  Supervisor,
  {
    readonly run: (stack: Stack, worktree: Worktree) => Effect.Effect<never, unknown, Scope.Scope>
    readonly restart: (id: WorktreeId, service: ServiceName) => Effect.Effect<void>
    readonly own: (id: WorktreeId, service: ServiceName) => Effect.Effect<void>
    readonly share: (id: WorktreeId, service: ServiceName) => Effect.Effect<void>
    readonly start: (id: WorktreeId, service: ServiceName) => Effect.Effect<void>
    readonly stop: (id: WorktreeId, service: ServiceName) => Effect.Effect<void>
    readonly updateShared: (id: WorktreeId) => Effect.Effect<string, InfraError>
    readonly infraAction: (request: InfraRequest) => Effect.Effect<string, InfraError>
  }
>()("forkyard/Supervisor") {
  static readonly layer = (options: {
    readonly startupConcurrency: number
    readonly otlpUrl: string | undefined
    readonly otlpHeaders: string
    readonly sharedDir: string
  }) =>
    Layer.effect(
      Supervisor,
      Effect.gen(function* () {
        const pins = yield* Pins
        const changes = yield* Changes
        const status = yield* Status
        const env = yield* EnvResolver
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const runner = yield* makeServiceRunner(options)
        const infraHolding = yield* makeInfraHolding()
        const sharedServices = yield* makeSharedServices()
        const quietSleep = yield* makeQuietSleep()
        const checkout = yield* makeSharedCheckout(options.sharedDir)
        const running = yield* Ref.make<Readonly<Record<string, Running>>>({})
        const sharedRequests = yield* Ref.make<Readonly<Record<string, Running>>>({})

        const pinNewlyTouched = (worktree: Worktree, names: ReadonlyArray<string>) =>
          Effect.forEach(
            names,
            (name) =>
              pins
                .pin({ id: worktree.id, kind: "own" }, name)
                .pipe(Effect.andThen(Effect.logInfo(`${worktree.id}: ${name} changed here, so it runs here`))),
            { discard: true }
          )

        const followChanges = Effect.fnUntraced(function* (worktree: Worktree, watch: ChangeWatch) {
          const seen = yield* Ref.make<ReadonlySet<string>>(new Set())

          const refresh = SubscriptionRef.get(watch.base).pipe(
            Effect.flatMap((commit) => watch.session.touched(watch.targets, commit)),
            Effect.flatMap((touched) => Ref.getAndSet(seen, touched).pipe(Effect.map((before) => newlyTouched(touched, before)))),
            Effect.flatMap((names) => pinNewlyTouched(worktree, names)),
            Effect.catchCause((cause) => Effect.logWarning(`${worktree.id}: could not work out what changed`, cause))
          )

          yield* refresh

          const nextChange = yield* changesUnder(worktree.root, { globs: ["**"], debounce: "1 second" }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path)
          )

          yield* nextChange.pipe(Effect.andThen(refresh), Effect.forever, Effect.forkScoped)
          yield* SubscriptionRef.changes(watch.base).pipe(
            Stream.drop(1),
            Stream.runForEach(() => refresh),
            Effect.forkScoped
          )
        })

        const followPins = (worktree: Worktree, { layout, placement }: Scene) =>
          Stream.zipLatest(pins.changes({ id: worktree.id, kind: "own" }), pins.changes({ id: worktree.id, kind: "start" })).pipe(
            Stream.runForEach(([own, started]) =>
              placement
                .placeOwned(ownedNames({ services: layout.services, pinned: own, sharedAcrossWorktrees: layout.sharedAcrossWorktrees }))
                .pipe(Effect.andThen(placement.demand(rootsOf(layout.services, { own, started }))))
            ),
            Effect.forkScoped
          )

        const followShared = Effect.fnUntraced(function* ({ stack, worktree }: StackRun, scene: Scene & { readonly shared: SharedRun }) {
          const { layout } = scene

          yield* quietSleep.sleepWhenQuiet(worktree, { services: layout.services, after: stack.shared?.sleepAfter ?? "20 minutes" })
          yield* followPins(worktree, scene)

          if (!stack.inputs) return

          const ownInfra = layout.infraNodes.filter((node) => !layout.sharedAcrossWorktrees.has(node.spec.name))

          yield* followChanges(worktree, {
            session: yield* changes.session(stack.inputs, worktree),
            targets: targetsOf(layout.services, ownInfra),
            base: scene.shared.base
          })
        })

        const startDemand = Effect.fnUntraced(function* (run: StackRun, scene: Scene) {
          const { placement, shared } = scene

          if (run.mode === "shared") {
            return yield* sharedServices
              .demandedIn(run.worktree.id)
              .pipe(Stream.runForEach(placement.demand), Effect.forkScoped, Effect.asVoid)
          }

          if (!shared) return yield* placement.demand(new Set(scene.layout.services.map((service) => service.name)))

          yield* followShared(run, { ...scene, shared })
        })

        const superviseOwn = Effect.fnUntraced(function* (target: Target, scene: Scene & { readonly readiness: Readiness }) {
          const moved = yield* scene.placement.infraMoved(target.service)

          yield* runner.supervise(target, { env: scene.placement.envOf(target.service), readiness: scene.readiness, moved })

          return yield* Effect.never
        }, Effect.scoped)

        const useSharedForever = Effect.fnUntraced(function* (
          target: Target,
          use: { readonly run: SharedRun; readonly readiness: Readiness }
        ) {
          const ready = yield* readyOf(use.readiness, target.service.name)

          yield* sharedServices.useShared(target, { shared: use.run, ready })

          return yield* Effect.never
        })

        const runPlaced = (target: Target, scene: Scene & { readonly readiness: Readiness }) =>
          Placement.$match({
            Asleep: () => quietSleep.asleep(target),
            Own: () => superviseOwn(target, scene),
            Shared: ({ run }) => useSharedForever(target, { run, readiness: scene.readiness })
          })

        const runService = (target: Target, scene: Scene & { readonly readiness: Readiness }) =>
          quietSleep.holdWhileDown(target).pipe(
            Effect.andThen(
              scene.placement.placements(target.service).pipe(
                Stream.switchMap((placement) => Stream.fromEffect(runPlaced(target, scene)(placement))),
                Stream.runDrain,
                Effect.forkScoped
              )
            )
          )

        const trackRunning = Effect.fnUntraced(function* ({ stack, worktree }: StackRun) {
          yield* Effect.addFinalizer(() => env.forget(worktree.id))
          yield* Ref.update(running, (all) => ({ ...all, [worktree.id]: { stack, worktree } }))
          yield* Effect.addFinalizer(() => Ref.update(running, (all) => without(all, worktree.id)))
        })

        const sharedRunFor = ({ stack, worktree, mode }: StackRun): Effect.Effect<SharedRun | undefined, InfraError, Scope.Scope> => {
          if (mode === "shared") return Effect.succeed(undefined)

          if (!stack.shared) return Effect.succeed(undefined)

          return joinShared({ stack, worktree })
        }

        const runStack = Effect.fnUntraced(function* (run: StackRun): Effect.fn.Return<never, unknown, Scope.Scope> {
          yield* Effect.annotateCurrentSpan(worktreeAttributes(run.worktree))

          const nodes = yield* run.stack.build(run.worktree)

          yield* plan(nodes)

          const layout = layoutOf(nodes)
          const readiness = yield* readinessOf(layout.services)
          const shared = yield* sharedRunFor(run)
          const placement = yield* placeStack(infraHolding.acquire, { worktree: run.worktree, layout, shared })
          const scene: Scene = { layout, placement, shared }

          yield* startDemand(run, scene)
          yield* trackRunning(run)
          yield* Effect.forEach(layout.services, (service) => runService({ worktree: run.worktree, service }, { ...scene, readiness }), {
            discard: true
          })

          return yield* Effect.never
        })

        const registerShared = Effect.fnUntraced(function* (shared: Worktree) {
          yield* status.register({
            id: shared.id,
            project: shared.project,
            branch: shared.branch,
            root: shared.root,
            profile: shared.profile
          })
          yield* Effect.addFinalizer(() => status.clear(shared.id))
        })

        const startShared = Effect.fn("Supervisor.startShared")(function* (key: string) {
          const request = (yield* Ref.get(sharedRequests))[key]

          if (!request) return yield* new InfraError({ infra: "shared", message: `nothing asked for the shared stack ${key}` })

          const shared = checkout.worktreeOf(request.worktree)
          const ref = request.stack.shared?.ref ?? "origin/main"
          const base = yield* SubscriptionRef.make(yield* checkout.ensure({ origin: request.worktree, shared, ref }))

          yield* registerShared(shared)
          yield* runStack({ stack: request.stack, worktree: shared, mode: "shared" }).pipe(
            Effect.scoped,
            Effect.tapCause((cause) => Effect.logError(`shared stack ${shared.id} stopped`, cause)),
            Effect.forkScoped
          )
          yield* Effect.logInfo(`shared stack ${shared.id} runs from ${shared.root} at ${(yield* SubscriptionRef.get(base)).slice(0, 10)}`)

          return { worktree: shared, base }
        })

        const sharedRuns = yield* RcMap.make({ lookup: startShared, idleTimeToLive: "1 minute" })

        const joinShared = (request: Running) =>
          Ref.update(sharedRequests, (all) => ({ ...all, [sharedKeyOf(request.worktree)]: request })).pipe(
            Effect.andThen(RcMap.get(sharedRuns, sharedKeyOf(request.worktree)))
          )

        const restartAllIn = Effect.fnUntraced(function* (sharedId: WorktreeId) {
          const names = Object.keys((yield* status.snapshot)[sharedId]?.services ?? {})

          yield* Effect.forEach(names, (name) => runner.requestRestart(restartKey(sharedId, name)), { discard: true })
        })

        const updateShared = Effect.fn("Supervisor.updateShared")(function* (id: WorktreeId) {
          const entry = (yield* Ref.get(running))[id]

          if (!entry) return yield* new InfraError({ infra: "shared", message: `${id} is not running` })

          const sharing = entry.stack.shared

          if (!sharing) return yield* new InfraError({ infra: "shared", message: `${entry.stack.name} does not share services` })

          const shared = checkout.worktreeOf(entry.worktree)
          const commit = yield* checkout.moveTo(entry.worktree, sharing.ref)
          const sharedRun = yield* RcMap.get(sharedRuns, sharedKeyOf(entry.worktree)).pipe(Effect.scoped)

          yield* SubscriptionRef.set(sharedRun.base, commit)
          yield* restartAllIn(shared.id)

          return `${shared.id} now runs ${sharing.ref} (${commit.slice(0, 10)}); its running services are restarting`
        })

        return Supervisor.of({
          run: (stack, worktree) => runStack({ stack, worktree, mode: "worktree" }),
          restart: (id, service) => runner.requestRestart(restartKey(id, service)),
          own: (id, service) => pins.pin({ id, kind: "own" }, service),
          share: (id, service) => pins.unpin({ id, kind: "own" }, service),
          start: (id, service) => pins.pin({ id, kind: "start" }, service),
          stop: (id, service) => pins.unpin({ id, kind: "start" }, service),
          updateShared,
          infraAction: infraHolding.act
        })
      })
    )
}
