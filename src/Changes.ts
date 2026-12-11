import { Cache, Context, Effect, Layer } from "effect"
import { ownerOfWorktree, type WorktreeId } from "./Ids.ts"
import { changedFiles, type Inputs, InputsError, type InputsHook, type InputsTarget, touched } from "./Inputs.ts"

const touchedAny = (files: ReadonlySet<string>, inputs: Inputs | undefined) => {
  if (!inputs) return false

  return touched(files, inputs)
}

import { Proc } from "./Proc.ts"
import type { Run, Worktree } from "./Stack.ts"

export type Session = {
  readonly touched: (targets: ReadonlyArray<InputsTarget>, base: string) => Effect.Effect<ReadonlySet<string>, InputsError>
}

export type ExecPlace = { readonly id: WorktreeId; readonly root: string }

export class Changes extends Context.Service<
  Changes,
  {
    readonly exec: (at: ExecPlace, run: Run) => Effect.Effect<string, InputsError>
    readonly session: (hook: InputsHook, worktree: Worktree) => Effect.Effect<Session>
  }
>()("forkyard/Changes") {
  static readonly layer = Layer.effect(
    Changes,
    Effect.gen(function* () {
      const proc = yield* Proc

      const scopedExec =
        ({ id, root }: ExecPlace) =>
        (run: Run) =>
          proc
            .exec({ owner: ownerOfWorktree(id), service: "changes", run, env: {}, cwd: root })
            .pipe(Effect.mapError((error) => new InputsError({ message: error.message })))

      const exec = (at: ExecPlace, run: Run) => scopedExec(at)(run).pipe(Effect.scoped)

      const session = Effect.fn("Changes.session")(function* (hook: InputsHook, worktree: Worktree) {
        const run = scopedExec(worktree)
        const cache = yield* Cache.make({ lookup: (command: Run) => run(command).pipe(Effect.scoped), capacity: 64 })
        const cachedExec = (command: Run) => Cache.get(cache, command)
        const inputsOf = (target: InputsTarget) => hook(target, { root: worktree.root, exec: cachedExec }).pipe(Effect.scoped)

        const touchedBy = Effect.fn("Changes.touched")(function* (targets: ReadonlyArray<InputsTarget>, base: string) {
          const files = yield* changedFiles(run, base).pipe(Effect.scoped)

          const hits = yield* Effect.forEach(targets, (target) =>
            inputsOf(target).pipe(Effect.map((inputs) => (touchedAny(files, inputs) ? [target.name] : [])))
          )

          return new Set(hits.flat())
        })

        return { touched: touchedBy }
      })

      return Changes.of({ exec, session })
    })
  )
}
