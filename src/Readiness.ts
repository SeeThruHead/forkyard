import { Effect, Predicate, Schedule, Schema } from "effect"

export class NotReady extends Schema.TaggedError<NotReady>()("NotReady", { message: Schema.String }) {}

export class ExitedBeforeReady extends Schema.TaggedError<ExitedBeforeReady>()("ExitedBeforeReady", { message: Schema.String }) {}

export type Exits = {
  readonly exited: Effect.Effect<number>
  readonly output: Effect.Effect<ReadonlyArray<string>>
}

const lastAnswer = (error: unknown) => {
  if (Predicate.isTagged(error, "TimeoutError")) return "it did not answer"

  if (error instanceof Error) return error.message

  return String(error)
}

export type Poll = { readonly what: string; readonly every: `${number} millis`; readonly within: `${number} seconds` }

export const pollUntilReady = <A, E, R>(check: Effect.Effect<A, E, R>, options: Poll) =>
  check.pipe(
    Effect.timeout("2 seconds"),
    Effect.retry(Schedule.upTo(Schedule.spaced(options.every), { duration: options.within })),
    Effect.mapError((error) => new NotReady({ message: `${options.what} was not ready within ${options.within}: ${lastAnswer(error)}` }))
  )

export const unlessItExits =
  (process: Exits) =>
  <A, E, R>(ready: Effect.Effect<A, E, R>) =>
    Effect.raceFirst(ready, exitedEarly(process))

const exitedEarly = Effect.fnUntraced(function* (process: Exits) {
  const code = yield* process.exited
  const output = yield* process.output

  return yield* new ExitedBeforeReady({ message: [`exited with ${code} before it was ready`, ...output].join("\n") })
})
