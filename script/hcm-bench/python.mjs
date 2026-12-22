// One public HumanEval check per process. No shell, network, package installer or host Python.
import { constants, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"

if (!process.permission || process.permission.has("child") || process.permission.has("fs.write")) {
  throw Error("Use grade.mjs to start the restricted evaluator")
}
const { loadPyodide } = await import(pathToFileURL(resolve("node_modules/pyodide/pyodide.mjs")))
// Emscripten's NODEFS asks for fs constants via the private process.binding API,
// which --permission blocks. Supply only those public constants during startup.
const original = process.binding
process.binding = (key) => {
  if (key === "constants") return { fs: constants }
  throw Error("Native module access disabled")
}
const py = await loadPyodide({ jsglobals: Object.create(null), stdout() {}, stderr() {} })
process.binding = original
const { prompt, test, entry_point, completion } = JSON.parse(readFileSync(0, "utf8"))
// Same assembly as human_eval/execution.py. No indentation repair or extra feedback.
const source = prompt + completion + "\n" + test + "\ncheck(" + entry_point + ")"
try {
  py.globals.set("source", source)
  py.runPython("exec(source, {})")
  process.stdout.write("passed")
} catch (err) {
  if (err.name !== "PythonError") throw err
  process.stdout.write(err.type || "PythonError")
}
