import { Effect, FileSystem, Path, Context, Layer } from "effect"
import { DaemonConfig } from "./DaemonConfig.ts"
import { Changes } from "./Changes.ts"
import { AbsolutePath, BranchSlug, worktreeId, type WorktreeId } from "./Ids.ts"
import { defaultProfile, InfraError, type Run, type Worktree } from "./Stack.ts"

type Checkout = { readonly origin: Worktree; readonly shared: Worktree; readonly ref: string }

const git = (...args: ReadonlyArray<string>): Run => ({ command: "git", args })

const sharedBranch = (profile: string) => BranchSlug.make(profile === defaultProfile ? "shared" : `shared-${profile}`)

const make = Effect.gen(function* () {
  const { sharedDir } = yield* DaemonConfig
  const changes = yield* Changes
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const gitIn = (id: WorktreeId, at: { readonly root: string; readonly args: ReadonlyArray<string> }) =>
    changes.exec({ id, root: at.root }, git(...at.args)).pipe(
      Effect.map((output) => output.trim()),
      Effect.mapError((error) => new InfraError({ infra: "shared", message: error.message }))
    )

  const worktreeOf = (worktree: Worktree): Worktree => {
    const branch = sharedBranch(worktree.profile)
    const id = worktreeId(branch, worktree.project)

    return {
      ...worktree,
      id,
      branch,
      root: AbsolutePath.make(path.resolve(sharedDir, `${worktree.project}-${branch}`)),
      domain: `${id}.${worktree.domain.slice(worktree.id.length + 1)}`
    }
  }

  const commitOf = (worktree: Worktree, ref: string) => gitIn(worktree.id, { root: worktree.root, args: ["rev-parse", ref] })

  const checkout = (origin: Worktree, target: { readonly root: string; readonly commit: string }) =>
    gitIn(origin.id, { root: target.root, args: ["checkout", "--quiet", "--detach", "--force", target.commit] })

  const clone = Effect.fn("Supervisor.cloneShared")(function* ({ origin, shared, ref }: Checkout) {
    const partial = `${shared.root}.partial`

    yield* fs.makeDirectory(sharedDir, { recursive: true }).pipe(Effect.orDie)
    yield* fs.remove(partial, { recursive: true, force: true }).pipe(Effect.orDie)
    yield* fs.remove(shared.root, { recursive: true, force: true }).pipe(Effect.orDie)
    yield* gitIn(origin.id, { root: sharedDir, args: ["clone", "--quiet", "--shared", "--no-checkout", origin.root, partial] })
    yield* checkout(origin, { root: partial, commit: yield* commitOf(origin, ref) })
    yield* fs.rename(partial, shared.root).pipe(Effect.orDie)
  })

  const isComplete = Effect.fnUntraced(function* ({ origin, shared }: Checkout) {
    const present = yield* fs.exists(path.join(shared.root, ".git")).pipe(Effect.orElseSucceed(() => false))

    if (!present) return false

    return yield* gitIn(origin.id, { root: shared.root, args: ["diff", "--cached", "--quiet", "HEAD"] }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  })

  const ensure = Effect.fn("Supervisor.ensureCheckout")(function* (wanted: Checkout) {
    if (!(yield* isComplete(wanted))) yield* clone(wanted)

    return yield* gitIn(wanted.origin.id, { root: wanted.shared.root, args: ["rev-parse", "HEAD"] })
  })

  const moveTo = Effect.fnUntraced(function* (origin: Worktree, ref: string) {
    const commit = yield* commitOf(origin, ref)

    yield* checkout(origin, { root: worktreeOf(origin).root, commit })

    return commit
  })

  return { worktreeOf, ensure, moveTo }
})

export class SharedCheckout extends Context.Service<SharedCheckout>()("forkyard/SharedCheckout", { make }) {
  static readonly layer = Layer.effect(SharedCheckout, SharedCheckout.make)
}
