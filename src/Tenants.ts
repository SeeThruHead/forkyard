import { Array, Clock, Context, Effect, Layer, Ref, Result, Schema, type Scope } from "effect"
import { SqlClient } from "effect/sql"
import { AbsolutePath, BranchSlug, type InfraName, Port, ProjectName, WorktreeId } from "./Ids.ts"
import { reapable } from "./infra/Reaping.ts"
import type { Worktree } from "./Stack.ts"

const StoredWorktree = Schema.Struct({
  id: WorktreeId,
  project: ProjectName,
  branch: BranchSlug,
  root: AbsolutePath,
  profile: Schema.String,
  domain: Schema.String,
  proxyPort: Port
})

const decodeWorktree = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredWorktree))

const TenantRow = Schema.Struct({
  tenant: Schema.String,
  worktree: Schema.String,
  root: Schema.String,
  last_used: Schema.Number
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(TenantRow))

export type TenantPool = { readonly infra: InfraName; readonly instance: string }

const poolPrefix = ({ infra, instance }: TenantPool) => `${infra}|${instance}|`

const liveKey = (pool: TenantPool, tenant: string) => `${poolPrefix(pool)}${tenant}`

const adjust = (key: string, by: number) => (live: Readonly<Record<string, number>>) => {
  const count = (live[key] ?? 0) + by

  if (count > 0) return { ...live, [key]: count }

  return Object.fromEntries(Object.entries(live).filter(([other]) => other !== key))
}

const tenantsIn = (pool: TenantPool, live: Readonly<Record<string, number>>) => {
  const prefix = poolPrefix(pool)

  return new Set(
    Array.filterMap(Object.keys(live), (key) => (key.startsWith(prefix) ? Result.succeed(key.slice(prefix.length)) : Result.failVoid))
  )
}

export class Tenants extends Context.Service<
  Tenants,
  {
    readonly use: (pool: TenantPool, tenant: Worktree) => Effect.Effect<void, never, Scope.Scope>
    readonly unused: (pool: TenantPool, graceMillis: number) => Effect.Effect<ReadonlyArray<Worktree>>
    readonly forget: (pool: TenantPool, tenant: string) => Effect.Effect<void>
  }
>()("forkyard/Tenants") {
  static readonly layer = Layer.effect(
    Tenants,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const live = yield* Ref.make<Readonly<Record<string, number>>>({})

      const stamp = ({ infra, instance }: TenantPool, tenant: Worktree) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap(
            (now) =>
              sql`INSERT INTO infra_tenants (infra, instance, tenant, worktree, root, last_used)
                VALUES (${infra}, ${instance}, ${tenant.id}, ${JSON.stringify(tenant)}, ${tenant.root}, ${now})
                ON CONFLICT (infra, instance, tenant, root) DO UPDATE SET last_used = excluded.last_used, worktree = excluded.worktree`
          ),
          Effect.orDie,
          Effect.asVoid
        )

      const use = (pool: TenantPool, tenant: Worktree) => {
        const key = liveKey(pool, tenant.id)

        return Effect.acquireRelease(Ref.update(live, adjust(key, 1)).pipe(Effect.andThen(stamp(pool, tenant))), () =>
          Ref.update(live, adjust(key, -1)).pipe(Effect.andThen(stamp(pool, tenant)))
        )
      }

      const rowsOf = ({ infra, instance }: TenantPool) =>
        sql`SELECT tenant, worktree, root, last_used FROM infra_tenants WHERE infra = ${infra} AND instance = ${instance}`.pipe(
          Effect.flatMap(decodeRows),
          Effect.orDie
        )

      const liveTenants = (pool: TenantPool) => Ref.get(live).pipe(Effect.map((all) => tenantsIn(pool, all)))

      const unused = Effect.fn("Tenants.unused")(function* (pool: TenantPool, graceMillis: number) {
        const rows = yield* rowsOf(pool)
        const usages = rows.map((row) => ({ tenant: row.tenant, root: row.root, lastUsed: row.last_used }))
        const now = yield* Clock.currentTimeMillis
        const doomed = reapable({ usages, live: yield* liveTenants(pool), now, graceMillis })

        return yield* Effect.forEach(doomed, (tenant) =>
          decodeWorktree(rows.find((row) => row.tenant === tenant)?.worktree ?? "").pipe(Effect.orDie)
        )
      })

      const forget = ({ infra, instance }: TenantPool, tenant: string) =>
        sql`DELETE FROM infra_tenants WHERE infra = ${infra} AND instance = ${instance} AND tenant = ${tenant}`.pipe(
          Effect.orDie,
          Effect.asVoid
        )

      return Tenants.of({ use, unused, forget })
    })
  )
}
