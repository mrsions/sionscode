import type { SpacePage } from "@opencode/client/promise"
import type { ProfileCache } from "./state"

export const profileSpace = "sions.web-settings-profiles.v1"

/** Publish only a complete snapshot, including when a database restore invalidates our cursor. */
export async function readProfiles(
  previous: ProfileCache,
  pageAfter: (cursor?: string) => Promise<SpacePage>,
): Promise<ProfileCache> {
  let rows = { ...previous.rows }
  let cursor = previous.cursor || undefined
  let snapshotEpoch: string | undefined

  do {
    const page = await pageAfter(cursor)

    if (page.type === "snapshot" && snapshotEpoch !== page.epoch) {
      rows = {}
      snapshotEpoch = page.epoch
    }

    for (const { key, value } of page.entries) {
      if (/^[a-z0-9-]+\/[a-zA-Z0-9.]+$/.test(key)) rows[key] = value
    }

    if (page.type === "delta") {
      snapshotEpoch = undefined

      for (const key of page.deleted) delete rows[key]
    }

    if (!page.next) return { cursor: page.cursor, rows }

    if (page.next === cursor) throw new Error("Repeated settings profile cursor")
    cursor = page.next
  } while (true)
}
