import { NodeHttpPlatform, NodeHttpServer, NodeSocketServer } from "@effect/platform-node"
import { Effect, FileSystem, Layer, Option, References } from "effect"
import {
  Etag,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpStaticServer
} from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import * as Api from "./Api.ts"
import { DaemonLog } from "./DaemonLog.ts"
import { ProcessUsage } from "./Usage.ts"
import { EnvResolver } from "./Env.ts"
import type { Port } from "./Ids.ts"
import { InfraManager } from "./InfraManager.ts"
import { Instances } from "./Instances.ts"
import { Changes } from "./Changes.ts"
import { DaemonConfig } from "./DaemonConfig.ts"
import { InfraHolding } from "./InfraHolding.ts"
import { QuietSleep } from "./QuietSleep.ts"
import { ServiceRunner } from "./ServiceRunner.ts"
import { SharedCheckout } from "./SharedCheckout.ts"
import { SharedServices } from "./SharedServices.ts"
import { Waker } from "./Waker.ts"
import { Activity } from "./Activity.ts"
import * as Platform from "./Platform.ts"
import { Proc } from "./Proc.ts"
import { ForkyardRpcs } from "./Protocol.ts"
import * as Proxy from "./Proxy.ts"
import { ProxyAddress } from "./ProxyAddress.ts"
import { Registry } from "./Registry.ts"
import { Router } from "./Router.ts"
import { Runs } from "./Runs.ts"
import { Status } from "./Status.ts"
import * as Database from "./Database.ts"
import { Supervisor } from "./Supervisor.ts"
import { Tenants } from "./Tenants.ts"
import { Pins } from "./Pins.ts"
import { observability, type TelemetryTarget } from "./Telemetry.ts"
import { Worktrees } from "./Worktrees.ts"

export type DaemonOptions = {
  readonly socket: string
  readonly stateFile: string
  readonly sharedDir: string
  readonly traefikDir: string
  readonly upstreamHost: string
  readonly proxyPort: Option.Option<Port>
  readonly httpPort: Port
  readonly httpPortFile: string
  readonly dashboardDir: string
  readonly domain: string
  readonly version: string
  readonly startupConcurrency: number
  readonly proxyMode: "docker" | "binary"
  readonly telemetry: TelemetryTarget | undefined
  readonly hostsFile: string | undefined
}

const forwardTelemetry = Effect.fn("Daemon.forwardTelemetry")(
  function* ({ url, headers }: TelemetryTarget) {
    const http = yield* HttpClient.HttpClient
    const request = yield* HttpServerRequest.HttpServerRequest
    const body = new Uint8Array(yield* request.arrayBuffer)
    const target = `${url}${request.url.replace(/^\/otlp/, "")}`
    const contentType = request.headers["content-type"] ?? "application/json"

    const response = yield* http.execute(
      HttpClientRequest.post(target).pipe(HttpClientRequest.setHeaders(headers), HttpClientRequest.bodyUint8Array(body, contentType))
    )

    return HttpServerResponse.empty({ status: response.status })
  },
  Effect.orDie,
  Effect.withTracerEnabled(false)
)

const otlpProxy = (target: TelemetryTarget) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      yield* router.add("POST", "/otlp/*", forwardTelemetry(target).pipe(Effect.provideService(HttpClient.HttpClient, http)))
    })
  )

const fromForeignPage = (request: HttpServerRequest.HttpServerRequest, allowedOrigins: ReadonlyArray<string>) => {
  const origin = request.headers["origin"]

  if (!request.url.startsWith("/rpc")) return false

  if (!origin) return false

  return !allowedOrigins.includes(origin)
}

const dashboardOnly = (allowedOrigins: ReadonlyArray<string>) =>
  HttpRouter.middleware(
    (httpEffect) =>
      HttpServerRequest.HttpServerRequest.pipe(
        Effect.flatMap((request) =>
          fromForeignPage(request, allowedOrigins) ? Effect.succeed(HttpServerResponse.empty({ status: 403 })) : httpEffect
        )
      ),
    { global: true }
  )

const dashboardServer = (options: DaemonOptions, dashboardUrl: string) =>
  HttpRouter.serve(
    Layer.mergeAll(
      dashboardOnly([dashboardUrl, `http://127.0.0.1:${options.httpPort}`, `http://localhost:${options.httpPort}`]),
      RpcServer.layer(ForkyardRpcs).pipe(Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/rpc" }))),
      options.telemetry ? otlpProxy(options.telemetry) : Layer.empty,
      HttpStaticServer.layer({ root: options.dashboardDir, spa: true, cacheControl: "no-store" })
    ),
    { disableLogger: true }
  ).pipe(
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(
      NodeHttpServer.layerServer(createServer, { port: options.httpPort, host: "127.0.0.1", gracefulShutdownTimeout: "3 seconds" })
    ),
    Layer.provide(NodeHttpPlatform.layer),
    Layer.provide(Etag.layer)
  )

const advertiseHttpPort = (options: DaemonOptions) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const forget = fs.remove(options.httpPortFile, { force: true }).pipe(Effect.ignore)

      yield* Effect.acquireRelease(fs.writeFileString(options.httpPortFile, `${options.httpPort}\n`), () => forget)
    })
  )

const cliServer = (options: DaemonOptions) =>
  RpcServer.layer(ForkyardRpcs).pipe(
    Layer.provide(RpcServer.layerProtocolSocketServer),
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(NodeSocketServer.layer({ path: options.socket })),
    Layer.provide(Layer.succeed(References.UnhandledLogLevel, "Debug"))
  )

const otlpHeadersOf = (telemetry: TelemetryTarget | undefined) =>
  Object.entries(telemetry?.headers ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(",")

const telemetryLayer = (options: DaemonOptions) =>
  options.telemetry
    ? observability(options.telemetry, { serviceVersion: options.version, attributes: { "service.namespace": "forkyard" } })
    : Layer.empty

const configOf = (options: DaemonOptions) =>
  DaemonConfig.layer({
    domain: options.domain,
    sharedDir: options.sharedDir,
    startupConcurrency: options.startupConcurrency,
    otlpUrl: options.telemetry?.url,
    otlpHeaders: otlpHeadersOf(options.telemetry)
  })

const dashboardHostOf = (options: DaemonOptions) => `forkyard.${options.domain}`

const daemonServices = (options: DaemonOptions) => {
  const config = configOf(options)
  const platform = Platform.layer
  const status = Status.layer
  const http = FetchHttpClient.layer
  const instances = Instances.layer
  const database = Database.layer(options.stateFile).pipe(Layer.provide(platform))
  const registry = Registry.layer.pipe(Layer.provide(Layer.mergeAll(database, platform)))
  const runs = Runs.layer.pipe(Layer.provide(database))
  const tenants = Tenants.layer.pipe(Layer.provide(database))
  const pins = Pins.layer.pipe(Layer.provide(database))

  const router = Router.layer({
    file: `${options.traefikDir}/forkyard.yml`,
    upstreamHost: options.upstreamHost,
    hostsFile: options.hostsFile
  }).pipe(Layer.provide(platform))

  const proc = Proc.layer.pipe(Layer.provide(Layer.mergeAll(config, registry, runs, status, platform)))

  const proxyAddress = Proxy.layer({
    mode: options.proxyMode,
    traefikDir: options.traefikDir,
    port: options.proxyPort,
    dashboardHost: dashboardHostOf(options),
    dashboardPort: options.httpPort
  }).pipe(Layer.provide(Layer.mergeAll(proc, router, platform)))

  const changes = Changes.layer.pipe(Layer.provide(proc))
  const waker = Waker.layer.pipe(Layer.provide(Layer.mergeAll(http, router)))
  const activity = Activity.layer.pipe(Layer.provide(Layer.mergeAll(http, proxyAddress)))
  const env = EnvResolver.layer.pipe(Layer.provide(Layer.mergeAll(proc, platform)))
  const infra = InfraManager.layer.pipe(Layer.provide(Layer.mergeAll(config, proxyAddress, proc, router, tenants)))
  const infraHolding = InfraHolding.layer.pipe(Layer.provide(Layer.mergeAll(infra, status)))
  const runner = ServiceRunner.layer.pipe(Layer.provide(Layer.mergeAll(config, proc, router, instances, status, env, http, platform)))
  const sharedServices = SharedServices.layer.pipe(Layer.provide(Layer.mergeAll(instances, router, status)))
  const quietSleep = QuietSleep.layer.pipe(Layer.provide(Layer.mergeAll(waker, activity, pins, status)))
  const checkout = SharedCheckout.layer.pipe(Layer.provide(Layer.mergeAll(config, changes, platform)))

  const supervisor = Supervisor.layer.pipe(
    Layer.provide(Layer.mergeAll(pins, changes, status, env, platform, infraHolding, quietSleep, runner, checkout, sharedServices))
  )

  const worktrees = Worktrees.layer.pipe(Layer.provide(Layer.mergeAll(config, proxyAddress, registry, status, supervisor, platform)))
  const usage = ProcessUsage.layer.pipe(Layer.provide(Layer.mergeAll(platform, status)))

  return Layer.mergeAll(proxyAddress, env, infra, usage, router, runs, status, supervisor, worktrees, platform, http)
}

const servers = (options: DaemonOptions) =>
  Layer.unwrap(
    ProxyAddress.useSync((address) => {
      const dashboardUrl = address.url(dashboardHostOf(options))

      return Layer.mergeAll(
        Layer.effectDiscard(Effect.logInfo(`forkyard on ${options.socket}, dashboard at ${dashboardUrl}`)),
        cliServer(options),
        dashboardServer(options, dashboardUrl),
        advertiseHttpPort(options)
      ).pipe(Layer.provide(Api.layer({ dashboardUrl })))
    })
  )

export const layer = (options: DaemonOptions) =>
  servers(options).pipe(Layer.provide(daemonServices(options)), Layer.provide(telemetryLayer(options)), Layer.provide(DaemonLog.logging))
