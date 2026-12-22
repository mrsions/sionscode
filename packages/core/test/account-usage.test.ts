import { expect, test } from "bun:test"
import { AccountUsage } from "@opencode/core/account-usage"
import { ModelFallback } from "@opencode/schema/model-fallback"
import { FallbackRanking } from "@opencode/util/fallback-ranking"

test("Codex reports remaining percentages and separate resets, and never invents missing windows", () => {
  const windows = AccountUsage.codexWindows({
    rate_limit: {
      primary_window: { used_percent: 110, limit_window_seconds: 18000, reset_at: 1800000000 },
      secondary_window: { used_percent: 13, limit_window_seconds: 604800, reset_at: null },
    },
  })
  expect(windows).toEqual([
    { name: "5h", remaining: 0, unit: "percent", limited: true, resetsAt: 1800000000000 },
    { name: "week", remaining: 87, unit: "percent", limited: false },
  ])
  const usage = ModelFallback.Allowance.make({ status: "available", windows, updatedAt: 1799990000000 })
  expect(AccountUsage.depleted(usage, 1799999999999, "openai")).toBe(true)
  expect(AccountUsage.depleted(usage, 1800000000000, "openai")).toBe(false)
  expect(AccountUsage.depleted({ ...usage, status: "failed" }, 1799999999999, "openai")).toBe(false)
})

test("Copilot's spent premium credits do not exclude included models, and dates alone are not exact resets", () => {
  const chat = {
    entitlement: "20",
    unlimited: false,
    quota_remaining: 4,
    percent_remaining: 20,
    overage_permitted: false,
  }
  const windows = AccountUsage.copilotWindows({
    token_based_billing: true,
    quota_reset_date_utc: "2027-01-01T08:00:00Z",
    quota_snapshots: {
      chat,
      premium_interactions: { ...chat, quota_remaining: 0, percent_remaining: 0, quota_reset_at: 1800000000 },
    },
  })
  expect(windows).toEqual([
    {
      category: "chat",
      name: "month",
      remaining: 4,
      percentRemaining: 20,
      unit: "credits",
      limited: false,
      resetsAt: Date.parse("2027-01-01T08:00:00Z"),
    },
    {
      category: "premium",
      name: "month",
      remaining: 0,
      percentRemaining: 0,
      unit: "credits",
      limited: false,
      resetsAt: 1800000000000,
    },
  ])
  expect(
    AccountUsage.copilotWindows({
      quota_reset_date_utc: "2027-01-01",
      monthly_quotas: { chat: 50 },
      limited_user_quotas: { chat: 0 },
    }),
  ).toEqual([{ category: "chat", name: "month", remaining: 0, percentRemaining: 0, unit: "requests", limited: true }])
})

test("value weights performance and price ranks equally; zero is measured, missing is last, and custom stays frozen", () => {
  const ids = ["a/fast", "b/fast", "p/cheap", "p/unknown", "p/mid"]
  const measurements = FallbackRanking.measurements(ids, {
    fast: { score: 100, price: 10 },
    cheap: { price: 0 },
    mid: { score: 75, price: 1 },
  })
  const rank = (preset: ModelFallback.Preset) => FallbackRanking.rank(ids, { preset, models: [] }, measurements)
  expect(rank("performance")).toEqual(["a/fast", "b/fast", "p/mid", "p/cheap", "p/unknown"])
  expect(rank("price")[0]).toBe("p/cheap")
  expect(rank("value")).toEqual(["a/fast", "b/fast", "p/mid", "p/cheap", "p/unknown"])
  const custom = { preset: "custom" as const, models: ["p/unknown", "p/cheap", "p/mid", "b/fast", "a/fast"] }
  expect(FallbackRanking.rank([...ids, "p/new"], custom, {})).toEqual([...custom.models, "p/new"])
})

test("groups occupy one ranked slot, keep their provider order, and never add inactive or excluded members", () => {
  const layout = {
    groups: { "group:shared": { name: "Shared", members: ["c/same", "a/same", "b/same"] } },
    labels: {},
    excluded: ["z/excluded"],
  }
  const ids = ["p/other", "a/same", "b/same", "z/excluded"]
  const order = { preset: "custom" as const, models: ["a/same", "p/other", "b/same"] }
  const ranked = FallbackRanking.targets(ids, order, {}, layout)
  expect(ranked).toEqual([
    { id: "group:shared", members: ["a/same", "b/same"] },
    { id: "p/other", members: ["p/other"] },
  ])
  expect(FallbackRanking.itinerary("b/same", ranked)).toEqual(["b/same", "a/same", "p/other"])
  expect(FallbackRanking.itinerary("p/other", ranked)).toEqual(["p/other", "a/same", "b/same"])
  expect(FallbackRanking.itinerary("explicit/request", ranked)).toEqual([
    "explicit/request",
    "a/same",
    "b/same",
    "p/other",
  ])
})
