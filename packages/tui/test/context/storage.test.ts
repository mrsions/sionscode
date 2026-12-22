import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "fs"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { createStorage } from "../../src/context/storage"

afterEach(() => {
  spyOn(fs, "watch").mockRestore()
})

test("release TUI reads the migrated sionscode channel without recreating sions", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  try {
    await Bun.write(path.join(dir, "sionscode/tui/view.json"), '{"session":"ses_moved"}')
    const result = createStorage(dir, "sions")
    try {
      const [view, update] = result.storage.store("view", { initial: { session: "" } })
      expect(view.session).toBe("ses_moved")
      await update((draft) => {
        draft.session = "ses_next"
      })
      expect(await Bun.file(path.join(dir, "sionscode/tui/view.json")).json()).toEqual({ session: "ses_next" })
      expect(fs.existsSync(path.join(dir, "sions"))).toBe(false)
    } finally {
      result.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("createStorage degrades gracefully when fs.watch throws (e.g. ENOSPC)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  // fs.watch throws synchronously when inotify_add_watch fails (e.g. the watch
  // limit is exhausted). Simulate that scoped to this test only.
  spyOn(fs, "watch").mockImplementation(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device, watch '/some/dir'"), { code: "ENOSPC" })
  })

  try {
    let result: ReturnType<typeof createStorage> | undefined
    expect(() => {
      result = createStorage(dir, "next")
    }).not.toThrow()

    // storage should still be usable even though the live-reload watcher failed to attach
    const [store, update] = result!.storage.store("kv", { initial: { count: 0 } })
    expect(store.count).toBe(0)
    await update((draft) => {
      draft.count = 1
    })
    expect(store.count).toBe(1)
    expect(() => result!.close()).not.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
