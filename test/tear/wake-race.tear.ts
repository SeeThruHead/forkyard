import { assert, choice, test, type Choice } from "@anomaly/tear/mbt"
import { type Act, daemonHost } from "./DaemonHost.ts"

export default test<Act, undefined, { daemon: typeof daemonHost }>({
  id: "forkyard-wake-race",
  description: "requests that arrive together, or while a service is falling asleep, start it at most once",
  maxSteps: 6,
  concurrency: 2,
  hosts: { daemon: daemonHost },
  choices: (): Array<Choice<Act>> => [
    choice<Act>({ op: "request" }, 3),
    choice<Act>({ op: "wait", seconds: 10 }),
    choice<Act>({ op: "wait", seconds: 21 * 60 }, 2)
  ],
  act(w, action) {
    w.hosts.daemon.send(action)
  },
  check(w) {
    const snap = w.snapshots.daemon

    assert(snap.webProcesses <= 1, "one-web-process", `${snap.webProcesses} web processes run at once`)
  }
})
