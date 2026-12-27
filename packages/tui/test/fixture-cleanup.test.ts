import { expect, test } from "bun:test"
import { rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { removeTempDirectory, tmpdir } from "./fixture/fixture"

test("temporary directory cleanup removes an unlocked directory on its first attempt", async () => {
  await using root = await tmpdir()
  await writeFile(path.join(root.path, "state.json"), "{}")
  let attempts = 0
  await removeTempDirectory(root.path, async (...args) => {
    attempts++
    await rm(...args)
  })
  expect(attempts).toBe(1)
  await expect(stat(root.path)).rejects.toMatchObject({ code: "ENOENT" })
})

test("temporary directory cleanup propagates non-busy errors unchanged without retrying", async () => {
  await using root = await tmpdir()
  const error = Object.assign(new Error("cleanup denied"), { code: "EPERM" })
  let attempts = 0
  await expect(
    removeTempDirectory(root.path, async () => {
      attempts++
      throw error
    }),
  ).rejects.toBe(error)
  expect(attempts).toBe(1)
})

// POSIX permits unlinking open files; these controls exercise Windows sharing violations, not a mocked rm.
test.skipIf(process.platform !== "win32")(
  "temporary directory cleanup retries after an external lock is released",
  async () => {
    await using root = await tmpdir()
    const file = path.join(root.path, "held.json")
    await writeFile(file, "{}")
    await using lock = await lockFile(file)
    let attempts = 0
    const errors: unknown[] = []
    await removeTempDirectory(root.path, async (...args) => {
      attempts++
      try {
        await rm(...args)
      } catch (error) {
        errors.push(error)
        // The first real removal must fail while the separate process owns the handle.
        // Release by handshake, not a timer that could expire before removal starts.
        await lock.release()
        throw error
      }
    })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: "EBUSY" })
    expect(attempts).toBe(2)
    await expect(stat(root.path)).rejects.toMatchObject({ code: "ENOENT" })
  },
)

test.skipIf(process.platform !== "win32")(
  "temporary directory cleanup propagates a persistent external lock after bounded retries",
  async () => {
    await using root = await tmpdir()
    const file = path.join(root.path, "held.json")
    await writeFile(file, "{}")
    await using _lock = await lockFile(file)
    const errors: unknown[] = []
    const result = await removeTempDirectory(root.path, async (...args) => {
      try {
        await rm(...args)
      } catch (error) {
        errors.push(error)
        throw error
      }
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(errors).toHaveLength(4)
    for (const error of errors) expect(error).toMatchObject({ code: "EBUSY" })
    expect(result).toBe(errors[3])
    expect(await Bun.file(file).exists()).toBe(true)
  },
)

async function lockFile(file: string) {
  const child = Bun.spawn(
    [
      "pwsh",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '$file = [IO.File]::Open($env:TUI_LOCK_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); try { [Console]::WriteLine("locked"); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }',
    ],
    { env: { ...process.env, TUI_LOCK_FILE: file }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  )
  const reader = child.stdout.getReader()
  try {
    let output = ""
    while (!output.includes("\n")) {
      const chunk = await reader.read()
      if (chunk.done)
        throw new Error("Lock process exited before acquiring the file: " + (await new Response(child.stderr).text()))
      output += new TextDecoder().decode(chunk.value)
    }
    expect(output.trim()).toBe("locked")
  } catch (error) {
    child.kill()
    await child.exited
    throw error
  } finally {
    reader.releaseLock()
  }
  let released: Promise<void> | undefined
  const release = () =>
    (released ??= (async () => {
      child.stdin.write("release\n")
      child.stdin.end()
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect(stderr).toBe("")
      expect(exit).toBe(0)
    })())
  return { release, [Symbol.asyncDispose]: release }
}
