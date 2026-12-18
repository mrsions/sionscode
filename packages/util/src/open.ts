import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import open from "open"

export function openUrl(input: string) {
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    return Promise.reject(new Error(`Only http and https links can be opened in the browser: ${input}`))
  return open(url.href)
}

export async function openPath(path: string) {
  if (process.platform !== "win32") return open(path)

  // A detached server has no console to inherit. Hide PowerShell at process creation, before its script runs.
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  const launch = promisify(execFile)(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:OPENCODE_NATIVE_PATH",
    ],
    { windowsHide: true, env: { ...process.env, OPENCODE_NATIVE_PATH: path } },
  )
  await launch
  return launch.child
}
