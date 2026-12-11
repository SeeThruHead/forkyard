import { Clock, Effect, Layer, Ref } from "effect"
import { Activity } from "../../src/Activity.ts"

export const layerNoRequests = Layer.effect(
  Activity,
  Effect.gen(function* () {
    const lastRequest = yield* Ref.make(yield* Clock.currentTimeMillis)

    return Activity.of({
      quietFor: () => Effect.all([Clock.currentTimeMillis, Ref.get(lastRequest)]).pipe(Effect.map(([now, since]) => now - since)),
      woken: () => Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.set(lastRequest, now))
    })
  })
)
