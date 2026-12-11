import { Array, type Record, Result } from "effect"
import type { WorktreeId } from "./Ids.ts"

export type DemandCounts = Record.ReadonlyRecord<string, number>

export type Demand = { readonly sharedId: WorktreeId; readonly service: string }

const keyOf = ({ sharedId, service }: Demand) => `${sharedId}/${service}`

export const adjust = (demand: Demand, by: number) => (counts: DemandCounts) => {
  const key = keyOf(demand)

  return { ...counts, [key]: (counts[key] ?? 0) + by }
}

const demandedName =
  (prefix: string) =>
  ([key, count]: readonly [string, number]) => {
    if (count <= 0) return Result.failVoid

    if (!key.startsWith(prefix)) return Result.failVoid

    return Result.succeed(key.slice(prefix.length))
  }

export const demandedIn =
  (sharedId: WorktreeId) =>
  (counts: DemandCounts): ReadonlySet<string> =>
    new Set(Array.filterMap(Object.entries(counts), demandedName(`${sharedId}/`)))
