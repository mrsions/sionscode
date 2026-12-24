import { Contract } from "@opencode/plugin/gui"

/** Builds a detached, static document using the same workers as the virtualized previews. */
export const OfficeDocument = Contract.define<
  {
    render(kind: "document" | "spreadsheet", bytes: Uint8Array, signal: AbortSignal): Promise<HTMLElement>
  },
  "microsoft-office.document"
>("microsoft-office.document")
