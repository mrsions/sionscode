import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import type { ThemeSource } from "../../src/context/theme"

export const emptyThemeSource: ThemeSource = { discover: () => Promise.resolve({}) }

export async function tmpdir() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode-tui-test-")))
  return {
    path: directory,
    async [Symbol.asyncDispose]() {
      await removeTempDirectory(directory)
    },
  }
}

// Bun 1.4.4 ignores rm's maxRetries on Windows. An external handle can temporarily prevent deletion.
// Callers still must stop renderers, watchers and writes first; a persistent lock must fail the test.
export async function removeTempDirectory(directory: string, remove: typeof rm = rm) {
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(directory, { recursive: true, force: true })
      return
    } catch (error) {
      if (
        process.platform !== "win32" ||
        attempt >= 3 ||
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "EBUSY"
      )
        throw error
      await Bun.sleep(10 * (attempt + 1))
    }
  }
}

// Copies a plugin from fixture/plugin into a temporary directory that resolves this package's dependencies.
export async function copyPlugin(name: string) {
  const root = await tmpdir()
  const directory = path.join(root.path, name)
  const entry = path.join(directory, "tui.tsx")
  await mkdir(directory)
  await symlink(path.join(import.meta.dir, "../../node_modules"), path.join(directory, "node_modules"))
  await Bun.write(entry, Bun.file(path.join(import.meta.dir, "plugin", name, "tui.tsx")))
  return { directory, entry, [Symbol.asyncDispose]: root[Symbol.asyncDispose] }
}
