import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs"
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
    const child = [
      ...(diagnostics
        ? [
            `const trace = stage => require('node:fs').writeSync(2, '[service-boot] stage='+stage+' pid='+process.pid+' ppid='+process.ppid+' t_ms='+(Date.now()-Number(process.env.SCODE_TEST_STARTED))+'\\n')`,
            `trace('child-enter')`,
            `process.on('exit', code => trace('child-exit code='+code))`,
          ]
        : []),
      "process.stdout.write(process.env.SCODE_TEST_VALUE)",
      "process.exit(17)",
    ].join(";")
    const value = "한 글 & $name; 'literal'"
    const args = ServiceBoot.windowsArguments({
      ...job,
      command: [process.execPath, "-e", child],
      env: { SCODE_TEST_VALUE: value },
    })
    // Start-Process takes the same raw argument string as a scheduled task action.
    // Write stages to a file while JS is blocked, then dump them even on Bun's test timeout.
    // Inheriting the runner's stderr pipe would let an orphan child keep CI's log pipe open.
    const script = [
      ...(diagnostics
        ? [
            "function Write-BootTrace($stage) { [Console]::Error.WriteLine('[service-boot] stage='+$stage+' pid='+$PID+' t_ms='+([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$env:SCODE_TEST_STARTED)) }",
            "Write-BootTrace 'outer-enter'",
          ]
        : []),
      "$p=Start-Process (Join-Path $PSHOME 'powershell.exe') -ArgumentList $env:SCODE_TEST_ARGS -NoNewWindow -Wait -PassThru",
      ...(diagnostics ? ["Write-BootTrace ('wait-returned child_pid='+$p.Id+' exit='+$p.ExitCode)"] : []),
      "Write-Output $p.ExitCode",
    ].join("; ")
    const directory = diagnostics ? mkdtempSync(path.join(os.tmpdir(), "service-boot-trace-")) : undefined
    const filename = directory ? path.join(directory, "stages.log") : undefined
    const fd = filename ? openSync(filename, "a") : undefined
    let passed = false
    if (diagnostics) writeSync(2, `[service-boot] stage=spawn pid=${process.pid} t_ms=${Date.now() - started}\n`)
    try {
      const result = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
        encoding: "utf8",
        stdio: fd !== undefined ? ["pipe", "pipe", fd] : "pipe",
        env: {
          ...process.env,
          SCODE_TEST_ARGS: args,
          ...(diagnostics ? { SCODE_TEST_STARTED: String(started) } : {}),
        },
      })
      expect(result.trim()).toBe(value + "17")
      passed = true
    } catch (error) {
      if (!diagnostics) throw error
      // execFileSync errors embed the whole command; do not publish it or arbitrary child output in CI.
      throw new Error("PowerShell boot action or output assertion failed; see [service-boot] stages")
    } finally {
      if (fd !== undefined && filename) {
        closeSync(fd)
        // Never forward arbitrary PowerShell stderr: it can contain command lines or environment values.
        for (const line of readFileSync(filename, "utf8").split(/\r?\n/)) {
          if (
            /^\[service-boot\] stage=(?:outer-enter|child-enter|child-exit code=-?\d+|wait-returned child_pid=\d+ exit=-?\d*) pid=\d+(?: ppid=\d+)? t_ms=\d+$/.test(
              line,
            )
          )
            writeSync(2, line + "\n")
        }
      }
      // Preserve failed traces; a timed-out descendant may still hold the file handle.
      if (passed && directory) rmSync(directory, { recursive: true })
    }
  },
)
