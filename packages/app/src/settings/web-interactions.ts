import { createContext, useContext } from "solid-js"

export const webInteractions = [
  "linkTooltips",
  "linkMenu",
  "mediaGallery",
  "sessionDrag",
  "clearDraftsOnRestart",
] as const

export type WebInteraction = (typeof webInteractions)[number]

export const WebInteractionsContext = createContext<(key: WebInteraction) => boolean>(() => false)

export const useWebInteractions = () => useContext(WebInteractionsContext)
