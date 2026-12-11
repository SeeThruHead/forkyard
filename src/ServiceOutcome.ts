import { Cause, Data, Duration } from "effect"
import { type RunRef, ServiceState } from "./Model.ts"
import type { OnExit } from "./Stack.ts"

export type Outcome = Data.TaggedEnum<{ Exited: { readonly code: number }; RestartRequested: {}; FilesChanged: {} }>

export const Outcome = Data.taggedEnum<Outcome>()

export type Ending = { readonly run: RunRef; readonly outcome: Outcome; readonly restarting: boolean }

export const reasonOf = (cause: Cause.Cause<unknown>) => Cause.pretty(cause).split("\n")[0]?.slice(0, 300) ?? "failed"

export const describe = Outcome.$match({
  Exited: ({ code }) => `exited with ${code}`,
  RestartRequested: () => "restart requested",
  FilesChanged: () => "files changed"
})

export const crashed = Outcome.$match({ Exited: ({ code }) => code !== 0, RestartRequested: () => false, FilesChanged: () => false })

const restartsAfterExit = (onExit: OnExit, code: number) => {
  if (onExit === "restart") return true

  if (onExit === "restart-on-failure") return code !== 0

  return false
}

export const shouldRestart = (onExit: OnExit, outcome: Outcome) =>
  Outcome.$match(outcome, {
    Exited: ({ code }) => restartsAfterExit(onExit, code),
    RestartRequested: () => true,
    FilesChanged: () => true
  })

const failedState = (run: RunRef, outcome: Outcome) => ServiceState.cases.Failed.make({ reason: describe(outcome), run })

const settledState = (run: RunRef, outcome: Outcome) =>
  Outcome.$match(outcome, {
    Exited: ({ code }) => (code === 0 ? ServiceState.cases.Done.make({ run }) : failedState(run, outcome)),
    RestartRequested: () => failedState(run, outcome),
    FilesChanged: () => failedState(run, outcome)
  })

export const endState = ({ run, outcome, restarting }: Ending): ServiceState => {
  if (restarting) return ServiceState.cases.Restarting.make({ run, reason: describe(outcome) })

  return settledState(run, outcome)
}

export const restartDelay = (failures: number) => Duration.seconds(failures === 0 ? 1 : Math.min(30, 2 ** failures))
