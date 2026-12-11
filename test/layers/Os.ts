import { Effect, Layer } from "effect"
import { Os, type ProcessRow } from "../../src/platform/Os.ts"
import { type Command, Launch, launchOf, type Run } from "../../src/Stack.ts"

const commandOf = Launch.$match({
  Command: ({ command, args }): Command => ({ command, args }),
  Shell: ({ shell }): Command => ({ command: "sh", args: ["-c", shell] })
})

const commandFor = (run: Run) => commandOf(launchOf(run))

export const layer = (processTable: ReadonlyArray<ProcessRow> = []) =>
  Layer.succeed(
    Os,
    Os.of({
      name: "linux",
      commandFor,
      spawnGroup: { detached: false, killSignal: undefined },
      killTree: () => Effect.void,
      startedAt: () => Effect.succeed(undefined),
      processTable: Effect.succeed(processTable),
      ipcPath: (home) => `${home}/forkyard.sock`,
      hostsFile: "/dev/null",
      dockerProxy: () => ({ args: [], listenPort: (port) => port }),
      dockerUpstream: "127.0.0.1",
      restartInPlace: Effect.die("a test cannot restart the daemon in place")
    })
  )
