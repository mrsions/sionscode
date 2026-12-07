import path from "node:path"
import os from "node:os"

if (process.platform !== "win32") {
  console.error("setup-dev currently supports Windows only")
  process.exit(1)
}

const bin = path.join(os.homedir(), ".cmdbin")
if (!process.env.PATH?.split(path.delimiter).some((entry) => path.resolve(entry).toLowerCase() === bin.toLowerCase())) {
  console.error(`Add ${bin} to PATH, then run bun run setup-dev again`)
  process.exit(1)
}

const bun = Bun.which("bun") ?? process.execPath
const source = path.resolve(import.meta.dir, "../packages/cli/dev/direct.ts")
const cli = path.dirname(path.dirname(source))

const script = [
  "@echo off",
  "setlocal",
  'set "SIONS_PROFILE=1"',
  'set "SIONS_DEV_CWD=%CD%"',
  `"${bun}" --cwd "${cli}" "${source}" %*`,
  "exit /b %errorlevel%",
  "",
].join("\r\n")
for (const name of ["scode.cmd", "sions.cmd"]) {
  const launcher = path.join(bin, name)
  await Bun.write(launcher, script)
  console.log(`${launcher} now runs ${source} directly`)
}
