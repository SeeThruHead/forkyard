import { Array, Context, Effect, Layer, Option, Ref, Stream, SubscriptionRef } from "effect"
import { Pid, RunId, RunNumber } from "../../src/Ids.ts"
import { Proc, type SpawnOptions, Spawned } from "../../src/Proc.ts"
import type { Run } from "../../src/Stack.ts"

export type FakeProcess = { readonly pid: number; readonly service: string; readonly cwd: string; readonly running: boolean }

export type Answers = (run: Run) => string

export class Processes extends Context.Service<
  Processes,
  {
    readonly table: Effect.Effect<ReadonlyArray<FakeProcess>>
    readonly until: (seen: (table: ReadonlyArray<FakeProcess>) => boolean) => Effect.Effect<ReadonlyArray<FakeProcess>>
  }
>()("test/Processes") {}

const stopped = (pid: number) => Array.map((process: FakeProcess) => (process.pid === pid ? { ...process, running: false } : process))

const spawnedAs = (pid: number) => {
  const id = Pid.make(pid)

  return Spawned.make({
    pid: id,
    run: { runId: RunId.make(pid), run: RunNumber.make(1), pid: id },
    exited: Effect.never,
    output: Effect.succeed([]),
    logged: Effect.void
  })
}

const fakeProcesses = Effect.gen(function* () {
  const table = yield* SubscriptionRef.make<ReadonlyArray<FakeProcess>>([])
  const nextPid = yield* Ref.make(1000)

  const spawn = Effect.fnUntraced(function* ({ service, cwd }: SpawnOptions) {
    const pid = yield* Ref.getAndUpdate(nextPid, (current) => current + 1)

    yield* Effect.acquireRelease(SubscriptionRef.update(table, Array.append({ pid, service, cwd, running: true })), () =>
      SubscriptionRef.update(table, stopped(pid))
    )

    return spawnedAs(pid)
  })

  const until = (seen: (rows: ReadonlyArray<FakeProcess>) => boolean) =>
    SubscriptionRef.changes(table).pipe(
      Stream.filter(seen),
      Stream.runHead,
      Effect.map(Option.getOrElse((): ReadonlyArray<FakeProcess> => []))
    )

  return { spawn, processes: Processes.of({ table: SubscriptionRef.get(table), until }) }
})

export const layer = (answers: Answers) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { spawn, processes } = yield* fakeProcesses
      const proc = Proc.of({ spawn, exec: (options) => Effect.succeed(answers(options.run)) })

      return Context.make(Proc, proc).pipe(Context.add(Processes, processes))
    })
  )
