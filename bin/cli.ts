import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Config, Console, Effect, FileSystem, Layer, Option, Path, Predicate, Schema, Stream } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ForkyardClient } from "../src/Client.ts"
import { AbsolutePath, InfraName, ownerOfWorktree, ServiceName, type WorktreeId } from "../src/Ids.ts"
import { defaultHome, runDaemon } from "../src/main-daemon.ts"
import { packageVersion, protocolVersion } from "../src/Package.ts"
import { layer as osLayer, Os, unsupportedHere } from "../src/platform/Os.ts"
import { findStackFile, stackFileLocations } from "../src/StackFile.ts"
import { View } from "../tui/View.ts"
import * as Service from "./service.ts"
import {
  type EnvVar,
  infraLabel,
  infraUrl,
  isSettled,
  runOf,
  serviceUrl,
  type Snapshot,
  stateDetail,
  viewLabel,
  type WorktreeView
} from "../src/Model.ts"

const home = Config.String("FORKYARD_HOME").pipe(Config.withDefault(defaultHome))

const tooOld = (daemon: string) =>
  `the running forkyard daemon is ${daemon}, older than this forkyard (v${packageVersion}, protocol ${protocolVersion}). Restart the daemon to upgrade it.`

const requireCompatibleDaemon = ForkyardClient.use((forkyard) => forkyard.Info()).pipe(
  Effect.mapError(() => tooOld("too old to report its version")),
  Effect.flatMap((info) =>
    (info.protocol ?? 0) < protocolVersion ? Effect.fail(tooOld(`v${info.version ?? "?"} (protocol ${info.protocol ?? 0})`)) : Effect.void
  )
)

const client = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const os = yield* Os
    const socket = os.ipcPath(yield* home)

    if (!(yield* fs.exists(socket))) return yield* Effect.fail("forkyard is not running. Start it with: forkyard daemon")

    return Layer.provideMerge(Layer.effectDiscard(requireCompatibleDaemon), ForkyardClient.layer(socket))
  })
)

const findRoot = Effect.fn("findRoot")(function* (dir: string): Effect.fn.Return<AbsolutePath, string, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = path.dirname(dir)

  if (Option.isSome(yield* findStackFile({ fs, path }, dir))) return AbsolutePath.make(dir)

  if (parent === dir) return yield* Effect.fail(`no ${stackFileLocations.join(" or ")} in this directory or any parent`)

  return yield* findRoot(parent)
})

const firstLine = (output: string) => output.trim().split(/[\n,]/)[0]?.trim() ?? ""

const askVcs = (root: string, { command, args }: { readonly command: string; readonly args: ReadonlyArray<string> }) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.string(ChildProcess.make(command, [...args], { cwd: root }))).pipe(
    Effect.map(firstLine),
    Effect.orElseSucceed(() => "")
  )

const jjBookmark = (root: string) =>
  askVcs(root, {
    command: "jj",
    args: ["log", "-r", "heads(::@ & bookmarks())", "--no-graph", "-T", 'local_bookmarks.map(|b| b.name()).join(",") ++ "\\n"']
  })

const gitBranch = (root: string) =>
  askVcs(root, { command: "git", args: ["rev-parse", "--abbrev-ref", "HEAD"] }).pipe(
    Effect.map((branch) => (branch === "HEAD" ? "" : branch))
  )

const branchOf = Effect.fn("branchOf")(function* (root: string) {
  const path = yield* Path.Path
  const jj = yield* jjBookmark(root)

  if (jj) return jj
  const git = yield* gitBranch(root)

  if (git) return git

  return path.basename(root)
})

const describe = (worktree: WorktreeView) => {
  const infra = Object.entries(worktree.infra).map(
    ([name, view]) => `  ${name.padEnd(14)} ${infraLabel(view).padEnd(10)} ${infraUrl(view) ?? ""}`
  )

  const services = Object.entries(worktree.services).map(
    ([name, view]) =>
      `  ${name.padEnd(14)} ${viewLabel(view).padEnd(10)} ${serviceUrl(view) ?? stateDetail(view.state) ?? ""}${view.sharedWith ? `  (shared with ${view.sharedWith})` : ""}`
  )

  return [...infra, ...services].join("\n")
}

const invokedFrom = Config.String("INIT_CWD").pipe(Config.option, Effect.map(Option.getOrElse(() => process.cwd())))

const target = Effect.fn("target")(function* (branch: Option.Option<string>) {
  const root = yield* findRoot(yield* invokedFrom)
  const name = Option.isSome(branch) ? branch.value : yield* branchOf(root)

  return { root, branch: name }
})

const snapshot = ForkyardClient.use((forkyard) =>
  forkyard.Status().pipe(Stream.runHead, Effect.map(Option.getOrElse((): Snapshot => ({}))))
)

const runningHere = Effect.fn("runningHere")(function* () {
  const root = yield* findRoot(yield* invokedFrom)
  const match = Object.values(yield* snapshot).find((worktree) => worktree.root === root)

  if (!match) return yield* Effect.fail("this worktree is not running. Start it with: forkyard up")

  return match
})

const serviceArgument = Argument.String("service").pipe(Argument.withDescription("Service name from forkyard.config.ts"))

const parseService = (name: string) => ServiceName.makeEffect(name).pipe(Effect.mapError(() => `"${name}" is not a service name`))

const branchFlag = Flag.String("branch").pipe(Flag.optional, Flag.withDescription("Branch name to use instead of the git branch"))

const daemon = Command.make("daemon", {}, () => home.pipe(Effect.flatMap(runDaemon))).pipe(
  Command.withDescription("Run the forkyard daemon in the foreground")
)

const stoppedWhileStarting = (id: WorktreeId) =>
  `${id} stopped while starting. The reason is in the forkyard log: run forkyard attach, or read the daemon's output.`

const presentOrStopped = (id: WorktreeId) => (worktree: WorktreeView | undefined) =>
  worktree ? Effect.succeed(worktree) : Effect.fail(stoppedWhileStarting(id))

const awaitSettled = (id: WorktreeId) =>
  ForkyardClient.use((forkyard) =>
    forkyard.Status().pipe(
      Stream.map((all) => all[id]),
      Stream.mapEffect(presentOrStopped(id)),
      Stream.filter(isSettled),
      Stream.runHead,
      Effect.timeoutOption("180 seconds"),
      Effect.map(Option.flatten)
    )
  )

const profileFlag = Flag.String("profile").pipe(Flag.withDefault("default"), Flag.withDescription("Profile from forkyard.config.ts"))

const up = Command.make("up", { branch: branchFlag, profile: profileFlag }, ({ branch, profile }) =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const request = yield* target(branch)
    const { id } = yield* forkyard.Up({ ...request, profile })
    yield* Console.log(`${id} starting from ${request.root}`)

    const settled = yield* awaitSettled(id)
    yield* Option.match(settled, {
      onNone: () => Console.log("still starting, see forkyard status"),
      onSome: (worktree) => Console.log(describe(worktree))
    })
    yield* Console.log(`dashboard: ${(yield* forkyard.Info()).dashboard}/#/wt/${id}`)
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Start this worktree's stack"))

const down = Command.make("down", {}, () =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const worktree = yield* runningHere()

    yield* forkyard.Down({ id: worktree.id })
    yield* Console.log(`${worktree.id} stopped`)
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Stop this worktree's stack"))

const status = Command.make("status", {}, () =>
  Effect.gen(function* () {
    const worktrees = Object.values(yield* snapshot)
    const lines = worktrees.map((worktree) => `${worktree.id}  (${worktree.root})\n${describe(worktree)}`)

    yield* Console.log(lines.length === 0 ? "no worktrees running" : lines.join("\n\n"))
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Show every running worktree"))

const formatEnvLine = (entry: EnvVar) =>
  `${entry.key.padEnd(38)} ${entry.source.padEnd(18)} ${entry.value}${entry.replaced ? `   (was ${entry.replaced})` : ""}${entry.warning ? "   !" : ""}`

const env = Command.make("env", { service: serviceArgument }, ({ service }) =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const worktree = yield* runningHere()
    const name = yield* parseService(service)
    const vars = yield* forkyard.Env({ id: worktree.id, service: name })

    yield* Console.log(vars.map(formatEnvLine).join("\n"))
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Show the env a service was started with, and where each value came from"))

type ServiceRpc = "Own" | "Share" | "Start" | "Stop"

type ServiceCommand = {
  readonly name: string
  readonly rpc: ServiceRpc
  readonly done: (said: { readonly worktree: string; readonly service: string }) => string
  readonly description: string
}

const serviceCommand = ({ name, rpc, done, description }: ServiceCommand) =>
  Command.make(name, { service: serviceArgument }, ({ service }) =>
    Effect.gen(function* () {
      const forkyard = yield* ForkyardClient
      const worktree = yield* runningHere()
      const parsed = yield* parseService(service)
      yield* forkyard[rpc]({ id: worktree.id, service: parsed })
      yield* Console.log(done({ worktree: worktree.id, service }))
    }).pipe(Effect.scoped, Effect.provide(client))
  ).pipe(Command.withDescription(description))

const ownCommand = serviceCommand({
  name: "own",
  rpc: "Own",
  done: ({ worktree, service }) => `${worktree} runs ${service} here from now on`,
  description: "Run this worktree's own copy of a service or infra instead of the shared one"
})

const shareCommand = serviceCommand({
  name: "share",
  rpc: "Share",
  done: ({ worktree, service }) => `${worktree} uses the shared ${service} again, unless it calls or uses something that runs here`,
  description: "Undo own: use the shared copy of a service or infra again"
})

const startCommand = serviceCommand({
  name: "start",
  rpc: "Start",
  done: ({ worktree, service }) => `${worktree} starts ${service}, here or shared, with what it waits on`,
  description: "Start a service this worktree needs, here if it runs here and in the shared stack otherwise"
})

const stopCommand = serviceCommand({
  name: "stop",
  rpc: "Stop",
  done: ({ worktree, service }) => `${worktree} no longer asks for ${service}`,
  description: "Undo start: stop asking for a service"
})

const sharedUpdate = Command.make("update", {}, () =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const worktree = yield* runningHere()
    yield* Console.log(yield* forkyard.UpdateShared({ id: worktree.id }))
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Move the shared stack to the latest commit of its ref, e.g. origin/main, and restart what it runs"))

const sharedCommand = Command.make("shared").pipe(
  Command.withDescription("The stack of services worktrees share"),
  Command.withSubcommands([sharedUpdate])
)

const logs = Command.make("logs", { service: serviceArgument }, ({ service }) =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const worktree = yield* runningHere()
    const name = yield* parseService(service)
    const state = worktree.services[name]?.state
    const run = state ? runOf(state) : undefined

    if (!run) return yield* Console.log(`${service} has not started yet`)

    yield* Console.log(`run #${run.run} (pid ${run.pid}) of ${ownerOfWorktree(worktree.id)}/${service}`)
    yield* forkyard.RunLog({ runId: run.runId }).pipe(Stream.runForEach((line) => Console.log(line.line)))
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Follow the current run's logs for a service"))

const infraArgument = Argument.String("infra").pipe(Argument.withDescription("Infra name from forkyard.config.ts, e.g. postgres"))
const actionArgument = Argument.String("action").pipe(Argument.withDescription("What to do, e.g. refresh-golden or reset-database"))

const infraCommand = Command.make("infra", { infra: infraArgument, action: actionArgument }, ({ infra, action }) =>
  Effect.gen(function* () {
    const forkyard = yield* ForkyardClient
    const worktree = yield* runningHere()
    const report = yield* forkyard.InfraAction({ id: worktree.id, infra: InfraName.make(infra), action })

    yield* Console.log(report)
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Run an action on this worktree's infra, e.g. forkyard infra postgres refresh-golden"))

const startTarget = Effect.fn("startTarget")(function* () {
  const root = yield* findRoot(yield* invokedFrom).pipe(Effect.option)

  if (Option.isNone(root)) return undefined

  return { root: root.value, branch: yield* branchOf(root.value) }
})

const startingView = (checkout: { readonly root: AbsolutePath; readonly branch: string } | undefined): View =>
  checkout ? View.Checkout(checkout) : View.Home()

class TuiUnavailable extends Schema.TaggedError<TuiUnavailable>()("TuiUnavailable", { message: Schema.String }) {}

const loadTui = Effect.tryPromise({
  try: () => import("../tui/Attach.tsx"),
  catch: (cause) => new TuiUnavailable({ message: `the terminal UI could not be loaded: ${String(cause)}` })
})

const attach = Command.make("attach", {}, () =>
  Effect.gen(function* () {
    const checkout = yield* startTarget()
    const tui = yield* loadTui
    yield* tui.attach(yield* Effect.context<ForkyardClient>(), startingView(checkout))
  }).pipe(Effect.scoped, Effect.provide(client))
).pipe(Command.withDescription("Open the terminal UI on this checkout's worktree, or on every worktree when run elsewhere"))

const serviceInstall = Command.make("install", {}, () => home.pipe(Effect.flatMap(Service.install))).pipe(
  Command.withDescription("Run the daemon as a login service (launchd on macOS, systemd on Linux and WSL)")
)

const serviceUninstall = Command.make("uninstall", {}, () => Service.uninstall).pipe(Command.withDescription("Remove the daemon service"))
const serviceRestart = Command.make("restart", {}, () => Service.restart).pipe(Command.withDescription("Restart the daemon service"))
const serviceStatus = Command.make("status", {}, () => Service.status).pipe(Command.withDescription("Show the daemon service's state"))

const service = Command.make("service").pipe(
  Command.withSubcommands([serviceInstall, serviceUninstall, serviceRestart, serviceStatus]),
  Command.withDescription("Manage the daemon as a background service")
)

const update = Command.make("update", {}, () => Service.update).pipe(
  Command.withDescription("Update forkyard, the menu bar app if installed with brew, and the running daemon")
)

const forkyard = Command.make("forkyard").pipe(
  Command.withSubcommands([
    daemon,
    up,
    down,
    status,
    env,
    ownCommand,
    shareCommand,
    startCommand,
    stopCommand,
    sharedCommand,
    logs,
    attach,
    infraCommand,
    service,
    update
  ])
)

const messageOf = (error: unknown): string => {
  if (Predicate.isString(error)) return error

  if (!Predicate.isError(error)) return String(error)

  if (error.message) return error.message

  return error.cause === undefined ? "" : messageOf(error.cause)
}

const shownByTheCli = (cause: Cause.Cause<unknown>) =>
  Option.exists(Cause.findErrorOption(cause), (error) => error instanceof CliError.ShowHelp)

const alreadyShown = (cause: Cause.Cause<unknown>) => Cause.hasInterruptsOnly(cause) || shownByTheCli(cause)

const report = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause).pipe(Option.map(messageOf), Option.filter(Boolean)), {
    onNone: () => Console.error(Cause.pretty(cause)),
    onSome: (message) => Console.error(`forkyard: ${message}`)
  })

const unsupported = unsupportedHere()

if (unsupported) {
  console.error(unsupported)
  process.exitCode = 1
} else {
  forkyard.pipe(
    Command.run({ version: packageVersion }),
    Effect.tapCause((cause) => (alreadyShown(cause) ? Effect.void : report(cause))),
    Effect.provide(NodeServices.layer),
    Effect.provide(osLayer),
    NodeRuntime.runMain({ disableErrorReporting: true })
  )
}
