import { Cause, Clock, Context, Effect, Exit, FiberMap, Latch, Layer, Metric, Option, Predicate, Schema } from "effect"
import { type AbsolutePath, branchSlug, ProjectName, type WorktreeId, worktreeId } from "./Ids.ts"
import type { InputsHook } from "./Inputs.ts"
import { ProxyAddress } from "./ProxyAddress.ts"
import * as Metrics from "./Metrics.ts"
import { ForkyardError } from "./Protocol.ts"
import { type DesiredWorktree, Registry } from "./Registry.ts"
import type { Shared, Stack, Worktree } from "./Stack.ts"
import { Status } from "./Status.ts"
import { Supervisor } from "./Supervisor.ts"

export type UpRequest = {
  readonly root: AbsolutePath
  readonly branch: string
  readonly profile: string
  readonly stackFile: AbsolutePath
}

const StackExport = Schema.Struct({
  name: ProjectName,
  profiles: Schema.Array(Schema.String),
  inputs: Schema.optionalKey(Schema.declare((value): value is InputsHook => Predicate.isFunction(value))),
  shared: Schema.optionalKey(
    Schema.declare((value): value is Shared => Predicate.hasProperty(value, "ref") && Predicate.isString(value.ref))
  ),
  build: Schema.declare((value): value is Stack["build"] => Predicate.isFunction(value))
})

const missingPackage = (cause: unknown) => /Cannot find (?:package|module) ['"]([^'"./][^'"]*)['"]/.exec(String(cause))?.[1]

const loadFailure = (stackFile: AbsolutePath, cause: unknown) => {
  const missing = missingPackage(cause)

  if (!missing) return `cannot load ${stackFile}: ${String(cause)}`

  return `${stackFile} imports ${missing}, but this repo does not have it installed. Add it as a dev dependency, for example: pnpm add -D ${missing}`
}

const loadStack = Effect.fn("Worktrees.loadStack")(function* (stackFile: AbsolutePath) {
  yield* Effect.annotateCurrentSpan({ "forkyard.stack_file": stackFile })
  const version = yield* Clock.currentTimeMillis

  const exported = yield* Effect.tryPromise({
    try: () => import(`${stackFile}?t=${version}`).then((module: { readonly default?: unknown }) => module.default),
    catch: (cause) => new ForkyardError({ message: loadFailure(stackFile, cause) })
  })

  return yield* Schema.decodeUnknownEffect(StackExport)(exported).pipe(
    Effect.mapError(() => new ForkyardError({ message: `${stackFile} must \`export default make("name", ...)\` from forkyard` }))
  )
})

export class Worktrees extends Context.Service<
  Worktrees,
  {
    readonly up: (request: UpRequest) => Effect.Effect<WorktreeId, ForkyardError>
    readonly down: (id: WorktreeId) => Effect.Effect<void>
  }
>()("forkyard/Worktrees") {
  static readonly layer = (options: { readonly domain: string }) =>
    Layer.effect(
      Worktrees,
      Effect.gen(function* () {
        const proxy = yield* ProxyAddress
        const supervisor = yield* Supervisor
        const status = yield* Status
        const registry = yield* Registry
        const running = yield* FiberMap.make<WorktreeId>()
        const booted = yield* Latch.make(false)

        const recordRunning = FiberMap.size(running).pipe(Effect.flatMap((count) => Metric.update(Metrics.worktreesRunning, count)))

        const baseName = (request: UpRequest) =>
          Option.match(branchSlug(request.branch), {
            onNone: () => new ForkyardError({ message: `"${request.branch}" cannot be used as a name` }),
            onSome: Effect.succeed
          })

        const worktreeFor = Effect.fn("Worktrees.worktreeFor")(function* (stack: Stack, request: UpRequest) {
          const name = yield* registry.nameFor({ root: request.root, project: stack.name, base: yield* baseName(request) })
          const id = worktreeId(name, stack.name)
          yield* Effect.annotateCurrentSpan({ "forkyard.worktree": id })

          return {
            id,
            project: stack.name,
            branch: name,
            root: request.root,
            profile: request.profile,
            domain: `${id}.${options.domain}`,
            proxyPort: proxy.port
          }
        })

        const desired = (worktree: Worktree, request: UpRequest): DesiredWorktree => ({
          slug: worktree.id,
          root: request.root,
          branch: request.branch,
          profile: request.profile,
          stack_file: request.stackFile
        })

        const clearUnlessFailed = (id: WorktreeId) => (exit: Exit.Exit<unknown, unknown>) => {
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return Effect.void

          return status.clear(id)
        }

        const launch = (stack: Stack, worktree: Worktree) =>
          FiberMap.run(running, worktree.id, { onlyIfMissing: true })(
            supervisor.run(stack, worktree).pipe(
              Effect.scoped,
              Effect.tapCause((cause) => Effect.logError(`worktree ${worktree.id} stopped`, cause)),
              Effect.onExit(clearUnlessFailed(worktree.id)),
              Effect.ensuring(recordRunning)
            )
          )

        const refuseNameTakenElsewhere = Effect.fn("Worktrees.refuseNameTakenElsewhere")(function* (worktree: Worktree) {
          const running = (yield* status.snapshot)[worktree.id]

          if (!running || running.root === worktree.root) return

          return yield* new ForkyardError({
            message: `${worktree.id} is already running from ${running.root}. Give this checkout its own name with --branch.`
          })
        })

        const stopOtherNamesFor = Effect.fn("Worktrees.stopOtherNamesFor")(function* (worktree: Worktree) {
          const others = Object.values(yield* status.snapshot).filter((other) => other.root === worktree.root && other.id !== worktree.id)
          yield* Effect.forEach(others, (other) => FiberMap.remove(running, other.id), { discard: true })
        })

        const refuseUnknownProfile = (stack: Stack, profile: string) => {
          if (stack.profiles.includes(profile)) return Effect.void

          return new ForkyardError({ message: `${stack.name} has no profile "${profile}" (profiles: ${stack.profiles.join(", ")})` })
        }

        const up = Effect.fn("Worktrees.up")(function* (request: UpRequest) {
          yield* Effect.annotateCurrentSpan({ "forkyard.root": request.root, "forkyard.branch": request.branch })

          const stack = yield* loadStack(request.stackFile)
          const worktree = yield* worktreeFor(stack, request)
          yield* refuseNameTakenElsewhere(worktree)
          yield* refuseUnknownProfile(stack, request.profile)
          yield* stopOtherNamesFor(worktree)
          yield* registry.markUp(desired(worktree, request))
          const current = (yield* status.snapshot)[worktree.id]

          if (current?.profile === worktree.profile && (yield* FiberMap.has(running, worktree.id))) return worktree.id
          yield* FiberMap.remove(running, worktree.id)

          yield* status.register({
            id: worktree.id,
            project: worktree.project,
            branch: worktree.branch,
            root: worktree.root,
            profile: worktree.profile
          })
          yield* launch(stack, worktree)
          yield* recordRunning

          return worktree.id
        })

        const down = Effect.fn("Worktrees.down")(function* (id: WorktreeId) {
          yield* Effect.annotateCurrentSpan({ "forkyard.worktree": id })

          yield* registry.markDown(id)
          yield* FiberMap.remove(running, id)
          yield* status.clear(id)
          yield* recordRunning
        })

        const restoreAll = (rows: ReadonlyArray<DesiredWorktree>) =>
          Effect.forEach(
            [rows.filter((row) => row.branch === "main"), rows.filter((row) => row.branch !== "main")],
            (group) =>
              Effect.forEach(
                group,
                (row) =>
                  up({ root: row.root, branch: row.branch, profile: row.profile, stackFile: row.stack_file }).pipe(
                    Effect.catch((error) => Effect.logWarning(`could not restore ${row.slug}: ${error.message}`))
                  ),
                {
                  concurrency: "unbounded",
                  discard: true
                }
              ),
            { discard: true }
          )

        const restore = registry.desiredUp.pipe(Effect.flatMap(restoreAll))

        yield* restore
        yield* Latch.open(booted)

        return Worktrees.of({ up: (request) => Latch.whenOpen(booted, up(request)), down })
      })
    )
}
