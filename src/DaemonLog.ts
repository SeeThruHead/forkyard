import { Array, Cause, Context, Effect, Layer, Logger, PubSub, Ref, Stream } from "effect"
import type { DaemonLine } from "./Model.ts"

const keep = 1000

const messageOf = (message: unknown) => Array.ensure(message).map(String).join(" ")

const hasFailure = (cause: Cause.Cause<unknown>) => Cause.hasFails(cause) || Cause.hasDies(cause)

const lineOf = (options: Logger.Options<unknown>): DaemonLine => ({
  at: options.date.getTime(),
  level: options.logLevel,
  message: hasFailure(options.cause) ? `${messageOf(options.message)} ${Cause.pretty(options.cause)}` : messageOf(options.message)
})

export class DaemonLog extends Context.Service<
  DaemonLog,
  { readonly logger: Logger.Logger<unknown, void>; readonly lines: Stream.Stream<DaemonLine> }
>()("forkyard/DaemonLog") {
  static readonly layer = Layer.effect(
    DaemonLog,
    Effect.gen(function* () {
      const published = yield* PubSub.unbounded<DaemonLine>()
      const recent = yield* Ref.make<ReadonlyArray<DaemonLine>>([])

      const subscription = yield* PubSub.subscribe(published)
      const remember = (line: DaemonLine) => Ref.update(recent, (all) => [...all, line].slice(-keep))

      yield* Stream.fromSubscription(subscription).pipe(Stream.runForEach(remember), Effect.forkScoped)

      const logger = Logger.make((options) => {
        PubSub.publishUnsafe(published, lineOf(options))
      })

      const historyThenLive = (history: ReadonlyArray<DaemonLine>) =>
        Stream.concat(Stream.fromIterable(history), Stream.fromPubSub(published))

      const lines = Stream.unwrap(Ref.get(recent).pipe(Effect.map(historyThenLive)))

      return DaemonLog.of({ logger, lines })
    })
  )

  static readonly logging = Logger.layer([DaemonLog.useSync((log) => log.logger)], { mergeWithExisting: true }).pipe(
    Layer.provideMerge(DaemonLog.layer)
  )
}
