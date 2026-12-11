import type { DaemonId } from "./Ids.ts"
import { type Command, Launch, launchOf, type Run } from "./Stack.ts"

export const daemonLabel = "forkyard.daemon"

export const runLabel = "forkyard.run"

const isDockerCommand = (command: Command) => command.command.split("/").at(-1) === "docker" && command.args[0] === "run"

export const isDockerRun = (run: Run) => Launch.$match(launchOf(run), { Command: isDockerCommand, Shell: () => false })

const labelled = (command: Command, labels: { readonly daemon: DaemonId; readonly run: string }): Command => ({
  command: command.command,
  args: ["run", "--label", `${daemonLabel}=${labels.daemon}`, "--label", `${runLabel}=${labels.run}`, ...command.args.slice(1)]
})

export const labelledContainer = (run: Run, labels: { readonly daemon: DaemonId; readonly run: string }): Run =>
  Launch.$match(launchOf(run), {
    Command: (command): Run => (isDockerCommand(command) ? labelled(command, labels) : run),
    Shell: (): Run => run
  })
