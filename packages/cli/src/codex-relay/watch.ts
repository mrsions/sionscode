import { isSessionNotFoundError, type OpenCodeClient } from "@opencode/client/promise"
import { setTimeout as delay } from "node:timers/promises"
import { projectedMessages } from "../run/projected-messages"
import { errorMessage } from "../util/error"
import type { Run } from "./state"

export const REPORT_INTERVAL = 5 * 60_000

async function readProgress(client: OpenCodeClient, sessionID: string, run: Run) {
  const request = { signal: AbortSignal.timeout(8000) }
  // A completed job moves from the job list to the inbox to an active execution.
  // Read in that order, then take the message snapshot so the last response is included.
  const jobs = await client.experimental.job.list({ sessionID, descendants: true }, request)
  const inbox = await client.session.inbox.list({ sessionID }, request)
  const active = sessionID in (await client.session.active(request))
  const background = jobs.some((job) => job.time.started >= run.started)
  const { found, messages } = await projectedMessages(client, sessionID, run.messageID, request.signal)
  const state = run.progress
  if (!found) {
    if (active) return false
    const waiting = inbox.some((item) => item.id === run.messageID)
    const latest = (await client.message.list({ sessionID, type: "idle", limit: 1, order: "desc" }, request)).data[0]
    // An execution can fail before consuming this inbox row. Don't leave it for an unrelated wake.
    if (latest?.type === "idle" && latest.time.created >= run.started && latest.outcome !== "succeeded") {
      if (waiting) await client.session.inbox.cancel({ sessionID, inboxID: run.messageID }, request)
      state.terminal = latest.outcome
      state.activity = latest.error?.message ?? "전달 전에 중단됨"
      return true
    }
    if (waiting) return false
    state.terminal = "interrupted"
    state.activity = "전달 대기 중 취소됨"
    return true
  }

  const assistant = messages.findLast((message) => message.type === "assistant")
  if (assistant) {
    state.text = assistant.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    const tool = assistant.content.findLast((part) => part.type === "tool")
    state.activity =
      tool && tool.time.completed === undefined
        ? `도구 실행 중: ${tool.name}`
        : state.text.trim().slice(-400) || `${assistant.model.providerID}/${assistant.model.id} 응답 생성 중`
  }
  const idle = messages.findLast((message) => message.type === "idle")
  if (!idle || active) return false
  if (idle.outcome === "succeeded" && (background || inbox.length)) {
    state.activity = "백그라운드 작업 결과 대기 중"
    return false
  }
  state.terminal = idle.outcome
  if (idle.outcome !== "succeeded") state.activity = idle.error?.message ?? "작업이 중단되었습니다."
  return true
}

/** Wait for execution to settle, then read authoritative messages even on servers that do not retain event payloads. */
export async function waitForReport(connect: () => Promise<OpenCodeClient>, sessionID: string, run: Run) {
  const deadline = AbortSignal.timeout(Math.max(1, run.nextReport - Date.now()))
  do {
    try {
      const client = await connect()
      if (!deadline.aborted) {
        try {
          await client.experimental.session.wait({ sessionID }, { signal: deadline })
        } catch (error) {
          if (!deadline.aborted) throw error
        }
      }
      // The wait's deadline is also when we need the latest progress. Give the snapshot its own request timeout.
      if (await readProgress(client, sessionID, run)) return true
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        run.progress.terminal = "failed"
        run.progress.activity = "연결된 scode 세션을 찾을 수 없습니다."
        return true
      }
      run.progress.activity = `scode에 다시 연결 중: ${errorMessage(error)}`
    }
    // `wait` returns immediately between executions, including while a background job is still running.
    if (!deadline.aborted) await delay(1000, undefined, { signal: deadline }).catch(() => {})
  } while (!deadline.aborted)
  return false
}

export async function cancelRun(client: OpenCodeClient, sessionID: string, run: Run) {
  // A queued replacement that never entered Codex hasn't submitted anything to scode.
  if (!run.waitTurn || run.reported) return
  try {
    await client.experimental.session.stopTree({ sessionID })
  } catch (error) {
    if (!isSessionNotFoundError(error)) throw error
  }
}
