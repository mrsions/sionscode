import { $ } from "bun"

const [script, ...args] = process.argv.slice(2)
const cli = Bun.which("sions")
if (!cli) {
  console.error("Install the sions CLI with npm install -g @sions/code.")
  process.exit(1)
}

const server = (await $`${cli} service status`.text()).trim()
if (server === "stopped") {
  console.error("Start the background server with sions service start.")
  process.exit(1)
}

const password = (await $`${cli} service get password`.text()).replace(/\r?\n$/, "")
const child = Bun.spawn([process.execPath, "run", script, ...args, "--server", server], {
  env: { ...process.env, OPENCODE_TUI_CHANNEL: "sions", OPENCODE_PASSWORD: password },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
})
process.exit(await child.exited)
