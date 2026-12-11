import { Array, Effect, Result, Stream, SubscriptionRef, Context, Layer } from "effect"
import type { Port, ServiceName, WorktreeId } from "./Ids.ts"
import { instanceKey, Instances } from "./Instances.ts"
import { ServiceState } from "./Model.ts"
import { Router } from "./Router.ts"
import { isRouted, type Target, waitingViewOf } from "./ServiceNodes.ts"
import { type Ready, signalFailed, signalReady } from "./ServiceReadiness.ts"
import { restartKey } from "./ServiceRunner.ts"
import { hostOf, type Worktree } from "./Stack.ts"
import { Status } from "./Status.ts"

export type SharedRun = { readonly worktree: Worktree; readonly base: SubscriptionRef.SubscriptionRef<string> }

type DemandCounts = Readonly<Record<string, number>>

const sameNames = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((name) => b.has(name))

const servicesDemandedIn = (counts: DemandCounts, sharedId: WorktreeId): ReadonlySet<string> => {
  const prefix = `${sharedId}/`

  return new Set(
    Array.filterMap(Object.entries(counts), ([key, count]) => {
      if (count <= 0) return Result.failVoid

      if (!key.startsWith(prefix)) return Result.failVoid

      return Result.succeed(key.slice(prefix.length))
    })
  )
}

const adjustDemand = (key: string, by: number) => (counts: DemandCounts) => ({ ...counts, [key]: (counts[key] ?? 0) + by })

const make = Effect.gen(function* () {
  const status = yield* Status
  const instances = yield* Instances
  const router = yield* Router
  const demandCounts = yield* SubscriptionRef.make<DemandCounts>({})

  const demand = (sharedId: WorktreeId, service: ServiceName) => {
    const key = restartKey(sharedId, service)

    return Effect.acquireRelease(SubscriptionRef.update(demandCounts, adjustDemand(key, 1)), () =>
      SubscriptionRef.update(demandCounts, adjustDemand(key, -1))
    ).pipe(Effect.asVoid)
  }

  const demandedIn = (sharedId: WorktreeId) =>
    SubscriptionRef.changes(demandCounts).pipe(
      Stream.map((counts) => servicesDemandedIn(counts, sharedId)),
      Stream.changesWith(sameNames)
    )

  const mirror = (target: Target, ready: Ready) => (state: ServiceState) => {
    const apply = status.serviceState({ id: target.worktree.id, name: target.service.name }, state)
    const thenSignal = (signal: Effect.Effect<void>) => () => apply.pipe(Effect.andThen(signal))

    return ServiceState.match(state, {
      Waiting: () => apply,
      Preparing: () => apply,
      Starting: () => apply,
      Ready: thenSignal(signalReady(ready)),
      Restarting: () => apply,
      Done: thenSignal(signalReady(ready)),
      Failed: thenSignal(signalFailed(ready))
    })
  }

  const routeTo = ({ worktree, service }: Target, port: Port) =>
    Stream.scoped(Stream.fromEffect(router.expose({ host: hostOf(worktree, service.name), port })).pipe(Stream.concat(Stream.never)))

  const followState = (target: Target, followed: { readonly sharedId: WorktreeId; readonly ready: Ready }) =>
    status.changes.pipe(
      Stream.map((snapshot) => snapshot[followed.sharedId]?.services[target.service.name]?.state),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      Stream.runForEach((state) => (state ? mirror(target, followed.ready)(state) : Effect.void))
    )

  const followRoute = (target: Target, sharedId: WorktreeId) => {
    if (!isRouted(target.service.exposure)) return Effect.never

    return instances.watch(instanceKey(sharedId, target.service.name)).pipe(
      Stream.switchMap((port) => (port ? routeTo(target, port) : Stream.never)),
      Stream.runDrain
    )
  }

  const useShared = Effect.fnUntraced(function* (target: Target, use: { readonly shared: SharedRun; readonly ready: Ready }) {
    const sharedId = use.shared.worktree.id

    yield* status.service({ id: target.worktree.id, name: target.service.name }, { ...waitingViewOf(target), sharedWith: sharedId })
    yield* demand(sharedId, target.service.name)

    return yield* Effect.all([followState(target, { sharedId, ready: use.ready }), followRoute(target, sharedId)], {
      concurrency: 2,
      discard: true
    })
  }, Effect.scoped)

  return { useShared, demandedIn }
})

export class SharedServices extends Context.Service<SharedServices>()("forkyard/SharedServices", { make }) {
  static readonly layer = Layer.effect(SharedServices, SharedServices.make)
}
