import { NodeHttpClient } from "@effect/platform-node"
import { Array, Clock, Context, Effect, Layer, Predicate, Record, Ref, Result, Schedule, SubscriptionRef } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ProxyAddress } from "./ProxyAddress.ts"
import { routeId } from "./Router.ts"

type Seen = { readonly requests: number; readonly since: number }

const requestLine = /^traefik_router_requests_total\{[^}]*router="([^"@]+)@[^"]*"[^}]*\}\s+([0-9.eE+]+)$/

type Sample = { readonly route: string; readonly requests: number }

const samplesOf = (metrics: string): ReadonlyArray<Sample> => Array.filterMap(metrics.split("\n"), sampleOf)

const sampleOf = (line: string) => {
  const match = requestLine.exec(line.trim())

  if (match === null) return Result.failVoid
  const [, route = "", count = "0"] = match

  return Result.succeed<Sample>({ route, requests: Number(count) })
}

const totalOf = (samples: ReadonlyArray<Sample>) => samples.reduce((total, sample) => total + sample.requests, 0)

export const requestsByRoute = (metrics: string): Record.ReadonlyRecord<string, number> =>
  Record.map(
    Array.groupBy(samplesOf(metrics), (sample) => sample.route),
    totalOf
  )

const advance =
  (now: number, counts: Record.ReadonlyRecord<string, number>) =>
  (seen: Record.ReadonlyRecord<string, Seen>): Record.ReadonlyRecord<string, Seen> =>
    Object.fromEntries(
      Object.entries(counts).map(([route, requests]) => {
        const before = seen[route]

        if (before && before.requests === requests) return [route, before]

        return [route, { requests, since: now }]
      })
    )

const latestOf = (times: ReadonlyArray<number | undefined>) => {
  const known = times.filter(Predicate.isNumber)

  return known.length === 0 ? undefined : Math.max(...known)
}

export class Activity extends Context.Service<
  Activity,
  {
    readonly quietFor: (host: string) => Effect.Effect<number | undefined>
    readonly woken: (host: string) => Effect.Effect<void>
  }
>()("forkyard/Activity") {
  static readonly layer = Layer.effect(
    Activity,
    Effect.gen(function* () {
      const proxy = yield* ProxyAddress
      const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
      const seen = yield* SubscriptionRef.make<Record.ReadonlyRecord<string, Seen>>({})
      const wokenAt = yield* Ref.make<Record.ReadonlyRecord<string, number>>({})

      const routeCounts = http
        .execute(HttpClientRequest.get(`http://127.0.0.1:${proxy.port}/metrics`, { headers: { host: proxy.metricsHost } }))
        .pipe(
          Effect.flatMap((response) => response.text),
          Effect.timeout("10 seconds"),
          Effect.map(requestsByRoute)
        )

      const poll = Effect.gen(function* () {
        const counts = yield* routeCounts
        const now = yield* Clock.currentTimeMillis

        yield* SubscriptionRef.update(seen, advance(now, counts))
      }).pipe(Effect.ignore)

      yield* poll.pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkScoped)

      const woken = (host: string) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.update(wokenAt, (all) => ({ ...all, [routeId(host)]: now })))

      const lastActive = (route: string) =>
        Effect.all([SubscriptionRef.get(seen), Ref.get(wokenAt)]).pipe(
          Effect.map(([counted, wakes]) => latestOf([counted[route]?.since, wakes[route]]))
        )

      const quietFor = (host: string) =>
        Effect.all([poll.pipe(Effect.andThen(lastActive(routeId(host)))), Clock.currentTimeMillis]).pipe(
          Effect.map(([last, now]) => (last === undefined ? undefined : now - last))
        )

      return Activity.of({ quietFor, woken })
    })
  ).pipe(Layer.provide(NodeHttpClient.layerNodeHttp))
}
