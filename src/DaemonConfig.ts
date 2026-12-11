import { Context, Layer } from "effect"

export type DaemonSettings = {
  readonly domain: string
  readonly sharedDir: string
  readonly startupConcurrency: number
  readonly otlpUrl: string | undefined
  readonly otlpHeaders: string
}

export class DaemonConfig extends Context.Service<DaemonConfig, DaemonSettings>()("forkyard/DaemonConfig") {
  static readonly layer = (settings: DaemonSettings) => Layer.succeed(DaemonConfig, settings)
}
