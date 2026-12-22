export * as HcmTransition from "./hcm-transition.js"

import type { CodeModeCatalog } from "../codemode/catalog.js"
import type { Tool } from "../tool.js"
import type { SessionMessage } from "./message.js"

// Both receipts contain this literal. It is only a cheap storage probe, never evidence by itself.
export const receipt = {
  names: ["compress", "mcp__bili__compress", "bili_compress"],
  marker: "[Compressed ",
}

function offered(entry: CodeModeCatalog.Tool | CodeModeCatalog.Namespace): boolean {
  return entry.type === "namespace" ? entry.tools.some(offered) : receipt.names.includes(entry.name)
}

/** Do not compete with an external compressor that still owns the live context. */
export const active = (tools: Tool.Snapshot) =>
  tools.definitions.some((tool) => receipt.names.includes(tool.name)) || !!tools.codeModeCatalog?.tools.some(offered)

const billion =
  /^\[Compressed [mb]\d+[–-][mb]\d+(?:, [mb]\d+[–-][mb]\d+)* (?:→|->) [1-9]\d* block\(s\), ~\d+ tokens saved\./
const dcp = /^Compressed [1-9]\d* messages? into \[Compressed conversation section\]\./

/** A completed call can still be a refusal, no-op, or a different tool with the same name. */
export function compressed(part: SessionMessage.AssistantContent) {
  return (
    part.type === "tool" &&
    receipt.names.includes(part.name) &&
    part.state.status === "completed" &&
    part.state.content.some((item) => item.type === "text" && (billion.test(item.text) || dcp.test(item.text)))
  )
}
