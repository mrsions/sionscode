import { createContext, useContext } from "solid-js"

/** Whether previews offer scroll/pinch zoom and mixed-media gallery navigation. */
export const MediaGalleryContext = createContext<() => boolean>(() => true)

export const useMediaGallery = () => useContext(MediaGalleryContext)
