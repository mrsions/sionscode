import { AppProcess } from "@opencode/util/process"
import { Duration, Effect } from "effect"
import { ChildProcess } from "effect/process"
import net from "node:net"
import { CLI_NAME } from "../version"

export * as PortOwner from "./port-owner"

// Best effort: names the process listening on a TCP port so a failed bind can say who holds it.
export const describe = Effect.fnUntraced(function* (
  port: number,
  hostname?: string,
  timeout: Duration.Input = "1 second",
) {
  if (process.platform === "win32") {
    const pid = windowsListeners(yield* run("netstat", ["-ano"], timeout)).find(
      (listener) => listener.port === String(port) && matches(listener.address, hostname),
    )?.pid
    if (pid === undefined) return undefined
    const image = (yield* run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], timeout)).match(/^"([^"]+)"/)
    return image ? `PID ${pid} (${image[1]})` : `PID ${pid}`
  }
  const pid = listeners(yield* run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], timeout)).find(
    (listener) => matches(listener.address, hostname),
  )?.pid
  if (pid === undefined) return undefined
  const command = (yield* run("ps", ["-o", "command=", "-p", pid], timeout)).replace(/\s+/g, " ")
  if (!command) return `PID ${pid}`
  return `PID ${pid} (${command.length > 200 ? command.slice(0, 199) + "…" : command})`
})

// Windows refuses to bind a port in one of its excluded ranges (Hyper-V, WinNAT, WSL), and Bun reports that as
// EADDRINUSE, so a reserved port looks like one another process holds. Returns the range, like "19405-19504".
export const reserved = Effect.fnUntraced(function* (
  port: number,
  hostname?: string,
  timeout: Duration.Input = "1 second",
) {
  if (process.platform !== "win32") return undefined
  const family = net.isIPv6(hostname?.replace(/^\[(.*)\]$/, "$1") ?? "") ? "ipv6" : "ipv4"
  const output = yield* run("netsh", ["interface", family, "show", "excludedportrange", "protocol=tcp"], timeout)
  // Match only the rows of numbers: netsh localizes its headings.
  const range = output
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)(?:\s+\*)?\s*$/))
    .find((row) => row !== null && Number(row[1]) <= port && port <= Number(row[2]))
  if (!range) return undefined
  return range[1] === range[2] ? range[1] : `${range[1]}-${range[2]}`
})

// These messages can be emitted before the TUI or a service connection is available.
const portMessages = {
  en: {
    occupied: (port: number | undefined, host: string, owner?: string) =>
      `Managed service port ${port} on ${host} is already in use by ${owner ?? "another process"}.`,
    reserved: (port: number | undefined, host: string, range: string) =>
      `Managed service port ${port} on ${host} is in a range Windows reserves (${range}).`,
    configure: (command: string) => `Configure another port with \`${command}\` and start the service again.`,
    check: `If the service stopped responding, check for ${CLI_NAME}.exe, opencode-cli.exe or bun.exe in Task Manager's Details tab.`,
    end: (command: string) => `If this service stopped responding, end it in Task Manager's Details tab or with \`${command}\`.`,
    verify: (command: string) => `If you confirm this PID belongs to an unresponsive service, end it in Task Manager's Details tab or with \`${command}\`.`,
  },
  ko: {
    occupied: (port: number | undefined, host: string, owner?: string) =>
      `${host}의 관리 서비스 포트 ${port} 사용 중: ${owner ?? "다른 프로세스"}.`,
    reserved: (port: number | undefined, host: string, range: string) =>
      `${host}에서 지정한 서비스 포트 번호(${port})가 Windows 예약 범위(${range})에 속합니다.`,
    configure: (command: string) => `\`${command}\`로 다른 포트를 지정하고 서비스를 다시 시작하세요.`,
    check: `서비스가 응답하지 않으면 작업 관리자의 세부 정보 탭에서 ${CLI_NAME}.exe, opencode-cli.exe 또는 bun.exe를 확인하세요.`,
    end: (command: string) => `이 서비스가 응답하지 않으면 작업 관리자의 세부 정보 탭 또는 \`${command}\`로 종료하세요.`,
    verify: (command: string) => `이 PID가 응답하지 않는 서비스인지 확인한 뒤 작업 관리자의 세부 정보 탭 또는 \`${command}\`로 종료하세요.`,
  },
}

export function conflictMessage(
  input: { port: number | undefined; hostname: string; owner?: string; range?: string },
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
) {
  const text = locale.split("-")[0] === "ko" ? portMessages.ko : portMessages.en
  const configure = text.configure(`${CLI_NAME} service set port <port>`)
  if (input.range !== undefined) return `${text.reserved(input.port, input.hostname, input.range)} ${configure}`

  const summary = text.occupied(input.port, input.hostname, input.owner)
  if (process.platform !== "win32") return `${summary} ${configure}`
  const holder = input.owner?.match(/^PID (\d+)(?: \((.+)\))?$/)
  if (!holder) return `${summary} ${text.check} ${configure}`
  const image = holder[2]?.toLowerCase()
  const command = `taskkill /PID ${holder[1]} /F`
  if (image === undefined || image === "bun.exe") return `${summary} ${text.verify(command)} ${configure}`
  if ([`${CLI_NAME.toLowerCase()}.exe`, "opencode.exe", "opencode-cli.exe"].includes(image)) {
    return `${summary} ${text.end(command)} ${configure}`
  }
  return `${summary} ${configure}`
}

const run = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>, timeout: Duration.Input) {
  const appProcess = yield* AppProcess.Service
  return yield* appProcess
    .run(ChildProcess.make(command, args, { stdin: "ignore", killSignal: "SIGKILL" }), {
      timeout,
      maxOutputBytes: 1024 * 1024,
    })
    .pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.toString("utf8").trim() : "")),
      Effect.orElseSucceed(() => ""),
    )
})

function listeners(output: string) {
  const found: { pid: string; address: string }[] = []
  let pid: string | undefined
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = /^\d+$/.test(line.slice(1)) ? line.slice(1) : undefined
    if (line.startsWith("n") && pid !== undefined)
      found.push({ pid, address: line.slice(1, line.lastIndexOf(":")).replace(/^\[(.*)\]$/, "$1") })
  }
  return found
}

// `netstat -ano` rows are protocol, local address, foreign address, state and PID. The state is localized, but a
// listening socket's foreign port is always 0. Wildcard addresses become `*`, as lsof prints them.
function windowsListeners(output: string) {
  return output.split("\n").flatMap((line) => {
    const columns = line.trim().split(/\s+/)
    const local = columns[1]
    const pid = columns.at(-1)
    if (columns[0] !== "TCP" || local === undefined || !columns[2]?.endsWith(":0") || !pid || !/^\d+$/.test(pid))
      return []
    const address = local.slice(0, local.lastIndexOf(":")).replace(/^\[(.*)\]$/, "$1")
    return [
      {
        pid,
        port: local.slice(local.lastIndexOf(":") + 1),
        address: address === "0.0.0.0" || address === "::" ? "*" : address,
      },
    ]
  })
}

// lsof shows wildcard listeners as `*`; those also hold the port for any specific address.
function matches(address: string, hostname: string | undefined) {
  const host = hostname?.replace(/^\[(.*)\]$/, "$1")
  if (host === undefined || net.isIP(host) === 0 || host === "0.0.0.0" || host === "::") return true
  return address === "*" || address === host
}
