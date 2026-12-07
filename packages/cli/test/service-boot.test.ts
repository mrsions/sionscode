import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import os from "node:os"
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
    const value = "한 글 & $name; 'literal'"
    const args = ServiceBoot.windowsArguments({
      ...job,
      command: [process.execPath, "-e", "process.stdout.write(process.env.SCODE_TEST_VALUE);process.exit(17)"],
      env: { SCODE_TEST_VALUE: value },
    })
    // Start-Process takes the same raw argument string as a scheduled task action.
    const result = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "$p=Start-Process (Join-Path $PSHOME 'powershell.exe') -ArgumentList $env:SCODE_TEST_ARGS -NoNewWindow -Wait -PassThru; Write-Output $p.ExitCode",
      ],
      { encoding: "utf8", env: { ...process.env, SCODE_TEST_ARGS: args } },
    )
    expect(result.trim()).toBe(value + "17")
  },
)
