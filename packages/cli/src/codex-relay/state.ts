import { SessionID } from "@opencode/schema/session-id"
import { Flock } from "@opencode/util/flock"
import { Schema } from "effect"
import path from "node:path"
import { readJson, writeJson } from "./files"

export const Progress = Schema.Struct({
  activity: Schema.mutableKey(Schema.String),
  text: Schema.mutableKey(Schema.String),
  terminal: Schema.mutableKey(Schema.optional(Schema.Literals(["succeeded", "failed", "interrupted"]))),
})
export type Progress = typeof Progress.Type

const Run = Schema.Struct({
  sourceTurn: Schema.String,
  waitTurn: Schema.mutableKey(Schema.optional(Schema.String)),
  messageID: Schema.String,
  model: Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) }),
  prompt: Schema.mutableKey(Schema.optional(Schema.String)),
  started: Schema.mutableKey(Schema.Number),
  nextReport: Schema.mutableKey(Schema.Number),
  progress: Schema.mutableKey(Progress),
  reported: Schema.mutableKey(Schema.optional(Schema.Boolean)),
})
export type Run = typeof Run.Type

const Thread = Schema.Struct({
  sessionID: SessionID,
  lastTurn: Schema.mutableKey(Schema.optional(Schema.String)),
  run: Schema.mutableKey(Schema.optional(Run)),
})
export type Thread = typeof Thread.Type

export function threadStore(directory: string, id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw new Error("올바르지 않은 Codex 스레드 ID입니다.")
  const file = path.join(directory, `${id}.json`)
  const read = async () => {
    const data = await readJson(file)
    return data === undefined ? undefined : Schema.decodeUnknownSync(Thread)(data)
  }
  return {
    read,
    change: <T>(update: (thread: Thread, save: () => Promise<void>) => Promise<T>) =>
      Flock.withLock(
        id,
        async () => {
          const thread = (await read()) ?? { sessionID: SessionID.create() }
          return update(thread, () => writeJson(file, thread))
        },
        { dir: path.join(directory, "locks") },
      ),
  }
}
