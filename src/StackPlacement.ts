import { Array, Data, Effect, Queue, RcMap, Result, type Scope, Stream, SubscriptionRef } from "effect"
import { owned, type OwnedEnv } from "./Env.ts"
import { demandedNames } from "./Placement.ts"
import type { ServiceEnv } from "./ServiceRunner.ts"
import { isInfra, isService } from "./ServiceNodes.ts"
import type { SharedRun } from "./SharedServices.ts"
import { type InfraError, type InfraNode, type InfraSpec, mergeEnvs, type Node, type ServiceNode, type Worktree } from "./Stack.ts"

export type Layout = {
  readonly services: ReadonlyArray<ServiceNode>
  readonly infraNodes: ReadonlyArray<InfraNode>
  readonly specs: ReadonlyMap<string, InfraSpec>
  readonly sharedAcrossWorktrees: ReadonlySet<string>
  readonly allNames: ReadonlySet<string>
}

export type Placement = Data.TaggedEnum<{ Asleep: {}; Own: {}; Shared: { readonly run: SharedRun } }>

export const Placement = Data.taggedEnum<Placement>()

type Scene = { readonly worktree: Worktree; readonly layout: Layout; readonly shared: SharedRun | undefined }

type Acquire = (
  worktree: Worktree,
  lease: { readonly spec: InfraSpec; readonly tenant: Worktree }
) => Effect.Effect<OwnedEnv, InfraError, Scope.Scope>

export const layoutOf = (nodes: ReadonlyArray<Node>): Layout => {
  const infraNodes = nodes.filter(isInfra)
  const services = nodes.filter(isService)
  const infraNames = infraNodes.map((node) => node.spec.name)

  return {
    services,
    infraNodes,
    specs: new Map(infraNodes.map((node) => [node.spec.name, node.spec])),
    sharedAcrossWorktrees: new Set(
      Array.filterMap(infraNodes, (node) => (node.spec.sharedBy === undefined ? Result.failVoid : Result.succeed(node.spec.name)))
    ),
    allNames: new Set([...services.map((service) => service.name), ...infraNames])
  }
}

const signalOnChange = Effect.fnUntraced(function* <A>(values: Stream.Stream<A>) {
  const signals = yield* Queue.sliding<void>(1)

  yield* values.pipe(
    Stream.drop(1),
    Stream.runForEach(() => Queue.offer(signals, undefined)),
    Effect.forkScoped
  )

  return Queue.take(signals).pipe(Effect.asVoid)
})

const movedBetween = (
  infraNodes: ReadonlyArray<InfraNode>,
  sets: { readonly before: ReadonlySet<string>; readonly after: ReadonlySet<string> }
) =>
  Array.filterMap(infraNodes, (node) =>
    sets.before.has(node.spec.name) === sets.after.has(node.spec.name) ? Result.failVoid : Result.succeed(node.spec.name)
  )

const placementOf = (
  service: ServiceNode,
  scene: { readonly wanted: ReadonlySet<string>; readonly owned: ReadonlySet<string>; readonly shared: SharedRun | undefined }
): Placement => {
  if (!scene.wanted.has(service.name)) return Placement.Asleep()

  if (!scene.shared) return Placement.Own()

  if (scene.owned.has(service.name)) return Placement.Own()

  return Placement.Shared({ run: scene.shared })
}

export const placeStack = Effect.fnUntraced(function* (acquire: Acquire, { worktree, layout, shared }: Scene) {
  const ownedNames = yield* SubscriptionRef.make<ReadonlySet<string>>(shared ? new Set() : layout.allNames)
  const demanded = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())

  const tenantFor = (name: string, owned: ReadonlySet<string>) => {
    if (!shared) return worktree

    if (owned.has(name)) return worktree

    return shared.worktree
  }

  const specOf = (name: string) =>
    Effect.fromNullishOr(layout.specs.get(name)).pipe(Effect.catch(() => Effect.die(`${name} is not declared; the plan checks every use`)))

  const leaseInfra = Effect.fnUntraced(function* (name: string) {
    const spec = yield* specOf(name)
    const owned = yield* SubscriptionRef.get(ownedNames)

    return yield* acquire(worktree, { spec, tenant: tenantFor(name, owned) })
  })

  const leases = yield* RcMap.make({ lookup: leaseInfra, idleTimeToLive: "30 seconds" })

  const envOf = (service: ServiceNode): ServiceEnv =>
    Effect.forEach(service.uses, (name) => RcMap.get(leases, name)).pipe(
      Effect.map((envs): OwnedEnv => mergeEnvs(envs, owned("forkyard.config", service.env)))
    )

  const logMove = (name: string, after: ReadonlySet<string>) =>
    Effect.logInfo(`${worktree.id}: ${name} ${after.has(name) ? "is now its own" : "is shared again"}`)

  const placeOwned = Effect.fnUntraced(function* (after: ReadonlySet<string>) {
    const moved = movedBetween(layout.infraNodes, { before: yield* SubscriptionRef.get(ownedNames), after })

    yield* Effect.forEach(moved, (name) => RcMap.invalidate(leases, name), { discard: true })
    yield* Effect.forEach(moved, (name) => logMove(name, after), { discard: true })
    yield* SubscriptionRef.set(ownedNames, after)
  })

  const demand = (roots: ReadonlySet<string>) => SubscriptionRef.set(demanded, demandedNames(layout.services, roots))

  const infraMoved = (service: ServiceNode) =>
    signalOnChange(
      SubscriptionRef.changes(ownedNames).pipe(
        Stream.map((owned) => service.uses.map((name) => owned.has(name)).join(",")),
        Stream.changes
      )
    )

  const placements = (service: ServiceNode) =>
    Stream.zipLatest(SubscriptionRef.changes(demanded), SubscriptionRef.changes(ownedNames)).pipe(
      Stream.map(([wanted, owned]) => placementOf(service, { wanted, owned, shared })),
      Stream.changes
    )

  return { envOf, placeOwned, demand, infraMoved, placements }
})
