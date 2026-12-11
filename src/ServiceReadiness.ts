import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect"
import type { ServiceNode } from "./Stack.ts"

export class DependencyFailed extends Schema.TaggedError<DependencyFailed>()("DependencyFailed", {
  service: Schema.String
}) {}

type ReadyState = "waiting" | "ready" | "failed"

export type Ready = SubscriptionRef.SubscriptionRef<ReadyState>

export type Readiness = ReadonlyMap<string, Ready>

export const signalReady = (ready: Ready) => SubscriptionRef.set(ready, "ready")

export const signalFailed = (ready: Ready) => SubscriptionRef.set(ready, "failed")

const firstWhere = (ready: Ready, wanted: (state: ReadyState) => boolean) =>
  SubscriptionRef.changes(ready).pipe(Stream.filter(wanted), Stream.runHead, Effect.map(Option.getOrElse((): ReadyState => "waiting")))

export const readinessOf = (services: ReadonlyArray<ServiceNode>) =>
  Effect.forEach(services, (service) =>
    SubscriptionRef.make<ReadyState>("waiting").pipe(Effect.map((ready) => [service.name, ready] as const))
  ).pipe(Effect.map((entries): Readiness => new Map(entries)))

export const readyOf = (readiness: Readiness, name: string) =>
  Effect.fromNullishOr(readiness.get(name)).pipe(Effect.catch(() => Effect.die(`${name} has no readiness; the plan names every service`)))

const awaitDependency = Effect.fnUntraced(function* (readiness: Readiness, name: string) {
  const state = yield* firstWhere(yield* readyOf(readiness, name), (current) => current !== "waiting")

  if (state === "failed") return yield* new DependencyFailed({ service: name })
})

export const awaitDependencies = (service: ServiceNode, readiness: Readiness) =>
  Effect.forEach(service.after, (name) => awaitDependency(readiness, name), { discard: true })

const untilReady = (readiness: Readiness, name: string) =>
  readyOf(readiness, name).pipe(Effect.flatMap((ready) => firstWhere(ready, (state) => state === "ready")))

export const untilDependenciesRecover = (service: ServiceNode, readiness: Readiness) =>
  Effect.forEach(service.after, (name) => untilReady(readiness, name), { discard: true })
