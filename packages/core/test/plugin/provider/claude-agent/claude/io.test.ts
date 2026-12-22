import { describe, expect, test } from "bun:test"
import path from "node:path"
import { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"
import { tmpdir } from "../../../../fixture/tmpdir"

describe.skipIf(process.platform !== "win32")("Claude Code on Windows", () => {
  test("resolves npm's CMD shim in a custom prefix without a shell", async () => {
    await using dir = await tmpdir()
    const prefix = path.join(dir.path, "custom npm")
    const shim = path.join(prefix, "claude.CMD")
    const exe = path.join(prefix, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
    await Bun.write(shim, "@echo off")
    await Bun.write(exe, "")
    expect(ClaudeIO.executable({ PATH: prefix })).toBe(exe)
    expect(ClaudeIO.executable({ PATH: dir.path, OPENCODE_CLAUDE_PATH: shim })).toBe(exe)
  })

  test("checks the default npm install outside PATH and respects an explicit executable", async () => {
    await using dir = await tmpdir()
    const env = { PATH: dir.path, APPDATA: dir.path }
    const exe = path.join(dir.path, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
    await Bun.write(exe, "")
    expect(ClaudeIO.executable(env)).toBe(exe)
    const override = path.join(dir.path, "custom.exe")
    expect(ClaudeIO.executable({ ...env, OPENCODE_CLAUDE_PATH: override })).toBe(override)
  })

  test("skips a broken shim and finds a later native install on recheck", async () => {
    await using dir = await tmpdir()
    const bin = path.join(dir.path, "bin")
    const env = { PATH: [dir.path, bin].join(path.delimiter) }
    await Bun.write(path.join(dir.path, "claude.cmd"), "@echo off")
    expect(ClaudeIO.executable(env)).toBeUndefined()
    const exe = path.join(bin, "claude.exe")
    await Bun.write(exe, "")
    expect(ClaudeIO.executable(env)?.toLowerCase()).toBe(exe.toLowerCase())
  })
})
