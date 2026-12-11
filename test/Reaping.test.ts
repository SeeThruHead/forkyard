import { describe, expect, it } from "@effect/vitest"
import { reapable, type Usage } from "../src/infra/Reaping.ts"

const day = 24 * 60 * 60 * 1000
const now = 100 * day
const grace = 7 * day

const used = ({ tenant, root, daysAgo }: { readonly tenant: string; readonly root: string; readonly daysAgo: number }): Usage => ({
  tenant,
  root,
  lastUsed: now - daysAgo * day
})

describe("tenant reaping", () => {
  it("drops every tenant nobody used within the grace period", () => {
    const usages = [
      used({ tenant: "shared-aaaa.shop", root: "/code/shop", daysAgo: 30 }),
      used({ tenant: "shared-bbbb.shop", root: "/code/shop", daysAgo: 20 }),
      used({ tenant: "shared-cccc.shop", root: "/wt/gone", daysAgo: 10 }),
      used({ tenant: "shared-dddd.shop", root: "/wt/gone", daysAgo: 1 })
    ]

    expect(reapable({ usages, live: new Set(), now, graceMillis: grace })).toEqual([
      "shared-aaaa.shop",
      "shared-bbbb.shop",
      "shared-cccc.shop"
    ])
  })

  it("drops an idle tenant even when its worktree still exists", () => {
    expect(
      reapable({ usages: [used({ tenant: "shared-aaaa.shop", root: "/code/shop", daysAgo: 8 })], live: new Set(), now, graceMillis: grace })
    ).toEqual(["shared-aaaa.shop"])
  })

  it("a tenant counts as used when any worktree used it recently", () => {
    const usages = [
      used({ tenant: "shared-aaaa.shop", root: "/wt/gone", daysAgo: 30 }),
      used({ tenant: "shared-aaaa.shop", root: "/wt/other-gone", daysAgo: 2 })
    ]

    expect(reapable({ usages, live: new Set(), now, graceMillis: grace })).toEqual([])
  })

  it("never drops a tenant that is leased right now", () => {
    expect(
      reapable({
        usages: [used({ tenant: "shared-aaaa.shop", root: "/wt/gone", daysAgo: 30 })],
        live: new Set(["shared-aaaa.shop"]),
        now,
        graceMillis: grace
      })
    ).toEqual([])
  })
})
