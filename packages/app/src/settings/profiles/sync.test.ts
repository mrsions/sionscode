import { expect, test } from "bun:test"
import type { SpacePage } from "@opencode/client/promise"
import { profileSpace, readProfiles } from "./sync"

const page = { space: profileSpace, epoch: "db", revision: 12 }

test("a replacement snapshot spans all its pages and catches up changes made during the snapshot", async () => {
  const previous = { cursor: "old", rows: { "gone/name": "Old profile" } }

  const pages = new Map<string, SpacePage>([
    ["old", { ...page, type: "snapshot", entries: [{ key: "a/name", value: "Desk" }], cursor: "1", next: "more" }],
    ["more", { ...page, type: "snapshot", entries: [{ key: "b/name", value: "Phone" }], cursor: "8", next: "8" }],
    ["8", { ...page, type: "delta", entries: [{ key: "a/name", value: "Home" }], deleted: ["b/name"], cursor: "12" }],
  ])

  const result = await readProfiles(previous, async (cursor) => {
    const next = pages.get(cursor ?? "")

    if (!next) throw new Error(`Unexpected cursor ${cursor}`)

    return next
  })

  expect(result).toEqual({ cursor: "12", rows: { "a/name": "Home" } })
  expect(previous).toEqual({ cursor: "old", rows: { "gone/name": "Old profile" } })
})

test("an interrupted delta leaves the last complete cache available for retry", async () => {
  const previous = { cursor: "1", rows: { "a/name": "Desk" } }

  const first: SpacePage = {
    ...page,
    type: "delta",
    entries: [{ key: "a/name", value: "Home" }],
    deleted: [],
    cursor: "2",
    next: "2",
  }

  await expect(
    readProfiles(previous, async (cursor) => {
      if (cursor === "1") return first
      throw new Error("Offline")
    }),
  ).rejects.toThrow("Offline")
  expect(previous).toEqual({ cursor: "1", rows: { "a/name": "Desk" } })
})
