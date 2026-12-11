import { NodeRuntime } from "@effect/platform-node"
import { lookup } from "node:dns/promises"
import { access, constants } from "node:fs/promises"
import { connect } from "node:net"
import { ForkyardError } from "./Protocol.ts"
import { parseHeaders, type TelemetryTarget } from "./Telemetry.ts"
import { Os } from "./platform/Os.ts"
import { Upgrade } from "./Upgrade.ts"
import { dashboardDir, defaultHome, httpPortFile, packageVersion } from "./Package.ts"
import { allocatePort } from "./Ports.ts"
import { Config, Effect, FileSystem, Layer, Option, Path } from "effect"
import { availableParallelism } from "node:os"
import * as Daemon from "./Daemon.ts"
import { Port } from "./Ids.ts"
import * as Platform from "./Platform.ts"

export { defaultHome }

const settings = Config.all({
  proxyPort: Config.Port("FORKYARD_PROXY_PORT").pipe(Config.option),
  httpPort: Config.Port("FORKYARD_HTTP_PORT").pipe(Config.option),
  startupConcurrency: Config.Int("FORKYARD_STARTUP_CONCURRENCY").pipe(Config.withDefault(availableParallelism())),
  supervised: Config.Boolean("FORKYARD_SUPERVISED").pipe(Config.withDefault(false)),
  upstreamHost: Config.String("FORKYARD_UPSTREAM_HOST").pipe(Config.option),
  proxyMode: Config.Literals(["docker", "binary"], "FORKYARD_PROXY").pipe(Config.withDefault("docker" as const)),
  otlpUrl: Config.String("FORKYARD_OTLP_URL").pipe(Config.option),
  otlpHeaders: Config.String("FORKYARD_OTLP_HEADERS").pipe(Config.withDefault("")),
  hostsFile: Config.String("FORKYARD_HOSTS_FILE").pipe(Config.option),
  dashboardDir: Config.String("FORKYARD_DASHBOARD_DIR").pipe(Config.withDefault(dashboardDir))
})

type Settings = typeof settings extends Config.Config<infer A> ? A : never

const survivePipeClose = Effect.sync(() => {
  process.stdout.on("error", () => undefined)
  process.stderr.on("error", () => undefined)
})

const daemonAnswersOn = (socket: string) =>
  Effect.callback<boolean>((resume) => {
    const connection = connect(socket)
    connection.once("connect", () => {
      connection.destroy()
      resume(Effect.succeed(true))
    })
    connection.once("error", () => resume(Effect.succeed(false)))
  })

const prepareHome = Effect.fn("prepareHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const os = yield* Os
  const socket = os.ipcPath(home)

  if (yield* daemonAnswersOn(socket)) return yield* new ForkyardError({ message: `a forkyard daemon is already running on ${socket}` })
  yield* fs.makeDirectory(path.join(home, "traefik"), { recursive: true })
  yield* fs.remove(socket, { force: true })
})

const localhostResolves = Effect.tryPromise(() => lookup("forkyard-probe.localhost")).pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false)
)

const writable = (file: string) =>
  Effect.tryPromise(() => access(file, constants.W_OK)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )

const chooseHostsFile = Effect.fn("chooseHostsFile")(function* (configured: Option.Option<string>) {
  const os = yield* Os

  if (Option.isSome(configured)) return configured.value

  if (yield* localhostResolves) return undefined

  if (yield* writable(os.hostsFile)) return os.hostsFile
  yield* Effect.logWarning(
    `names under .localhost do not resolve here and ${os.hostsFile} is not writable: services that call each other by their forkyard URLs will fail`
  )

  return undefined
})

const defaultUpstream = (mode: "docker" | "binary", os: Os["Service"]) => (mode === "binary" ? "127.0.0.1" : os.dockerUpstream)

const telemetryTarget = (config: Settings): TelemetryTarget | undefined =>
  Option.match(config.otlpUrl, {
    onNone: () => undefined,
    onSome: (url) => ({ url, headers: parseHeaders(config.otlpHeaders) })
  })

type DaemonSetup = {
  readonly home: string
  readonly path: Path.Path
  readonly os: Os["Service"]
  readonly config: Settings
  readonly hostsFile: string | undefined
  readonly httpPort: Port
}

const optionsFor = ({ home, path, os, config, hostsFile, httpPort }: DaemonSetup): Daemon.DaemonOptions => ({
  hostsFile,
  socket: os.ipcPath(home),
  stateFile: path.join(home, "forkyard.sqlite"),
  sharedDir: path.join(home, "shared"),
  traefikDir: path.join(home, "traefik"),
  upstreamHost: Option.getOrElse(config.upstreamHost, () => defaultUpstream(config.proxyMode, os)),
  proxyMode: config.proxyMode,
  telemetry: telemetryTarget(config),
  proxyPort: Option.map(config.proxyPort, (port) => Port.make(port)),
  httpPort,
  httpPortFile: httpPortFile(home),
  dashboardDir: config.dashboardDir,
  domain: "localhost",
  version: packageVersion,
  startupConcurrency: config.startupConcurrency
})

export const runDaemon = Effect.fn("runDaemon")(function* (home: string) {
  const path = yield* Path.Path
  const config = yield* settings

  yield* survivePipeClose
  yield* prepareHome(home)

  const upgrade = Upgrade.layer({ supervised: config.supervised })
  const httpPort = yield* Option.match(config.httpPort, { onNone: () => allocatePort, onSome: (port) => Effect.succeed(Port.make(port)) })

  const daemon = Daemon.layer(
    optionsFor({ home, path, os: yield* Os, config, hostsFile: yield* chooseHostsFile(config.hostsFile), httpPort })
  ).pipe(Layer.provideMerge(upgrade))

  yield* Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(daemon)

      yield* Upgrade.use((upgrade) => upgrade.restartRequested).pipe(Effect.provide(services))
    })
  )

  if (!config.supervised) yield* Os.use((os) => os.restartInPlace)
}, Effect.provide(Platform.layer))

if (import.meta.main) runDaemon(process.argv[2] ?? defaultHome).pipe(NodeRuntime.runMain)
