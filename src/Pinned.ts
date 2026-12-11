import { Array, Result } from "effect"
import { isLongRunning } from "./ServiceNodes.ts"
import type { ServiceNode } from "./Stack.ts"

export type Pinned = { readonly own: ReadonlySet<string>; readonly started: ReadonlySet<string> }

const ownedLongRunning = (own: ReadonlySet<string>) => (service: ServiceNode) => {
  if (!isLongRunning(service)) return Result.failVoid

  if (!own.has(service.name)) return Result.failVoid

  return Result.succeed(service.name)
}

export const roots = ({ own, started }: Pinned, services: ReadonlyArray<ServiceNode>): ReadonlySet<string> =>
  new Set([...Array.filterMap(services, ownedLongRunning(own)), ...started])

export const nothing: Pinned = { own: new Set(), started: new Set() }

export const startedNotOwned = ({ own, started }: Pinned, services: ReadonlyArray<ServiceNode>) =>
  services.filter((service) => started.has(service.name)).filter((service) => !own.has(service.name))
