import { Duration, Effect, Option, Schedule, Stream, Context, Layer } from "effect"
import { Activity } from "./Activity.ts"
import { Pins } from "./Pins.ts"
import { isRouted, type Target, waitingViewOf } from "./ServiceNodes.ts"
import { hostOf, type ServiceNode, type Worktree } from "./Stack.ts"
import { Status } from "./Status.ts"
import { Waker } from "./Waker.ts"

type Pinned = readonly [own: ReadonlySet<string>, started: ReadonlySet<string>]

const nothingPinned: Pinned = [new Set(), new Set()]

const startedButNotOwned = (services: ReadonlyArray<ServiceNode>, [own, started]: Pinned) =>
  services.filter((service) => started.has(service.name) && !own.has(service.name))

const make = Effect.gen(function* () {
  const waker = yield* Waker
  const activity = yield* Activity
  const pins = yield* Pins
  const status = yield* Status

  const holdWhileDown = ({ worktree, service }: Target) => {
    if (!isRouted(service.exposure)) return Effect.void

    return waker.holdWhileDown(hostOf(worktree, service.name))
  }

  const wakeOnRequest = ({ worktree, service }: Target) => {
    if (!isRouted(service.exposure)) return Effect.void

    return waker.sleepUntilRequested(hostOf(worktree, service.name), pins.pin({ id: worktree.id, kind: "start" }, service.name))
  }

  const putToSleep = ({ worktree, service }: Target, after: Duration.Input) =>
    pins
      .unpin({ id: worktree.id, kind: "start" }, service.name)
      .pipe(
        Effect.andThen(
          Effect.logInfo(
            `${worktree.id}/${service.name} had no requests for ${Duration.format(Duration.fromInputUnsafe(after))}, so it sleeps until the next one`
          )
        )
      )

  const sleepIfQuiet = (target: Target, after: Duration.Input) =>
    activity.quietFor(hostOf(target.worktree, target.service.name)).pipe(
      Effect.flatMap((quiet) => {
        if (quiet === undefined) return Effect.void

        if (quiet <= Duration.toMillis(after)) return Effect.void

        return putToSleep(target, after)
      })
    )

  const sleepWhenQuiet = (
    worktree: Worktree,
    watched: { readonly services: ReadonlyArray<ServiceNode>; readonly after: Duration.Input }
  ) => {
    const routed = watched.services.filter((service) => isRouted(service.exposure))

    const check = Stream.zipLatest(pins.changes({ id: worktree.id, kind: "own" }), pins.changes({ id: worktree.id, kind: "start" })).pipe(
      Stream.runHead,
      Effect.map(Option.getOrElse(() => nothingPinned)),
      Effect.flatMap((pinned) =>
        Effect.forEach(startedButNotOwned(routed, pinned), (service) => sleepIfQuiet({ worktree, service }, watched.after), {
          discard: true
        })
      )
    )

    return check.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped)
  }

  const asleep = (target: Target) =>
    status
      .service({ id: target.worktree.id, name: target.service.name }, { ...waitingViewOf(target), asleep: true })
      .pipe(Effect.andThen(wakeOnRequest(target)), Effect.andThen(Effect.never), Effect.scoped)

  return { holdWhileDown, sleepWhenQuiet, asleep }
})

export class QuietSleep extends Context.Service<QuietSleep>()("forkyard/QuietSleep", { make }) {
  static readonly layer = Layer.effect(QuietSleep, QuietSleep.make)
}
