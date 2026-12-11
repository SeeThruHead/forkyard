import { Clock, Effect, Layer } from "effect"
import { Activity } from "../../src/Activity.ts"

export const layerNoRequests = Layer.effect(
  Activity,
  Effect.gen(function* () {
    const since = yield* Clock.currentTimeMillis

    return Activity.of({ quietFor: () => Effect.map(Clock.currentTimeMillis, (now) => now - since) })
  })
)
