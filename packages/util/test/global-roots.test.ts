import { describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"

const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href

describe("global roots", () => {
  test("uses XDG overrides", () => {
    const root = path.join(os.tmpdir(), "opencode-xdg-overrides")
    const env = {
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
    }

    expect(run(env)).toMatchObject({
      data: path.join(env.XDG_DATA_HOME, "sionscode"),
      cache: path.join(env.XDG_CACHE_HOME, "sionscode"),
      config: path.join(env.XDG_CONFIG_HOME, "sionscode"),
      state: path.join(env.XDG_STATE_HOME, "sionscode"),
      tmp: path.join(os.tmpdir(), "sionscode"),
    })
  })

  test("empty XDG overrides use home directory defaults", () => {
    const home = path.join(os.tmpdir(), "opencode-xdg-home")

    expect(
      run({
        XDG_DATA_HOME: "",
        XDG_CACHE_HOME: "",
        XDG_CONFIG_HOME: "",
        XDG_STATE_HOME: "",
        ...(process.platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
      }),
    ).toMatchObject({
      data: path.join(home, ".local", "share", "sionscode"),
      cache: path.join(home, ".cache", "sionscode"),
      config: path.join(home, ".config", "sionscode"),
      state: path.join(home, ".local", "state", "sionscode"),
      tmp: path.join(os.tmpdir(), "sionscode"),
    })
  })
})

function run(env: Record<string, string>) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `const { Global } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(Global.Path))`,
    ],
    env: { ...process.env, SIONS_PROFILE: undefined, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })

  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}
