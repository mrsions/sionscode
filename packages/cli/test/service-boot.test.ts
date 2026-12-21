import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ServiceBoot } from "../src/services/service-boot"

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
    const fd = diagnostics ? openSync(filename, "a") : undefined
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
    // Keep stderr in a file so a timed-out descendant cannot retain CI's log pipe.
    let passed = false
    if (diagnostics) writeSync(2, `[service-boot] stage=spawn pid=${process.pid} t_ms=${Date.now() - started}\n`)
    try {
      const result = spawnSync(powershell, [args], {
        windowsVerbatimArguments: true,
        encoding: "utf8",
        stdio: fd !== undefined ? ["pipe", "pipe", fd] : "pipe",
        env: {
          ...process.env,
          ...(diagnostics ? { SCODE_TEST_STARTED: String(started) } : {}),
        },
      })
      if (diagnostics)
        writeSync(
          2,
          `[service-boot] stage=returned status=${result.status} pid=${result.pid} t_ms=${Date.now() - started}\n`,
        )
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(17)
      expect(result.stdout).toBe(value)
      expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
        argv,
        cwd: realpathSync.native(home),
        profile,
      })
      passed = true
    } catch (error) {
      if (!diagnostics) throw error
      // Do not publish raw spawn errors or arbitrary child output in CI.
      throw new Error("PowerShell boot action or output assertion failed; see [service-boot] stages")
    } finally {
      if (fd !== undefined) {
        closeSync(fd)
        // Never forward arbitrary PowerShell stderr: it can contain command lines or environment values.
        for (const line of readFileSync(filename, "utf8").split(/\r?\n/)) {
          if (
            /^\[service-boot\] stage=(?:child-enter|child-exit code=-?\d+) pid=\d+(?: ppid=\d+)? t_ms=\d+$/.test(line)
          )
            writeSync(2, line + "\n")
        }
      }
      // Preserve failed traces; a timed-out descendant may still hold the file handle.
      if (passed) rmSync(directory, { recursive: true })
    }
  },
)
