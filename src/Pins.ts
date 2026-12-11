import { Array, Context, Effect, Layer, Result, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import { SqlClient } from "effect/sql"
import { sameNames } from "./Names.ts"
import type { Pinned } from "./Pinned.ts"
import type { WorktreeId } from "./Ids.ts"

export type PinKind = "own" | "start"

const PinRow = Schema.Struct({ worktree: Schema.String, service: Schema.String, kind: Schema.Literals(["own", "start"]) })

type PinRow = typeof PinRow.Type

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(PinRow))

export type PinScope = { readonly id: WorktreeId; readonly kind: PinKind }

const pinnedName =
  ({ id, kind }: PinScope) =>
  (row: PinRow) => {
    if (row.worktree !== id) return Result.failVoid

    if (row.kind !== kind) return Result.failVoid

    return Result.succeed(row.service)
  }

const namesIn = (rows: ReadonlyArray<PinRow>, scope: PinScope): ReadonlySet<string> => new Set(Array.filterMap(rows, pinnedName(scope)))

export class Pins extends Context.Service<
  Pins,
  {
    readonly pin: (scope: PinScope, service: string) => Effect.Effect<void>
    readonly unpin: (scope: PinScope, service: string) => Effect.Effect<void>
    readonly changes: (scope: PinScope) => Stream.Stream<ReadonlySet<string>>
    readonly pinned: (id: WorktreeId) => Stream.Stream<Pinned>
  }
>()("forkyard/Pins") {
  static readonly layer = Layer.effect(
    Pins,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const load = sql`SELECT worktree, service, kind FROM pins`.pipe(Effect.flatMap(decodeRows), Effect.orDie)
      const state = yield* SubscriptionRef.make(yield* load)
      const writing = yield* Semaphore.make(1)
      const reload = load.pipe(Effect.flatMap((rows) => SubscriptionRef.set(state, rows)))

      const thenPublish = <E>(change: Effect.Effect<unknown, E>) =>
        change.pipe(Effect.orDie, Effect.andThen(reload), Semaphore.withPermit(writing))

      const pin = ({ id, kind }: PinScope, service: string) =>
        thenPublish(sql`INSERT OR IGNORE INTO pins (worktree, service, kind) VALUES (${id}, ${service}, ${kind})`)

      const unpin = ({ id, kind }: PinScope, service: string) =>
        thenPublish(sql`DELETE FROM pins WHERE worktree = ${id} AND service = ${service} AND kind = ${kind}`)

      const changes = (scope: PinScope) =>
        SubscriptionRef.changes(state).pipe(
          Stream.map((rows) => namesIn(rows, scope)),
          Stream.changesWith(sameNames)
        )

      const pinned = (id: WorktreeId) =>
        Stream.zipLatestWith(changes({ id, kind: "own" }), changes({ id, kind: "start" }), (own, started): Pinned => ({ own, started }))

      return Pins.of({ pin, unpin, changes, pinned })
    })
  )
}
