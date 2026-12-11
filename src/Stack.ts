import { Context, Data, type Duration, Effect, Predicate, Record, Ref, Schema, type Scope } from "effect"
import type { EnvSource } from "./EnvSource.ts"
import type { InputsHook } from "./Inputs.ts"
import { type AbsolutePath, BranchSlug, type InfraName, type Pid, type Port, ProjectName, ServiceName, type WorktreeId } from "./Ids.ts"

export type Worktree = {
  readonly id: WorktreeId
  readonly project: ProjectName
  readonly branch: BranchSlug
  readonly root: AbsolutePath
  readonly profile: string
  readonly domain: string
  readonly proxyPort: Port
}

export const sharedBranchFor = (profile: string) => BranchSlug.make(profile === defaultProfile ? "shared" : `shared-${profile}`)

export const sharedStackKey = (worktree: Worktree) => `${worktree.project}|${worktree.profile}`

export type Command = {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

export type ShellScript = { readonly shell: string }

export type Run = Command | ShellScript

export type Env = Record.ReadonlyRecord<string, string>

export const mergeEnvs = <A>(envs: ReadonlyArray<Record.ReadonlyRecord<string, A>>, base: Record.ReadonlyRecord<string, A> = {}) =>
  envs.reduce((merged, next) => Record.union(merged, next, (_, later) => later), base)

export class InfraError extends Schema.TaggedError<InfraError>()("InfraError", {
  infra: Schema.String,
  message: Schema.String
}) {}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String
}) {}

export type InfraProcess = {
  readonly pid: Pid
  readonly exited: Effect.Effect<number>
  readonly output: Effect.Effect<ReadonlyArray<string>>
}

export type InfraTools = {
  readonly spawn: (options: {
    readonly name: string
    readonly run: Run
    readonly env: Env
    readonly cwd?: string
  }) => Effect.Effect<InfraProcess, InfraError, Scope.Scope>
  readonly exec: (options: {
    readonly name: string
    readonly run: Run
    readonly env: Env
    readonly cwd: string
  }) => Effect.Effect<string, InfraError, Scope.Scope>
}

export type InfraStarted = {
  readonly port: Port | undefined
  readonly env: Env
  readonly routes: Record.ReadonlyRecord<string, Port>
}

export type InfraServer = InfraStarted & {
  readonly instance: string
  readonly urls: Record.ReadonlyRecord<string, string>
  readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export type TenantRequest = { readonly server: InfraServer; readonly worktree: Worktree; readonly tools: InfraTools }

export type StartRequest = {
  readonly instance: string
  readonly tools: InfraTools
  readonly origin: Worktree
  readonly usesEnv: Env
}

export type InfraAction = (request: TenantRequest) => Effect.Effect<string, InfraError, Scope.Scope>

export type InfraSpec = {
  readonly name: InfraName
  readonly scope: "worktree" | "shared"
  readonly sharedBy?: "machine" | "project"
  readonly variant?: string
  readonly uses?: ReadonlyArray<InfraSpec>
  readonly actions?: Record.ReadonlyRecord<string, InfraAction>
  readonly start: (request: StartRequest) => Effect.Effect<InfraStarted, InfraError, Scope.Scope>
  readonly tenant: (request: TenantRequest) => Effect.Effect<Env, InfraError, Scope.Scope>
  readonly reap?: {
    readonly after: Duration.Input
    readonly forget: (request: TenantRequest) => Effect.Effect<boolean, InfraError>
  }
}

export type Exposure = Data.TaggedEnum<{ Routed: { readonly health: string }; Internal: {} }>

export const Exposure = Data.taggedEnum<Exposure>()

export type Readiness = Data.TaggedEnum<{ Started: {}; Healthy: {}; LogLine: { readonly pattern: RegExp } }>

export const Readiness = Data.taggedEnum<Readiness>()

export type OnExit = "restart" | "restart-on-failure" | "stop"

export type Watch = { readonly globs: ReadonlyArray<string>; readonly debounce: Duration.Input }

export type Lifecycle = Data.TaggedEnum<{
  LongRunning: { readonly ready: Readiness; readonly onExit: OnExit; readonly watch: Watch | undefined }
  RunOnce: { readonly watch: Watch | undefined }
}>

export const Lifecycle = Data.taggedEnum<Lifecycle>()

type ServiceFields = {
  readonly name: ServiceName
  readonly run: Run
  readonly cwd: string
  readonly env: Env
  readonly envFrom: ReadonlyArray<EnvSource>
  readonly uses: ReadonlyArray<InfraName>
  readonly consumes: ReadonlyArray<InfraName>
  readonly prepares: ReadonlyArray<InfraName>
  readonly after: ReadonlyArray<ServiceName>
  readonly calls: ReadonlyArray<ServiceName>
  readonly ports: ReadonlyArray<string>
  readonly stopTimeout?: Duration.Input
  readonly exposure: Exposure
  readonly lifecycle: Lifecycle
}

export type Node = Data.TaggedEnum<{ Service: ServiceFields; Infra: { readonly spec: InfraSpec } }>

export const Node = Data.taggedEnum<Node>()

export type ServiceNode = Data.TaggedEnum.Value<Node, "Service">

export type InfraNode = Data.TaggedEnum.Value<Node, "Infra">

export const hostOf = (worktree: Worktree, name: string) => `${name}.${worktree.domain}`

export const proxiedUrl = (host: string, proxyPort: Port) => `http://${host}${proxyPort === 80 ? "" : `:${proxyPort}`}`

export const urlOf = (worktree: Worktree, name: string) => proxiedUrl(hostOf(worktree, name), worktree.proxyPort)

export class CurrentWorktree extends Context.Service<CurrentWorktree, Worktree>()("forkyard/Stack/CurrentWorktree") {}

export class StackBuilder extends Context.Service<
  StackBuilder,
  {
    readonly add: (node: Node) => Effect.Effect<void>
  }
>()("forkyard/Stack/StackBuilder") {}

export type InfraRef = { readonly infra: InfraName }

export type ServiceRef = { readonly service: ServiceName; readonly url: string }

type CommonProps = {
  readonly run: string | Run
  readonly cwd?: string
  readonly env?: Env
  readonly envFrom?: ReadonlyArray<EnvSource>
  readonly uses?: ReadonlyArray<InfraRef>
  readonly consumes?: ReadonlyArray<InfraRef>
  readonly prepares?: ReadonlyArray<InfraRef>
  readonly after?: ReadonlyArray<ServiceRef>
  readonly calls?: ReadonlyArray<ServiceRef>
  readonly ports?: ReadonlyArray<string>
  readonly stopTimeout?: Duration.Input
}

type HttpProps = CommonProps & { readonly health?: string; readonly onExit?: OnExit; readonly watch?: Watch }

type WorkerProps = CommonProps & { readonly ready?: "started" | Readiness; readonly onExit?: OnExit; readonly watch?: Watch }

type TaskProps = CommonProps & { readonly watch?: Watch }

type ProcessProps = CommonProps & {
  readonly route?: boolean
  readonly health?: string
  readonly ready?: "started" | "healthy" | "exited" | Readiness
  readonly onExit?: OnExit
  readonly watch?: Watch
}

export const shell = (script: string): Run => ({ shell: script })

export const toRun = (run: string | Run): Run => (Predicate.isString(run) ? shell(run) : run)

export type Launch = Data.TaggedEnum<{ Command: Command; Shell: ShellScript }>

export const Launch = Data.taggedEnum<Launch>()

const isShellScript = Schema.is(Schema.Struct({ shell: Schema.String }))

export const launchOf = (run: Run): Launch =>
  isShellScript(run) ? Launch.Shell({ shell: run.shell }) : Launch.Command({ command: run.command, args: run.args })

export const logLine = (pattern: RegExp): Readiness => Readiness.LogLine({ pattern })

export const watch = (...globs: ReadonlyArray<string>): Watch => ({ globs, debounce: "300 millis" })

const serviceName = (name: string) =>
  ServiceName.makeEffect(name).pipe(
    Effect.mapError(() => new ConfigError({ message: `"${name}" is not a valid service name: use lowercase letters, digits and dashes` }))
  )

const toReadiness = (ready: "started" | "healthy" | Readiness): Readiness => {
  if (ready === "started") return Readiness.Started()

  if (ready === "healthy") return Readiness.Healthy()

  return ready
}

const needsRoute = Readiness.$match({ Started: () => false, Healthy: () => true, LogLine: () => false })

const invalid = (name: string, problem: string) => new ConfigError({ message: `${name}: ${problem}` })

const runOnceShape = (
  name: string,
  props: ProcessProps
): Effect.Effect<{ readonly exposure: Exposure; readonly lifecycle: Lifecycle }, ConfigError> => {
  if (props.route) return Effect.fail(invalid(name, "a process that runs once cannot have a route"))

  if (props.onExit) return Effect.fail(invalid(name, "a process that runs once has no onExit policy, it is not restarted"))

  return Effect.succeed({ exposure: Exposure.Internal(), lifecycle: Lifecycle.RunOnce({ watch: props.watch }) })
}

const longRunningShape = (
  name: string,
  props: ProcessProps
): Effect.Effect<{ readonly exposure: Exposure; readonly lifecycle: Lifecycle }, ConfigError> => {
  const requested = props.ready === "exited" ? undefined : props.ready
  const ready = toReadiness(requested ?? (props.route ? "healthy" : "started"))

  if (!props.route && needsRoute(ready)) return Effect.fail(invalid(name, "a health check needs a route"))

  return Effect.succeed({
    exposure: props.route ? Exposure.Routed({ health: props.health ?? "/health" }) : Exposure.Internal(),
    lifecycle: Lifecycle.LongRunning({ ready, onExit: props.onExit ?? "restart", watch: props.watch })
  })
}

const shapeOf = (name: string, props: ProcessProps) =>
  props.ready === "exited" ? runOnceShape(name, props) : longRunningShape(name, props)

const declare = Effect.fn("Service.process")(function* (rawName: string, props: ProcessProps) {
  const builder = yield* StackBuilder
  const worktree = yield* CurrentWorktree
  const name = yield* serviceName(rawName)
  const shape = yield* shapeOf(name, props)

  yield* builder.add(
    Node.Service({
      name,
      run: toRun(props.run),
      cwd: props.cwd ?? ".",
      env: props.env ?? {},
      envFrom: props.envFrom ?? [],
      uses: [...new Set([...(props.uses ?? []), ...(props.consumes ?? [])].map((ref) => ref.infra))],
      consumes: (props.consumes ?? []).map((ref) => ref.infra),
      prepares: (props.prepares ?? []).map((ref) => ref.infra),
      after: (props.after ?? []).map((ref) => ref.service),
      calls: (props.calls ?? []).map((ref) => ref.service),
      ports: props.ports ?? [],
      ...(props.stopTimeout ? { stopTimeout: props.stopTimeout } : {}),
      ...shape
    })
  )

  return { service: name, url: urlOf(worktree, name) }
})

export const Service = {
  process: declare,
  http: (name: string, props: HttpProps) => declare(name, { ...props, route: true, ready: "healthy" }),
  worker: (name: string, props: WorkerProps) => declare(name, { ...props, ready: props.ready ?? "started" }),
  task: (name: string, props: TaskProps) => declare(name, { ...props, ready: "exited" })
}

export const serviceRef = Effect.fn("serviceRef")(function* (rawName: string) {
  const worktree = yield* CurrentWorktree
  const name = yield* serviceName(rawName)

  return { service: name, url: urlOf(worktree, name) }
})

export const url = (rawName: string) => serviceRef(rawName).pipe(Effect.map((ref) => ref.url))

export const Infra = Effect.fn("Infra")(function* (spec: InfraSpec) {
  const builder = yield* StackBuilder

  yield* builder.add(Node.Infra({ spec }))

  return { infra: spec.name }
})

type NodeOptions = {
  readonly args?: ReadonlyArray<string>
}

type BunOptions = {
  readonly watch?: boolean
  readonly args?: ReadonlyArray<string>
}

type TsNodeOptions = {
  readonly transpileOnly?: boolean
  readonly require?: ReadonlyArray<string>
  readonly args?: ReadonlyArray<string>
}

const flag = (enabled: boolean | undefined, name: string) => (enabled ? [name] : [])

export const node = (file: string, options: NodeOptions = {}): Command => ({
  command: "node",
  args: [file, ...(options.args ?? [])]
})

export const bun = (file: string, options: BunOptions = {}): Command => ({
  command: "bun",
  args: [...flag(options.watch, "--watch"), file, ...(options.args ?? [])]
})

export const tsNode = (file: string, options: TsNodeOptions = {}): Command => ({
  command: "ts-node",
  args: [
    ...flag(options.transpileOnly ?? true, "--transpile-only"),
    ...(options.require ?? []).flatMap((module) => ["-r", module]),
    file,
    ...(options.args ?? [])
  ]
})

export const cmd = (command: string, ...args: ReadonlyArray<string>): Command => ({ command, args })

export type Shared = { readonly ref: string; readonly sleepAfter?: Duration.Input }

export type Stack = {
  readonly name: ProjectName
  readonly profiles: ReadonlyArray<string>
  readonly inputs?: InputsHook
  readonly shared?: Shared
  readonly build: (worktree: Worktree) => Effect.Effect<ReadonlyArray<Node>, ConfigError>
}

export const defaultProfile = "default"

export const profile = CurrentWorktree.useSync((worktree) => worktree.profile)

export const make = (
  name: string,
  program: Effect.Effect<unknown, ConfigError, StackBuilder | CurrentWorktree>,
  options: { readonly profiles?: ReadonlyArray<string>; readonly inputs?: InputsHook; readonly shared?: Shared } = {}
): Stack => ({
  name: ProjectName.make(name),
  profiles: [defaultProfile, ...(options.profiles ?? []).filter((name) => name !== defaultProfile)],
  ...(options.inputs ? { inputs: options.inputs } : {}),
  ...(options.shared ? { shared: options.shared } : {}),
  build: Effect.fn("Stack.build")(function* (worktree: Worktree) {
    const nodes = yield* Ref.make<ReadonlyArray<Node>>([])
    const builder = StackBuilder.of({ add: (node) => Ref.update(nodes, (all) => [...all, node]) })

    yield* program.pipe(Effect.provideService(StackBuilder, builder), Effect.provideService(CurrentWorktree, worktree))

    return yield* Ref.get(nodes)
  })
})
