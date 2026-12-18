import { createContext, useContext } from "solid-js"

export const webInteractions = ["linkTooltips", "linkMenu", "mediaGallery", "sessionDrag"] as const

export type WebInteraction = (typeof webInteractions)[number] | "mobileFind" | "sessionMove"

export const WebInteractionsContext = createContext<(key: WebInteraction) => boolean>(() => false)

export const useWebInteractions = () => useContext(WebInteractionsContext)
