import { CliNode } from "@opencode/sdk/internal/cli/node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { Runtime } from "../../framework/runtime"
import { errorMessage } from "../../util/error"
import { OPENCODE_CHANNEL } from "../../version"
import { Commands } from "../commands"

const messages = {
  en: {
    disabled:
      "Enable “Import profiles and conversations” in Settings → Feature preferences or set OPENCODE_FLAGS=profile_import.",
    preview: "Preview (no files moved)",
    done: "Migration complete",
    empty: "No legacy profiles to migrate.",
    backup: "Originals and conflicts",
    failed: "Migration interrupted. Resolve the error and run scode migration again.",
  },
  ko: {
    disabled: "설정 → 기능 환경 설정에서 ‘프로필 및 대화 가져오기’를 켜거나 OPENCODE_FLAGS=profile_import를 설정하세요.",
    preview: "이전 미리보기 (파일 이동 없음)",
    done: "이전 완료",
    empty: "이전할 구버전 프로필이 없습니다.",
    backup: "원본 및 충돌 파일",
    failed: "이전을 중단했습니다. 문제를 해결한 뒤 scode migration을 다시 실행하세요.",
  },
}

export default Runtime.handler(
  Commands.commands.migration,
  Effect.fn("cli.migration")(function* ({ dryRun }) {
    const global = yield* Global.Service
    const text = Intl.DateTimeFormat().resolvedOptions().locale.startsWith("ko") ? messages.ko : messages.en
    if (!(yield* CliNode.profileImportEnabled({ config: global.config, channel: OPENCODE_CHANNEL })))
      return yield* Effect.fail(new Error(text.disabled))

    const { migrate } = yield* Effect.promise(() => import("../../import/migration"))
    const result = yield* Effect.tryPromise({
      try: () => migrate(global, dryRun),
      catch: (cause) => new Error(`${text.failed}\n${errorMessage(cause)}`),
    })
    if (!result.roots.length) {
      process.stdout.write(`${text.empty}\n`)
      return
    }
    process.stdout.write(`${dryRun ? text.preview : text.done}\n`)
    for (const root of result.roots) process.stdout.write(`  ${root.from} → ${root.to}\n`)
    for (const file of result.databases) process.stdout.write(`  ${file} → ${result.destination}\n`)
    for (const folder of result.backups) process.stdout.write(`${text.backup}: ${folder}\n`)
  }),
)
