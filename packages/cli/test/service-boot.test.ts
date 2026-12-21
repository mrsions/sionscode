import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ServiceBoot } from "../src/services/service-boot"

const initial = {
  executable: process.execPath,
  cwd: process.cwd(),
  env: Object.fromEntries(
    ["SystemRoot", "TEMP", "TMP", "PATH", "BUN_OPTIONS", "NODE_OPTIONS", "PSModulePath", "USERPROFILE"].map((key) => [
      key,
      process.env[key],
    ]),
  ),
}

const job = {
  name: "io.sionscode.service.test",
  uid: 501,
  user: "service-owner",
  home: os.homedir(),
  command: ["/opt/Sions & Tools/scode", "serve", "--service"],
  env: { XDG_STATE_HOME: "/home/user/100% $private" },
}

test("systemd uses a system boot target, preserving the owner and literal arguments", () => {
  const unit = ServiceBoot.systemd(job)
  expect(unit).toContain("WantedBy=multi-user.target")
  expect(unit).toContain("User=501")
  expect(unit).toContain('ExecStart=":/opt/Sions & Tools/scode" "serve" "--service"')
  expect(unit).toContain('Environment="XDG_STATE_HOME=/home/user/100%% $private"')
  expect(() => ServiceBoot.systemd({ ...job, command: ["/bin/scode\nother"] })).toThrow()
})

test("launchd runs on load under the owner and preserves each argument as plist data", () => {
  const plist = ServiceBoot.launchd(job)
  expect(plist).toContain("<key>RunAtLoad</key><true/>")
  expect(plist).toContain("<key>UserName</key>\n<string>service-owner</string>")
  expect(plist).toContain(
    "<string>/opt/Sions &amp; Tools/scode</string>\n<string>serve</string>\n<string>--service</string>",
  )
})

test.skipIf(process.platform !== "win32")(
  "the scheduled action passes profile data and the child's exit status through PowerShell",
  () => {
    const diagnostics = process.env.CI === "true"
    const started = Date.now()
    const directory = mkdtempSync(path.join(os.tmpdir(), "service-boot-"))
    const home = path.join(directory, "한글 & $profile [home] 'literal'")
    mkdirSync(home)
    const report = path.join(directory, "child.json")
    const filename = path.join(directory, "stages.log")
    const stdout = path.join(directory, "stdout")
    const output = openSync(stdout, "w")
    const fd = openSync(filename, "a")
    const value = `한글 값 & $name; 'literal' "quoted" %percent% \\path`
    const profile = "boot profile & $name; 'literal'"
    const argv = ["space argument", "& $name; 'literal' %percent% [brackets]", "한글 경로\\tail"]
    const args = ServiceBoot.windowsArguments({
      ...job,
      home,
      command: [process.execPath, path.join(import.meta.dirname, "fixture", "service-boot-child.ts"), ...argv],
      env: {
        SCODE_TEST_VALUE: value,
        SCODE_TEST_REPORT: report,
        SIONS_PROFILE: profile,
      },
    })
    const powershell = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    )
    // Task Scheduler passes this argument string directly to powershell.exe, without Start-Process.
    // One verbatim argument preserves the original string; do not split or requote it.
    // A boot action has no interactive input. Avoid anonymous stdio pipes that another
    // concurrent spawn could inherit: verify actual file output and Win32 handle types below.
    let passed = false
    if (diagnostics) {
      const changed = Object.keys(initial.env).filter((key) => process.env[key] !== initial.env[key])
      writeSync(
        2,
        `[service-boot] stage=spawn pid=${process.pid} stdin=ignore stdout=file stderr=file runtime_changed=${process.execPath !== initial.executable} runtime_matches_argv0=${path.resolve(process.execPath).toLowerCase() === path.resolve(process.argv0).toLowerCase()} cwd_changed=${process.cwd() !== initial.cwd} env_changed=${changed.join(",") || "none"} t_ms=${Date.now() - started}\n`,
      )
    }
    try {
      const result = spawnSync(powershell, [args], {
        windowsVerbatimArguments: true,
        encoding: "utf8",
        stdio: ["ignore", output, fd],
        env: {
          ...process.env,
          ...(diagnostics ? { SCODE_TEST_STARTED: String(started) } : {}),
        },
      })
      if (diagnostics) {
        const error = result.error
          ? "code" in result.error && typeof result.error.code === "string" && /^[A-Z0-9_]+$/.test(result.error.code)
            ? result.error.code
            : "unknown"
          : "none"
        writeSync(
          2,
          `[service-boot] stage=returned status=${result.status} pid=${result.pid} signal=${result.signal ?? "none"} error=${error} stdout_bytes=${readFileSync(stdout).length} stderr_bytes=${readFileSync(filename).length} t_ms=${Date.now() - started}\n`,
        )
      }
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(17)
      expect(readFileSync(stdout, "utf8")).toBe(value)
      expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
        argv,
        cwd: realpathSync.native(home),
        profile,
        // GetFileType: FILE_TYPE_CHAR (NUL), FILE_TYPE_DISK, FILE_TYPE_DISK; never PIPE (3).
        stdio: [2, 1, 1],
      })
      passed = true
    } catch (error) {
      if (!diagnostics) throw error
      // Do not publish raw spawn errors or arbitrary child output in CI.
      throw new Error("PowerShell boot action or output assertion failed; see [service-boot] stages")
    } finally {
      closeSync(output)
      closeSync(fd)
      if (diagnostics) {
        // Never forward arbitrary PowerShell stderr: it can contain command lines or environment values.
        for (const line of readFileSync(filename, "utf8").split(/\r?\n/)) {
          if (
            /^\[service-boot\] stage=(?:child-enter|child-exit code=-?\d+|handles stdin=\d+ stdout=\d+ stderr=\d+) pid=\d+(?: ppid=\d+)? t_ms=\d+$/.test(
              line,
            )
          )
            writeSync(2, line + "\n")
        }
      }
      // Preserve failed traces; a timed-out descendant may still hold the file handle.
      if (passed) rmSync(directory, { recursive: true })
    }
  },
)
