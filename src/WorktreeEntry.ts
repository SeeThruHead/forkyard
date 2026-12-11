import { Data } from "effect"
import type { InfraView, ServiceView, WorktreeView } from "./Model.ts"

export type WorktreeEntry = Data.TaggedEnum<{
  All: {}
  Processes: {}
  Daemon: {}
  Infra: { readonly name: string; readonly view: InfraView }
  Service: { readonly name: string; readonly view: ServiceView }
}>

export const WorktreeEntry = Data.taggedEnum<WorktreeEntry>()

export type ServiceEntry = Data.TaggedEnum.Value<WorktreeEntry, "Service">

export const keyOfInfra = (name: string) => `infra:${name}`

export const entriesOf = (worktree: WorktreeView): ReadonlyArray<WorktreeEntry> => [
  WorktreeEntry.All(),
  WorktreeEntry.Processes(),
  ...Object.entries(worktree.infra).map(([name, view]) => WorktreeEntry.Infra({ name, view })),
  ...Object.entries(worktree.services).map(([name, view]) => WorktreeEntry.Service({ name, view })),
  WorktreeEntry.Daemon()
]

export const entryKey = WorktreeEntry.$match({
  All: () => "all",
  Processes: () => "processes",
  Daemon: () => "forkyard",
  Infra: ({ name }) => keyOfInfra(name),
  Service: ({ name }) => name
})

export const serviceEntryOf = WorktreeEntry.$match({
  All: (): ServiceEntry | undefined => undefined,
  Processes: () => undefined,
  Daemon: () => undefined,
  Infra: () => undefined,
  Service: (entry) => entry
})

export const showsAllOutput = WorktreeEntry.$match({
  All: () => true,
  Processes: () => false,
  Daemon: () => false,
  Infra: () => false,
  Service: () => false
})
