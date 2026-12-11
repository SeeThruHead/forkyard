import { Clock, Data, Effect, FiberMap, Ref, Stream } from "effect"
import { ForkyardClient } from "../src/Client.ts"
import { ownerOfInfra, type RunId, type WorktreeId } from "../src/Ids.ts"
import { keyOfInfra } from "../src/WorktreeEntry.ts"
import { InfraView, runOf, type ServiceView, type Snapshot, type UsageMap, type WorktreeView } from "../src/Model.ts"

export type Line = { readonly key: string; readonly at: number; readonly text: string }

export type Logs = { readonly byKey: Readonly<Record<string, ReadonlyArray<Line>>> }

export type LogAction = Data.TaggedEnum<{ Lines: { readonly key: string; readonly lines: ReadonlyArray<Line> }; Reset: {} }>

export const LogAction = Data.taggedEnum<LogAction>()

const keepPerService = 2000

export const emptyLogs: Logs = { byKey: {} }

export const logsReducer = (logs: Logs, action: LogAction): Logs =>
  LogAction.$match(action, {
    Lines: ({ key, lines }) => ({ byKey: { ...logs.byKey, [key]: [...(logs.byKey[key] ?? []), ...lines].slice(-keepPerService) } }),
    Reset: () => emptyLogs
  })

export const separator = (text: string) => text.startsWith("── ")

type LineSink = (key: string, lines: ReadonlyArray<Line>) => void

const followRun = (sink: LineSink, { key, runId, label }: { readonly key: string; readonly runId: RunId; readonly label: string }) =>
  ForkyardClient.use((forkyard) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) => Effect.sync(() => sink(key, [{ key, at, text: `── ${label} ──` }]))),
      Effect.andThen(
        forkyard.RunLog({ runId }).pipe(
          Stream.groupedWithin(500, "60 millis"),
          Stream.runForEach((chunk) =>
            Effect.sync(() =>
              sink(
                key,
                chunk.map((line) => ({ key, at: line.at, text: line.line }))
              )
            )
          )
        )
      )
    )
  )

const latestInfraRun = (name: string, instance: string) =>
  ForkyardClient.use((forkyard) => forkyard.Runs({ owner: ownerOfInfra(instance), service: name })).pipe(Effect.map((runs) => runs[0]))

export const reconnecting = <E, R>(feed: Effect.Effect<void, E, R>, events: { readonly start: () => void; readonly lost: () => void }) =>
  Effect.sync(events.start).pipe(
    Effect.andThen(feed),
    Effect.ignore,
    Effect.andThen(Effect.sync(events.lost)),
    Effect.andThen(Effect.sleep("1 second")),
    Effect.forever
  )

export const statusFeed = (onSnapshot: (snapshot: Snapshot) => void) =>
  ForkyardClient.use((forkyard) => forkyard.Status().pipe(Stream.runForEach((snapshot) => Effect.sync(() => onSnapshot(snapshot)))))

export const usageFeed = (onUsage: (usage: UsageMap) => void) =>
  ForkyardClient.use((forkyard) => forkyard.Usage().pipe(Stream.runForEach((usage) => Effect.sync(() => onUsage(usage)))))

export const daemonFeed = (sink: LineSink) =>
  ForkyardClient.use((forkyard) =>
    forkyard.DaemonLogs().pipe(
      Stream.groupedWithin(500, "60 millis"),
      Stream.runForEach((chunk) =>
        Effect.sync(() =>
          sink(
            "forkyard",
            chunk.map((line) => ({ key: "forkyard", at: line.at, text: `${line.level.padEnd(5)} ${line.message}` }))
          )
        )
      )
    )
  )

export const worktreeLogFeed = Effect.fn("Tui.worktreeLogFeed")(function* (id: WorktreeId, sink: LineSink) {
  const forkyard = yield* ForkyardClient
  const followers = yield* FiberMap.make<string>()
  const following = yield* Ref.make<Readonly<Record<string, string>>>({})

  const startIfNew = (
    key: string,
    { marker, start }: { readonly marker: string; readonly start: Effect.Effect<void, unknown, ForkyardClient> }
  ) =>
    Ref.get(following).pipe(
      Effect.flatMap((current) => {
        if (current[key] === marker) return Effect.void

        return Ref.update(following, (all) => ({ ...all, [key]: marker })).pipe(
          Effect.andThen(FiberMap.run(followers, key, start.pipe(Effect.ignore)))
        )
      })
    )

  const followService = ([name, view]: readonly [string, ServiceView]) => {
    const run = runOf(view.state)

    if (!run) return Effect.void

    return startIfNew(name, {
      marker: String(run.runId),
      start: followRun(sink, { key: name, runId: run.runId, label: `run #${run.run}, pid ${run.pid}` })
    })
  }

  const followReadyInfra = (name: string, instance: string) => {
    const start = latestInfraRun(name, instance).pipe(
      Effect.flatMap((run) =>
        run ? followRun(sink, { key: keyOfInfra(name), runId: run.id, label: `${instance}, run #${run.n}` }) : Effect.void
      )
    )

    return startIfNew(keyOfInfra(name), { marker: instance, start })
  }

  const followInfra = ([name, view]: readonly [string, InfraView]) =>
    InfraView.match(view, {
      InfraStarting: () => Effect.void,
      InfraReady: (ready) => followReadyInfra(name, ready.instance),
      InfraFailed: () => Effect.void
    })

  const follow = (worktree: WorktreeView | undefined) => {
    if (!worktree) return Effect.void

    return Effect.forEach(Object.entries(worktree.infra), followInfra, { discard: true }).pipe(
      Effect.andThen(Effect.forEach(Object.entries(worktree.services), followService, { discard: true }))
    )
  }

  yield* forkyard.Status().pipe(Stream.runForEach((snapshot) => follow(snapshot[id])))
}, Effect.scoped)
