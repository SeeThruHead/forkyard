import { Array, Result } from "effect"
import { Lifecycle, type ServiceNode } from "./Stack.ts"

export type OwnedRequest = {
  readonly services: ReadonlyArray<ServiceNode>
  readonly pinned: ReadonlySet<string>
  readonly sharedAcrossWorktrees?: ReadonlySet<string>
}

const runsOnce = Lifecycle.$match({ LongRunning: () => false, RunOnce: () => true })

const isTask = (service: ServiceNode) => runsOnce(service.lifecycle)

const namesWhere = (services: ReadonlyArray<ServiceNode>, keep: (service: ServiceNode) => boolean) =>
  Array.filterMap(services, (service) => (keep(service) ? Result.succeed(service.name) : Result.failVoid))

const growsInto = (owned: ReadonlySet<string>) => (service: ServiceNode) => {
  if (isTask(service)) return false

  if (service.calls.some((callee) => owned.has(callee))) return true

  return service.uses.some((infra) => owned.has(infra))
}

const isOwnedService = (owned: ReadonlySet<string>) => (service: ServiceNode) => {
  if (isTask(service)) return false

  return owned.has(service.name)
}

const consumedBy = (services: ReadonlyArray<ServiceNode>, owned: ReadonlySet<string>) =>
  services.filter(isOwnedService(owned)).flatMap((service) => service.consumes)

const settle = (services: ReadonlyArray<ServiceNode>, owned: ReadonlySet<string>): ReadonlySet<string> => {
  const next = new Set([...owned, ...namesWhere(services, growsInto(owned)), ...consumedBy(services, owned)])

  if (next.size === owned.size) return owned

  return settle(services, next)
}

const waitsOn = (owned: ReadonlySet<string>, task: ServiceNode) => (service: ServiceNode) => {
  if (!owned.has(service.name)) return false

  return service.after.includes(task.name)
}

const runsHere = (services: ReadonlyArray<ServiceNode>, owned: ReadonlySet<string>) => (task: ServiceNode) => {
  if (owned.has(task.name)) return false

  if (!services.some(waitsOn(owned, task))) return false

  return task.prepares.every((infra) => owned.has(infra))
}

const withTasks = (services: ReadonlyArray<ServiceNode>, owned: ReadonlySet<string>): ReadonlySet<string> => {
  const tasks = services.filter(isTask).filter(runsHere(services, owned))

  if (tasks.length === 0) return owned

  return withTasks(services, new Set([...owned, ...tasks.map((task) => task.name)]))
}

export const ownedNames = ({ services, pinned, sharedAcrossWorktrees = new Set() }: OwnedRequest): ReadonlySet<string> => {
  const taskNames = new Set<string>(namesWhere(services, isTask))
  const placeable = new Set([...pinned].filter((name) => !taskNames.has(name)).filter((name) => !sharedAcrossWorktrees.has(name)))

  return withTasks(services, settle(services, placeable))
}

const dependenciesOf = (services: ReadonlyArray<ServiceNode>, names: ReadonlySet<string>) =>
  services.filter((service) => names.has(service.name)).flatMap((service) => service.after)

export const demandedNames = (services: ReadonlyArray<ServiceNode>, roots: ReadonlySet<string>): ReadonlySet<string> => {
  const next = new Set([...roots, ...dependenciesOf(services, roots)])

  if (next.size === roots.size) return roots

  return demandedNames(services, next)
}
