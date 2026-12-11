import { ServiceState, ServiceView } from "./Model.ts"
import { Exposure, Lifecycle, Node, Readiness, type ServiceNode, urlOf, type Worktree } from "./Stack.ts"

export type Target = { readonly worktree: Worktree; readonly service: ServiceNode }

export const isService = Node.$is("Service")

export const isInfra = Node.$is("Infra")

const isLongRunningLifecycle = Lifecycle.$match({ LongRunning: () => true, RunOnce: () => false })

export const isLongRunning = (service: ServiceNode) => isLongRunningLifecycle(service.lifecycle)

export const isRouted = Exposure.$match({ Routed: () => true, Internal: () => false })

export const healthPathOf = Exposure.$match({ Routed: ({ health }): string | undefined => health, Internal: () => undefined })

export const worktreeAttributes = (worktree: Worktree) => ({
  "forkyard.worktree": worktree.id,
  "forkyard.project": worktree.project,
  "forkyard.branch": worktree.branch
})

export const serviceAttributes = ({ worktree, service }: Target) => ({
  ...worktreeAttributes(worktree),
  "forkyard.service": service.name,
  "forkyard.lifecycle": service.lifecycle._tag,
  "forkyard.exposure": service.exposure._tag
})

const unroutedViewOf = (lifecycle: Lifecycle, state: ServiceState): ServiceView =>
  Lifecycle.$match(lifecycle, {
    LongRunning: () => ServiceView.cases.Worker.make({ state }),
    RunOnce: () => ServiceView.cases.Task.make({ state })
  })

export const viewOf = ({ worktree, service }: Target, state: ServiceState): ServiceView =>
  Exposure.$match(service.exposure, {
    Routed: () => ServiceView.cases.Http.make({ url: urlOf(worktree, service.name), state }),
    Internal: () => unroutedViewOf(service.lifecycle, state)
  })

export const waitingViewOf = (target: Target) => viewOf(target, ServiceState.cases.Waiting.make({}))

type ReadyLine = { readonly readyLine?: RegExp }

const readyLineOfReadiness = Readiness.$match({
  Started: (): ReadyLine => ({}),
  Healthy: (): ReadyLine => ({}),
  LogLine: ({ pattern }): ReadyLine => ({ readyLine: pattern })
})

export const readyLineOf = (service: ServiceNode) =>
  Lifecycle.$match(service.lifecycle, {
    LongRunning: ({ ready }) => readyLineOfReadiness(ready),
    RunOnce: (): ReadyLine => ({})
  })
