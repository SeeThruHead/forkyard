import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

export const layerAlwaysHealthy = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))))
)
