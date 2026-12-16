import { Hash } from "@opencode/util/hash"
import { Global } from "@opencode/util/global"
import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { promisify } from "node:util"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { selfCommand } from "../util/process"

export * as ServiceBoot from "./service-boot"

type Launch = {
  name: string
  user: string
  uid: number
  home: string
  command: string[]
  env: Record<string, string>
}

function launch(state: string, filename: string): Launch {
  const owner = os.userInfo()
  const env: Record<string, string> = { SCODE_BOOT_START: "1" }
  // Keep the profile that owns the registration. Do not copy credentials or the interactive shell environment.
  for (const key of [
    "SIONS_PROFILE",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_DB",
  ]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  if (process.platform !== "win32") {
    env.HOME = owner.homedir
    if (process.env.PATH) env.PATH = process.env.PATH
  }
  return {
    name: "io.sionscode.service." + Hash.sha256(JSON.stringify([owner.uid, state, filename])).slice(0, 20),
    user: owner.username,
    uid: owner.uid,
    home: owner.homedir,
    command: [...selfCommand(), "serve", "--service"],
    env,
  }
}

function unitString(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Control characters are not supported in systemd startup settings")
  return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") + '"'
}

export function systemd(job: Launch) {
  return [
    "[Unit]",
    "Description=Sionscode background service",
    "After=network-online.target",
    "Wants=network-online.target",
    "[Service]",
    "Type=simple",
    "User=" + job.uid,
    ...Object.entries(job.env).map(([key, value]) => "Environment=" + unitString(key + "=" + value)),
    // The ':' prefix disables systemd variable expansion in executable arguments.
    "ExecStart=" + job.command.map((arg, i) => unitString(i === 0 ? ":" + arg : arg)).join(" "),
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n")
}

function xml(value: string) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error("Invalid character in launchd startup settings")
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

export function launchd(job: Launch) {
  const string = (value: string) => "<string>" + xml(value) + "</string>"
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "<key>Label</key>",
    string(job.name),
    "<key>UserName</key>",
    string(job.user),
    "<key>RunAtLoad</key><true/>",
    "<key>ProgramArguments</key><array>",
    ...job.command.map(string),
    "</array>",
    "<key>EnvironmentVariables</key><dict>",
    ...Object.entries(job.env).map(([key, value]) => "<key>" + xml(key) + "</key>" + string(value)),
    "</dict></dict></plist>",
    "",
  ].join("\n")
}

// S4U runs as the registering user without storing a password or waiting for a desktop login.
const taskScript = `
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = $env:SCODE_BOOT_NAME + '.' + $id.User.Value
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\\')
try { $task = $folder.GetTask($name) }
catch [System.IO.FileNotFoundException] { $task = $null }
switch ($env:SCODE_BOOT_OPERATION) {
  'get' { if ($task -and $task.Enabled) { 'true' } else { 'false' } }
  'disable' { if ($task) { $folder.DeleteTask($name, 0) } }
  'enable' {
    $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $env:SCODE_BOOT_ARGUMENTS
    $principal = New-ScheduledTaskPrincipal -UserId $id.Name -LogonType S4U -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskPath '\\' -TaskName $name -Action $action -Principal $principal -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $settings -Force | Out-Null
  }
}`

export function windowsArguments(job: Launch) {
  // Only the JSON data is encoded: paths and profile values never become PowerShell source.
  const payload = Buffer.from(JSON.stringify({ command: job.command, env: job.env, home: job.home })).toString("base64")
  const script = [
    "$ErrorActionPreference='Stop'",
    "$j=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + payload + "')) | ConvertFrom-Json",
    "foreach ($p in $j.env.psobject.Properties) { [Environment]::SetEnvironmentVariable($p.Name,$p.Value,'Process') }",
    "Set-Location -LiteralPath $j.home",
    "$exe=$j.command[0]",
    "$argv=@($j.command | Select-Object -Skip 1)",
    "& $exe @argv",
    "exit $LASTEXITCODE",
  ].join("; ")
  return '-NoProfile -NonInteractive -Command "' + script + '"'
}

const execute = promisify(execFile)

// Pass only a fixed registration script and encoded job data through UAC. A different
// administrator account must not register a task under its own profile.
function elevatedTask(job: Launch, operation: "enable" | "disable") {
  const data = Buffer.from(windowsArguments(job)).toString("base64")
  const script = `
$ErrorActionPreference = 'Stop'
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne '__SID__') { exit 1 }
$env:SCODE_BOOT_NAME = '${job.name}'
$env:SCODE_BOOT_OPERATION = '${operation}'
$env:SCODE_BOOT_ARGUMENTS = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}'))
${taskScript}`
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  return `
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ((New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  ${taskScript}
} else {
  if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 1 }
  $script = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')).Replace('__SID__', $id.User.Value)
  $args64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $p = Start-Process (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList "-NoProfile -NonInteractive -EncodedCommand $args64"
  exit $p.ExitCode
}`
}

async function registration(job: Launch, operation: "get" | "enable" | "disable", web: boolean) {
  if (process.platform === "win32") {
    const powershell = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    )
    const script = web && operation !== "get" ? elevatedTask(job, operation) : taskScript
    const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 90_000,
      encoding: "utf8",
      env: {
        ...process.env,
        SCODE_BOOT_NAME: job.name,
        SCODE_BOOT_OPERATION: operation,
        SCODE_BOOT_ARGUMENTS: windowsArguments(job),
      },
    })
    return operation === "enable" || (operation === "get" && stdout.trim() === "true")
  }
  const mac = process.platform === "darwin"
  if (!mac && process.platform !== "linux")
    throw new Error("Boot startup requires Windows, macOS, or Linux with systemd")
  const file = mac ? "/Library/LaunchDaemons/" + job.name + ".plist" : "/etc/systemd/system/" + job.name + ".service"
  if (operation === "get") {
    if (mac) return existsSync(file)
    return existsSync("/etc/systemd/system/multi-user.target.wants/" + path.basename(file))
  }
  if (job.uid === 0 && process.env.SUDO_USER)
    throw new Error("Run scode as the service owner; it invokes sudo for registration.")
  async function admin(command: string, args: string[]) {
    if (web) {
      if (job.uid === 0) await execute(command, args)
      else await execute("/usr/bin/sudo", ["-n", command, ...args])
      return
    }
    if (job.uid === 0) execFileSync(command, args, { stdio: "inherit" })
    else execFileSync("/usr/bin/sudo", [command, ...args], { stdio: "inherit" })
  }
  if (operation === "disable") {
    if (!existsSync(file)) return false
    if (!mac) await admin("/usr/bin/systemctl", ["disable", path.basename(file)])
    await admin("/bin/rm", ["-f", file])
    return false
  }
  const directory = mkdtempSync(path.join(os.tmpdir(), "scode-boot-"))
  try {
    const source = path.join(directory, path.basename(file))
    writeFileSync(source, mac ? launchd(job) : systemd(job), { mode: 0o600 })
    await admin("/usr/bin/install", ["-o", "root", "-g", mac ? "wheel" : "root", "-m", "0644", source, file])
    if (mac) await admin("/bin/launchctl", ["enable", "system/" + job.name])
    else await admin("/usr/bin/systemctl", ["enable", path.basename(file)])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  return true
}

export const configure = Effect.fn("cli.service-boot.configure")(function* (
  filename: string,
  operation: "get" | "enable" | "disable",
  source: "cli" | "web" = "cli",
) {
  const global = yield* Global.Service
  return yield* Effect.tryPromise({
    try: () => registration(launch(global.state, filename), operation, source === "web"),
    catch: (cause) =>
      new Error(
        "Could not " +
          operation +
          " boot startup registration" +
          (process.platform === "win32" && operation !== "get"
            ? "; use an administrator terminal for the service account"
            : "") +
          ": " +
          (cause instanceof Error ? cause.message : String(cause)),
      ),
  })
})
