import { assert, choice, test, type Choice } from "@anomaly/tear/mbt"
import { type Act, daemonHost } from "./DaemonHost.ts"

const sleepAfterSeconds = 20 * 60

export default test<Act, undefined, { daemon: typeof daemonHost }>({
  id: "forkyard-quiet-sleep",
  description: "a shared service sleeps only after twenty quiet minutes, and a request that wakes it keeps it up",
  maxSteps: 8,
  hosts: { daemon: daemonHost },
  choices: (): Array<Choice<Act>> => [
    choice<Act>({ op: "request" }, 2),
    choice<Act>({ op: "wait", seconds: 10 }),
    choice<Act>({ op: "wait", seconds: 30 }),
    choice<Act>({ op: "wait", seconds: 60 }),
    choice<Act>({ op: "wait", seconds: 21 * 60 }, 2)
  ],
  act(w, action) {
    w.hosts.daemon.send(action)
  },
  check(w) {
    const snap = w.snapshots.daemon

    if (snap.lastRequestSeconds === undefined) return

    const sinceRequest = snap.nowSeconds - snap.lastRequestSeconds

    assert(
      snap.webWanted || sinceRequest > sleepAfterSeconds,
      "sleeps-only-after-quiet",
      `web was put to sleep ${sinceRequest}s after a request (web processes: ${snap.webProcesses}); it should stay up for ${sleepAfterSeconds}s after the last one`
    )
  }
})
