// Child servers may start outside the CLI directory and miss its Bun preload.
import "@opentui/solid/preload"

const cwd = process.env.SIONS_DEV_CWD
if (cwd) process.chdir(cwd)

await import("../src/index")
