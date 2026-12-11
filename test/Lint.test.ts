import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const lintFixtures = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return yield* spawner.string(ChildProcess.make("pnpm", ["run", "--silent", "lint:fixtures"]))
})

describe("forkyard lint rules", () => {
  it.effect(
    "each rule reports the fixture that breaks it",
    () =>
      Effect.gen(function* () {
        const output = yield* lintFixtures.pipe(Effect.orElseSucceed(() => ""))

        const rules = [
          "forkyard(scoped-processes)",
          "forkyard(no-gen-wrapper)",
          "forkyard(no-hand-written-tag)",
          "forkyard(no-filter-map)",
          "forkyard(no-double-cast)",
          "forkyard(no-in-guard)",
          "forkyard(no-nested-if)",
          "forkyard(no-mixed-conditions)",
          "forkyard(max-positional-params)",
          "forkyard(no-nested-pipe)",
          "forkyard(no-accumulating-spread)",
          "typescript(no-non-null-assertion)"
        ]

        expect(rules.filter((rule) => !output.includes(rule))).toEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )
})
