import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AbsolutePath, BranchSlug, Pid, ProjectName, RunId, RunNumber, ServiceName, WorktreeId } from "../src/Ids.ts"
import { ServiceState, ServiceView } from "../src/Model.ts"
import { Status } from "../src/Status.ts"
import { ProcessUsage } from "../src/Usage.ts"
import * as TestOs from "./layers/Os.ts"

const worktree = WorktreeId.make("main.shop")

const processTable = [
  { pid: 1000, ppid: 1, cpu: 5, rssKb: 100 },
  { pid: 1001, ppid: 1000, cpu: 2, rssKb: 50 },
  { pid: 2000, ppid: 1, cpu: 90, rssKb: 9000 }
]

const ready = ServiceState.cases.Ready.make({ run: { runId: RunId.make(1), run: RunNumber.make(1), pid: Pid.make(1000) } })

const usage = ProcessUsage.layer.pipe(Layer.provideMerge(Layer.mergeAll(Status.layer, TestOs.layer(processTable))))

describe("process usage", () => {
  it.effect("adds each running service's child processes to its own usage, and ignores processes it did not start", () =>
    Effect.gen(function* () {
      const status = yield* Status
      const processUsage = yield* ProcessUsage

      yield* status.register({
        id: worktree,
        project: ProjectName.make("shop"),
        branch: BranchSlug.make("main"),
        root: AbsolutePath.make("/repo"),
        profile: "default"
      })
      yield* status.service({ id: worktree, name: ServiceName.make("api") }, ServiceView.cases.Worker.make({ state: ready }))
      yield* TestClock.adjust("2 seconds")

      const sampled = yield* processUsage.changes.pipe(
        Stream.filter((byPid) => Object.keys(byPid).length > 0),
        Stream.runHead
      )

      expect(sampled).toEqual(Option.some({ "1000": { cpu: 7, rssKb: 150 } }))
    }).pipe(Effect.provide(usage))
  )
})
