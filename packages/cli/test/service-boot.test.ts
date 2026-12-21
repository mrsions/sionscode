import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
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
  async () => {
    const { watchdog } = await import("./fixture/service-boot-watchdog")
    const diagnostics = process.env.CI === "true"
    // Temporary runner diagnosis; remove with diagnose-service-boot.yml after the cross-check.
    const mode = process.env.SCODE_BOOT_DIAGNOSTIC ?? "nul"
    if (!["nul", "without-module-path", "minimal-with-module-path"].includes(mode))
      throw new Error("Unknown boot diagnostic mode")
    const inheritedModules = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PSMODULEPATH")
    if (mode === "minimal-with-module-path" && !inheritedModules?.[1])
      throw new Error("Module path required for the restoration control")
    const started = Date.now()
    const directory = mkdtempSync(path.join(os.tmpdir(), "service-boot-"))
    const home = path.join(directory, "한글 & $profile [home] 'literal'")
    mkdirSync(home)
    const report = path.join(directory, "child.json")
    const filename = path.join(directory, "stages.log")
    const stdout = path.join(directory, "stdout")
    const output = openSync(stdout, "w")
    const fd = openSync(filename, "a")
    const essential = new Set([
      "SYSTEMROOT",
      "WINDIR",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "TEMP",
      "TMP",
      "PATH",
      "COMSPEC",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "PROGRAMDATA",
      "SYSTEMDRIVE",
      "PATHEXT",
      "OS",
      "NUMBER_OF_PROCESSORS",
      "PROCESSOR_ARCHITECTURE",
      "PROGRAMW6432",
      "COMMONPROGRAMFILES",
      "COMMONPROGRAMFILES(X86)",
      "COMMONPROGRAMW6432",
      "PUBLIC",
      "ALLUSERSPROFILE",
    ])
    const environment =
      mode === "minimal-with-module-path"
        ? Object.fromEntries(Object.entries(process.env).filter(([key]) => essential.has(key.toUpperCase())))
        : { ...process.env }
    if (mode === "without-module-path") {
      for (const key of Object.keys(environment)) {
        if (key.toUpperCase() === "PSMODULEPATH") delete environment[key]
      }
    }
    if (mode === "minimal-with-module-path" && inheritedModules) environment[inheritedModules[0]] = inheritedModules[1]
    const modules = Object.entries(environment).find(([key]) => key.toUpperCase() === "PSMODULEPATH")?.[1]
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
        `[service-boot] stage=spawn pid=${process.pid} mode=${mode} psmodulepath_present=${modules !== undefined} psmodulepath_count=${modules?.split(";").filter(Boolean).length ?? 0} stdout=file stderr=file runtime_changed=${process.execPath !== initial.executable} runtime_matches_argv0=${path.resolve(process.execPath).toLowerCase() === path.resolve(process.argv0).toLowerCase()} cwd_changed=${process.cwd() !== initial.cwd} env_changed=${changed.join(",") || "none"} t_ms=${Date.now() - started}\n`,
      )
    }
    const trace = (stage: string) => {
      if (diagnostics) writeSync(2, `[service-boot] stage=${stage} t_ms=${Date.now() - started}\n`)
    }
    // One 30s test budget: 26s action, bounded native cleanup, 1s reporting reserve.
    let owner: Awaited<ReturnType<typeof watchdog>> | undefined
    let expired = false
    let cleanupFailed = false
    let cancelWait = () => {}
    try {
      owner = await watchdog(started, filename, diagnostics)
      if (Date.now() >= started + 26_000) throw new Error("PowerShell startup budget exhausted")
      const child = spawn(powershell, [args], {
        windowsVerbatimArguments: true,
        stdio: ["ignore", output, fd],
        env: {
          ...environment,
          ...(diagnostics ? { SCODE_TEST_STARTED: String(started) } : {}),
        },
      })
      trace(`spawn-return pid=${child.pid ?? 0}`)
      const completion = new Promise<{ status: number | null; error?: Error }>((resolve) => {
        let error: Error | undefined
        const guard = setTimeout(
          () => {
            trace("close-missing")
            finish(null)
          },
          Math.max(0, started + 29_000 - Date.now()),
        )
        cancelWait = () => clearTimeout(guard)
        const finish = (status: number | null) => {
          clearTimeout(guard)
          resolve({ status, error })
        }
        child.on("spawn", () => trace(`spawn-event pid=${child.pid ?? 0}`))
        child.on("error", () => {
          error = new Error("PowerShell spawn failed")
          trace("spawn-error")
        })
        child.on("exit", (code, signal) => trace(`exit pid=${child.pid ?? 0} code=${code} signal=${signal ?? "none"}`))
        child.on("close", (code, signal) => {
          trace(`close pid=${child.pid ?? 0} code=${code} signal=${signal ?? "none"}`)
          finish(code)
        })
        queueMicrotask(() => trace("worker-microtask"))
      })
      if (child.pid) await owner.start(child.pid)
      const result = await completion
      const cleanup = await owner.finish(result.status !== 17)
      expired = cleanup.expired
      trace(
        `returned status=${result.status} expired=${expired} stdout_bytes=${readFileSync(stdout).length} stderr_bytes=${readFileSync(filename).length}`,
      )
      expect(expired).toBe(false)
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(17)
      expect(readFileSync(stdout, "utf8")).toBe(value)
      expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
        argv,
        cwd: realpathSync.native(home),
        profile,
        // Require the exact requested handle type; never accept multiple alternatives.
        stdio: [2, 1, 1],
        stdinEOF: true,
      })
      passed = true
    } catch (error) {
      if (!diagnostics) throw error
      // Do not publish raw spawn errors or arbitrary child output in CI.
      throw new Error("PowerShell boot action or output assertion failed; see [service-boot] stages")
    } finally {
      cancelWait()
      try {
        await owner?.finish(!passed)
      } catch {
        cleanupFailed = true
        trace("cleanup-error")
      } finally {
        closeSync(output)
        closeSync(fd)
      }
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
      // Preserve failed traces for diagnosis, including any unconfirmed cleanup.
      if (passed && !cleanupFailed) rmSync(directory, { recursive: true })
      if (cleanupFailed) throw new Error("Owned process cleanup failed; see [service-boot] stages")
    }
  },
)
