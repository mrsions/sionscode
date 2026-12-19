import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { join, win32 } from "node:path"
import { promisify } from "node:util"
import open from "open"

export function openUrl(input: string) {
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    return Promise.reject(new Error(`Only http and https links can be opened in the browser: ${input}`))
  return open(url.href)
}

export async function openFolder(path: string) {
  if (process.platform !== "win32") return open(path)

  const explorer = join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe")
  const child = spawn(explorer, [win32.normalize(path)], { stdio: "ignore" })
  // Explorer can hand off to an existing window and exit with code 1 on success.
  const [code] = await once(child, "close")
  if (code !== 0 && code !== 1) throw new Error(`Explorer exited with code ${code}.`)
  return child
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
