import { dlopen } from "bun:ffi"
import { readSync, realpathSync, writeFileSync, writeSync } from "node:fs"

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
const kernel = dlopen("kernel32.dll", {
  GetStdHandle: { args: ["i32"], returns: "ptr" },
  GetFileType: { args: ["ptr"], returns: "u32" },
})
const stdio = [-10, -11, -12].map((id) => kernel.symbols.GetFileType(kernel.symbols.GetStdHandle(id)))
kernel.close()
trace(`handles stdin=${stdio[0]} stdout=${stdio[1]} stderr=${stdio[2]}`)
writeFileSync(
  process.env.SCODE_TEST_REPORT!,
  JSON.stringify({
    argv: process.argv.slice(2),
    cwd: realpathSync.native(process.cwd()),
    profile: process.env.SIONS_PROFILE,
    stdio,
    stdinEOF: readSync(0, Buffer.alloc(1), 0, 1, null) === 0,
  }),
)
process.stdout.write(process.env.SCODE_TEST_VALUE!)
process.exit(17)
