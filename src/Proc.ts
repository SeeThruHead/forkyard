import { NodeChildProcessSpawner } from "@effect/platform-node"
import { Os } from "./platform/Os.ts"
import {
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Layer,
  Logger,
  Metric,
  Ref,
  Schema,
  type Scope,
  Stream,
  type Tracer
} from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { OtlpExporter, OtlpLogger, OtlpSerialization } from "effect/observability"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { daemonLabel, isDockerRun, labelledContainer, runLabel } from "./ContainerLabels.ts"
import { Pid, type ProcessOwner } from "./Ids.ts"
import * as Metrics from "./Metrics.ts"
import { type RunInfo, type RunLine, RunRef } from "./Model.ts"
import { Registry } from "./Registry.ts"
import { Runs } from "./Runs.ts"
import { type Env, Launch, launchOf, type Run } from "./Stack.ts"
import { Status } from "./Status.ts"

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  service: Schema.String,
  message: Schema.String
}) {}

const effectOf = <A>() => Schema.declare((input): input is Effect.Effect<A> => Effect.isEffect(input))

const Spawned = Schema.Struct({
  pid: Pid,
  run: RunRef,
  exited: effectOf<number>(),
  output: effectOf<ReadonlyArray<string>>(),
  logged: effectOf<void>()
}).pipe(Schema.brand("OwnedByScope"))

export type Spawned = typeof Spawned.Type

export const defaultStopTimeout: Duration.Input = "10 seconds"

export type SpawnOptions = {
  readonly owner: ProcessOwner
  readonly service: string
  readonly run: Run
  readonly env: Env
  readonly cwd: string
  readonly readyLine?: RegExp
  readonly stopTimeout?: Duration.Input
  readonly telemetry?: {
    readonly namespace: string
    readonly attributes: Readonly<Record<string, string>>
  }
}

type OutputLine = { readonly line: string; readonly iostream: "stdout" | "stderr" }

type Handle = ChildProcessSpawner.ChildProcessHandle

const commandLine = (run: Run) =>
  Launch.$match(launchOf(run), {
    Shell: ({ shell }) => shell,
    Command: ({ command, args }) => [command.split("/").at(-1) ?? command, ...args].join(" ")
  })

const lastLines = (text: string) => text.trim().split("\n").slice(-6).join("\n")

const lines = (stream: Stream.Stream<Uint8Array, unknown>, iostream: OutputLine["iostream"]) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line): OutputLine => ({ line, iostream }))
  )

const processAttributes = (options: SpawnOptions) => ({
  "forkyard.owner": options.owner,
  "forkyard.service": options.service,
  "process.command_line": commandLine(options.run),
  "process.working_directory": options.cwd
})

const runRef = (info: RunInfo): RunRef => ({ runId: info.id, run: info.n, pid: info.pid })

const exitCodeOf = (handle: Handle) =>
  handle.exitCode.pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => -1)
  )

const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.orElseSucceed(() => "")
  )

export class Proc extends Context.Service<
  Proc,
  {
    readonly spawn: (options: SpawnOptions) => Effect.Effect<Spawned, SpawnError, Scope.Scope>
    readonly exec: (options: SpawnOptions) => Effect.Effect<string, SpawnError, Scope.Scope>
  }
>()("forkyard/Proc") {
  static readonly layer = (options: { readonly otlpUrl: string | undefined }) =>
    Layer.effect(
      Proc,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const os = yield* Os
        const registry = yield* Registry
        const runs = yield* Runs
        const status = yield* Status
        const exportContext = yield* Effect.context<OtlpExporter.Flusher | OtlpSerialization.OtlpSerialization | HttpClient.HttpClient>()

        const launches = yield* Ref.make(0)

        const containersLabelled = (label: string, value: string) =>
          spawner
            .string(ChildProcess.make("docker", ["ps", "-aq", "--filter", `label=${label}=${value}`]))
            .pipe(Effect.map((output) => output.split("\n").filter((id) => id.trim().length > 0)))

        const removeContainers = (ids: ReadonlyArray<string>) =>
          ids.length === 0 ? Effect.void : spawner.string(ChildProcess.make("docker", ["rm", "-f", ...ids])).pipe(Effect.asVoid)

        const removeRunContainer = (tag: string) =>
          containersLabelled(runLabel, tag).pipe(
            Effect.flatMap(removeContainers),
            Effect.catchCause((cause) => Effect.logDebug(`could not remove the container of run ${tag}`, cause))
          )

        const reapContainers = Effect.forEach(registry.previousDaemons, (daemonId) => containersLabelled(daemonLabel, daemonId)).pipe(
          Effect.map((found) => found.flat()),
          Effect.tap(removeContainers),
          Effect.tap((ids) =>
            ids.length === 0 ? Effect.void : Effect.logInfo(`removed ${ids.length} containers left by a previous daemon`)
          ),
          Effect.catchCause((cause) => Effect.logDebug("could not look for containers left by a previous daemon", cause))
        )

        yield* reapContainers

        const launch = Effect.fnUntraced(function* (spawn: SpawnOptions) {
          const tag = `${registry.daemonId}-${yield* Ref.updateAndGet(launches, (n) => n + 1)}`
          const handle = yield* start(spawn, labelledContainer(spawn.run, { daemon: registry.daemonId, run: tag }))

          if (isDockerRun(spawn.run)) yield* Effect.addFinalizer(() => removeRunContainer(tag))

          return handle
        })

        const start = (spawn: SpawnOptions, run: Run) => {
          const command = os.commandFor(run)

          return spawner
            .spawn(
              ChildProcess.make(command.command, [...command.args], {
                cwd: spawn.cwd,
                env: spawn.env,
                extendEnv: true,
                detached: os.spawnGroup.detached,
                ...(os.spawnGroup.killSignal ? { killSignal: os.spawnGroup.killSignal } : {}),
                forceKillAfter: spawn.stopTimeout ?? defaultStopTimeout
              })
            )
            .pipe(Effect.mapError((error) => new SpawnError({ service: spawn.service, message: error.message })))
        }

        const recordRun = Effect.fnUntraced(function* (spawn: SpawnOptions, pid: Pid) {
          yield* registry.track({ pid, owner: spawn.owner, service: spawn.service })

          return yield* runs.begin({ owner: spawn.owner, service: spawn.service, pid, command: commandLine(spawn.run) })
        })

        const lifetimeSpan = (spawn: SpawnOptions, run: RunInfo) =>
          Effect.makeSpanScoped(`${spawn.service} run #${run.n}`, {
            attributes: { ...processAttributes(spawn), "process.pid": run.pid, "forkyard.run": run.n, "forkyard.run_id": run.id },
            kind: "internal"
          })

        const processLogger = ({ spawn, run }: Launched, otlpUrl: string) =>
          OtlpLogger.make({
            url: `${otlpUrl}/v1/logs`,
            resource: {
              serviceName: spawn.service,
              attributes: {
                "service.namespace": spawn.telemetry?.namespace ?? spawn.owner,
                "service.instance.id": `${spawn.owner}/${spawn.service}#${run.n}`,
                "process.pid": run.pid,
                "process.command_line": commandLine(spawn.run),
                "forkyard.run": run.n,
                ...spawn.telemetry?.attributes
              }
            },
            excludeLogSpans: true
          }).pipe(Effect.provide(exportContext))

        const exportLine = (logger: Logger.Logger<unknown, void> | undefined) => (entry: OutputLine) =>
          logger
            ? Effect.logInfo(entry.line).pipe(
                Effect.annotateLogs({ "log.iostream": entry.iostream }),
                Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
              )
            : Effect.void

        const numbered =
          (run: RunInfo) =>
          ([entry, seq]: readonly [OutputLine, number]) =>
            Clock.currentTimeMillis.pipe(Effect.map((at) => ({ entry, record: { runId: run.id, seq, at, line: entry.line } })))

        const persist = (batch: ReadonlyArray<RunLine>) =>
          runs.append(batch).pipe(Effect.andThen(Metric.update(Metrics.logLines, batch.length)))

        type Numbered = { readonly entry: OutputLine; readonly record: RunLine }

        type Launched = { readonly spawn: SpawnOptions; readonly handle: Handle; readonly run: RunInfo; readonly span: Tracer.Span }

        const outputPipeline = (
          { handle, run }: Launched,
          {
            onLine,
            announce
          }: { readonly onLine: (line: Numbered) => Effect.Effect<void>; readonly announce: (line: Numbered) => Effect.Effect<void> }
        ) =>
          Stream.merge(lines(handle.stdout, "stdout"), lines(handle.stderr, "stderr")).pipe(
            Stream.zipWithIndex,
            Stream.mapEffect(numbered(run)),
            Stream.tap(onLine),
            Stream.groupedWithin(200, "100 millis"),
            Stream.runForEach((batch) =>
              persist(batch.map((line) => line.record)).pipe(Effect.andThen(Effect.forEach(batch, announce, { discard: true })))
            ),
            Effect.ignore
          )

        const signalReadyLine = (spawn: SpawnOptions, logged: Deferred.Deferred<void>) => (entry: OutputLine) =>
          spawn.readyLine?.test(entry.line) ? Deferred.succeed(logged, undefined) : Effect.void

        const forwardOutput = Effect.fnUntraced(function* (launched: Launched, logged: Deferred.Deferred<void>) {
          const { spawn, span } = launched
          const otlpUrl = spawn.telemetry ? options.otlpUrl : undefined
          const logger = otlpUrl ? yield* processLogger(launched, otlpUrl) : undefined
          const exported = exportLine(logger)
          const readyCheck = signalReadyLine(spawn, logged)
          const onLine = ({ entry }: Numbered) => Effect.all([exported(entry), readyCheck(entry)], { discard: true })
          const announce = ({ record }: Numbered) => status.log({ ...record, owner: spawn.owner, service: spawn.service })

          yield* outputPipeline(launched, { onLine, announce }).pipe(
            Effect.withParentSpan(span),
            Effect.withTracerEnabled(false),
            Effect.forkScoped
          )
        })

        const recordExit =
          ({ spawn, run, span }: Launched) =>
          (code: number) =>
            Effect.all(
              [
                runs.exited(run.id, code),
                Effect.sync(() => span.attribute("process.exit_code", code)),
                Metric.update(
                  Metric.withAttributes(Metrics.processExits, { "forkyard.service": spawn.service, "process.exit_code": String(code) }),
                  1
                )
              ],
              { discard: true }
            )

        const exitOf = (launched: Launched) => exitCodeOf(launched.handle).pipe(Effect.tap(recordExit(launched)))

        const recentOutput = (run: RunInfo) => runs.lines(run.id).pipe(Effect.map((all) => all.slice(-12).map((line) => line.line)))

        const countStart = (spawn: SpawnOptions) =>
          Metric.update(
            Metric.withAttributes(Metrics.processStarts, { "forkyard.service": spawn.service, "forkyard.owner": spawn.owner }),
            1
          )

        const spawn = Effect.fn("Proc.spawn")(function* (spawn: SpawnOptions) {
          yield* Effect.annotateCurrentSpan(processAttributes(spawn))

          const handle = yield* launch(spawn)
          const pid = Pid.make(Number(handle.pid))
          const run = yield* recordRun(spawn, pid)
          const span = yield* lifetimeSpan(spawn, run)
          const logged = yield* Deferred.make<void>()

          const launched: Launched = { spawn, handle, run, span }

          yield* forwardOutput(launched, logged)
          yield* countStart(spawn)

          return Spawned.make({
            pid,
            run: runRef(run),
            exited: exitOf(launched),
            output: recentOutput(run),
            logged: Deferred.await(logged)
          })
        })

        const failedExec = (spawn: SpawnOptions, { code, output }: { readonly code: number; readonly output: string }) =>
          new SpawnError({ service: spawn.service, message: `${commandLine(spawn.run)} exited ${code}: ${lastLines(output)}` })

        const exec = Effect.fn("Proc.exec")(function* (spawn: SpawnOptions) {
          yield* Effect.annotateCurrentSpan(processAttributes(spawn))

          const handle = yield* launch(spawn)
          yield* registry.track({ pid: Pid.make(Number(handle.pid)), owner: spawn.owner, service: spawn.service })

          const [stdout, stderr, code] = yield* Effect.all([collect(handle.stdout), collect(handle.stderr), exitCodeOf(handle)], {
            concurrency: "unbounded"
          })

          yield* Effect.annotateCurrentSpan({ "process.exit_code": code })

          if (code !== 0) return yield* failedExec(spawn, { code, output: stderr || stdout })

          return stdout
        })

        return Proc.of({ spawn, exec })
      })
    ).pipe(
      Layer.provide(NodeChildProcessSpawner.layer),
      Layer.provide(OtlpExporter.layerFlusher),
      Layer.provide(OtlpSerialization.layerJson),
      Layer.provide(FetchHttpClient.layer)
    )
}
