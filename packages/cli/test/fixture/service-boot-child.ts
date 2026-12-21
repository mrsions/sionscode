import { realpathSync, writeFileSync, writeSync } from "node:fs"

function trace(stage: string) {
  const started = process.env.SCODE_TEST_STARTED
  if (!started) return
  writeSync(
    2,
    `[service-boot] stage=${stage} pid=${process.pid} ppid=${process.ppid} t_ms=${Date.now() - Number(started)}\n`,
  )
}

trace("child-enter")
process.on("exit", (code) => trace("child-exit code=" + code))
writeFileSync(
  process.env.SCODE_TEST_REPORT!,
  JSON.stringify({
    argv: process.argv.slice(2),
    cwd: realpathSync.native(process.cwd()),
    profile: process.env.SIONS_PROFILE,
  }),
)
process.stdout.write(process.env.SCODE_TEST_VALUE!)
process.exit(17)
