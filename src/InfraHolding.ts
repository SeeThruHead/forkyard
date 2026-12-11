import { Clock, Effect, Metric, Ref, Context, Layer } from "effect"
import { owned } from "./Env.ts"
import type { InfraName, WorktreeId } from "./Ids.ts"
import { InfraManager } from "./InfraManager.ts"
import * as Metrics from "./Metrics.ts"
import { InfraView } from "./Model.ts"
import { worktreeAttributes } from "./ServiceNodes.ts"
import { InfraError, type InfraServer, type InfraSpec, type Worktree } from "./Stack.ts"
import { Status } from "./Status.ts"

type Held = { readonly spec: InfraSpec; readonly server: InfraServer; readonly worktree: Worktree }

type Lease = { readonly spec: InfraSpec; readonly tenant: Worktree }

export type InfraRequest = { readonly id: WorktreeId; readonly infra: InfraName; readonly action: string }

const heldKey = (id: WorktreeId, name: InfraName) => `${id}|${name}`

const without = <A>(entries: Readonly<Record<string, A>>, key: string) =>
  Object.fromEntries(Object.entries(entries).filter(([entry]) => entry !== key))

const make = Effect.gen(function* () {
  const infra = yield* InfraManager
  const status = yield* Status
  const held = yield* Ref.make<Readonly<Record<string, Held>>>({})

  const hold = (worktree: Worktree, entry: Omit<Held, "worktree">) => {
    const key = heldKey(worktree.id, entry.spec.name)

    return Ref.update(held, (all) => ({ ...all, [key]: { ...entry, worktree } })).pipe(
      Effect.andThen(Effect.addFinalizer(() => Ref.update(held, (all) => without(all, key))))
    )
  }

  const act = Effect.fn("Supervisor.infraAction")(function* ({ id, infra: name, action }: InfraRequest) {
    const entry = (yield* Ref.get(held))[heldKey(id, name)]

    if (!entry) return yield* new InfraError({ infra: name, message: `${id} is not running ${name}` })

    return yield* infra.act({ spec: entry.spec, server: entry.server, worktree: entry.worktree, action })
  })

  const recordStarted = (spec: InfraSpec, began: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Metric.update(Metric.withAttributes(Metrics.infraStart, { "forkyard.infra": spec.name }), now - began))
    )

  const readyView = (spec: InfraSpec, server: InfraServer) => {
    const url = Object.values(server.urls)[0]

    return InfraView.cases.InfraReady.make({ scope: spec.scope, instance: server.instance, ...(url ? { url } : {}) })
  }

  const acquire = Effect.fn("Supervisor.acquireInfra")(
    function* (worktree: Worktree, { spec, tenant }: Lease) {
      yield* Effect.annotateCurrentSpan({
        ...worktreeAttributes(worktree),
        "forkyard.infra": spec.name,
        "forkyard.infra.scope": spec.scope,
        "forkyard.infra.tenant": tenant.id
      })
      yield* status.infra({ id: worktree.id, name: spec.name }, InfraView.cases.InfraStarting.make({ scope: spec.scope }))

      const began = yield* Clock.currentTimeMillis
      const lease = yield* infra.acquire(spec, tenant)

      yield* hold(worktree, { spec, server: lease.server })
      yield* status.infra({ id: worktree.id, name: spec.name }, readyView(spec, lease.server))
      yield* recordStarted(spec, began)

      return owned(`infra:${spec.name}`, lease.env)
    },
    (effect, worktree, { spec }) =>
      effect.pipe(
        Effect.tapError((error) =>
          status.infra({ id: worktree.id, name: spec.name }, InfraView.cases.InfraFailed.make({ scope: spec.scope, reason: String(error) }))
        )
      )
  )

  return { acquire, act }
})

export class InfraHolding extends Context.Service<InfraHolding>()("forkyard/InfraHolding", { make }) {
  static readonly layer = Layer.effect(InfraHolding, InfraHolding.make)
}
