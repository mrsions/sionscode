import { createContext, useContext } from "solid-js"

export const webInteractions = ["linkTooltips", "linkMenu", "mediaGallery", "diagramActions", "sessionDrag"] as const

export const conversationInteractions = [
  "mobileFind",
  "mobileFileSearch",
  "mobileFileRecovery",
  "documentExport",
  "mobilePaletteActions",
  "sessionMove",
  "sessionFolder",
  "terminalTheme",
] as const

export type WebInteraction = (typeof webInteractions)[number] | (typeof conversationInteractions)[number]

export const WebInteractionsContext = createContext<(key: WebInteraction) => boolean>(() => false)

export const useWebInteractions = () => useContext(WebInteractionsContext)
