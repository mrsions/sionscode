export * as WorkerService from "./worker-service"

import os from "node:os"
import path from "node:path"
import { Effect, FileSystem } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { Worker } from "@opencode/core/machine/worker"

const name = "sions-worker"
const label = "com.sions.worker"

/** Render without shell interpolation: the executable, state path and PATH may all contain spaces. */
export function definition(input: {
  platform: "linux" | "darwin"
  home: string
  config: string
  directory: string
  command: string[]
  path: string
}) {
  const args = [...input.command, "worker", "run", "--directory", input.directory]
  if (input.platform === "linux") {
    const quote = (value: string) =>
      '"' +
      value
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("%", "%%")
        .replaceAll("$", () => "$$")
        .replaceAll("\n", "\\n")
        .replaceAll("\r", "\\r") +
      '"'
    return {
      file: path.posix.join(input.config, "systemd", "user", `${name}.service`),
      content: [
        "[Unit]",
        "Description=Sions machine worker",
        "After=network-online.target",
        "",
        "[Service]",
        `ExecStart=${args.map(quote).join(" ")}`,
        `Environment=${quote("PATH=" + input.path).replaceAll("$$", "$")}`,
        "Restart=on-failure",
        "RestartSec=5",
        "KillMode=control-group",
        "TimeoutStopSec=15",
        "UMask=0077",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    }
  }
  const xml = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;")
  return {
    file: path.posix.join(input.home, "Library", "LaunchAgents", `${label}.plist`),
    content: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>Label</key><string>${label}</string>`,
      `<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>`,
      `<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(input.path)}</string></dict>`,
      "<key>RunAtLoad</key><true/>",
      "<key>KeepAlive</key><true/>",
      "<key>ThrottleInterval</key><integer>5</integer>",
      `<key>StandardOutPath</key><string>${xml(path.posix.join(input.directory, "worker.log"))}</string>`,
      `<key>StandardErrorPath</key><string>${xml(path.posix.join(input.directory, "worker.log"))}</string>`,
      "</dict></plist>",
      "",
    ].join("\n"),
  }
}

export const manage = Effect.fn("WorkerService.manage")(function* (
  action: "install" | "uninstall" | "start" | "stop" | "status",
  directory: string,
) {
  if (process.platform !== "linux" && process.platform !== "darwin")
    return yield* Effect.fail(new Error("Worker services support Linux and macOS. Use 'worker run' on this platform."))
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner
  const service = definition({
    platform: process.platform,
    home: os.homedir(),
    config: process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
    directory,
    command: /^bun(?:\.exe)?$/.test(path.basename(process.execPath))
      ? [process.execPath, path.resolve(process.argv[1])]
      : [process.execPath],
    path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  })
  const run = (command: string, args: string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make(command, args, { stdout: "inherit", stderr: "inherit" }))
        const code = yield* child.exitCode
        if (code !== 0) return yield* Effect.fail(new Error(`${command} ${args.join(" ")} exited with ${code}`))
      }),
    )
  const domain = `gui/${process.getuid?.()}`
  if (action === "install") {
    const state = yield* Worker.read(directory)
    if (!state.machine)
      return yield* Effect.fail(new Error("Complete 'worker join' successfully before installing the service"))
    yield* fs.makeDirectory(path.dirname(service.file), { recursive: true })
    yield* fs.writeFileString(service.file, service.content, { mode: 0o600 })
    if (process.platform === "linux") {
      yield* run("systemctl", ["--user", "daemon-reload"])
      yield* run("systemctl", ["--user", "enable", `${name}.service`])
      yield* run("systemctl", ["--user", "restart", `${name}.service`])
      process.stdout.write(
        "Worker service enabled. To run after logout and at boot: sudo loginctl enable-linger $USER\nLogs: journalctl --user -u sions-worker -f\n",
      )
      return
    }
    yield* run("launchctl", ["bootout", `${domain}/${label}`]).pipe(Effect.ignore)
    yield* run("launchctl", ["enable", `${domain}/${label}`])
    yield* run("launchctl", ["bootstrap", domain, service.file])
    process.stdout.write(`Worker LaunchAgent enabled at login. Logs: ${path.join(directory, "worker.log")}\n`)
    return
  }
  if (action === "uninstall") {
    if (process.platform === "linux") yield* run("systemctl", ["--user", "disable", "--now", `${name}.service`])
    if (process.platform === "darwin") yield* run("launchctl", ["bootout", `${domain}/${label}`]).pipe(Effect.ignore)
    yield* fs.remove(service.file, { force: true })
    if (process.platform === "linux") yield* run("systemctl", ["--user", "daemon-reload"])
    process.stdout.write("Worker service removed; registration is retained.\n")
    return
  }
  if (process.platform === "linux")
    return yield* run("systemctl", [
      "--user",
      action,
      `${name}.service`,
      ...(action === "status" ? ["--no-pager"] : []),
    ])
  if (action === "status") return yield* run("launchctl", ["print", `${domain}/${label}`])
  if (action === "stop") return yield* run("launchctl", ["bootout", `${domain}/${label}`])
  yield* run("launchctl", ["bootstrap", domain, service.file])
})
