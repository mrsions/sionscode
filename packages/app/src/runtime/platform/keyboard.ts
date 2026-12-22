import { openGesture } from "@opencode/ui/context/overlay-focus"
import { onCleanup, onMount } from "solid-js"
import { usePlatform } from "./platform"

// Even a single frame of focus can open the software keyboard before a drawer restores focus.
// Read the gesture at navigation time, before lazy loading or waiting for the draft.
export function useRouteAutofocus() {
  const platform = usePlatform()

  return () =>
    platform.platform === "desktop" ||
    !window.matchMedia("(hover: none) and (pointer: coarse)").matches ||
    openGesture() === "keyboard"
}

export function KeyboardInsets() {
  onMount(() => {
    const viewport = window.visualViewport

    if (!viewport) return
    const root = document.documentElement

    const clearViewport = () => {
      root.style.removeProperty("--keyboard-viewport-height")
      root.style.removeProperty("--keyboard-viewport-top")
    }

    // A tap blurs the editor before click. Keep the keyboard geometry until the
    // viewport expands, or the control under the finger moves before activation.
    let keyboard = false

    const sync = () => {
      const active = document.activeElement

      const editing =
        active instanceof HTMLElement &&
        (active.isContentEditable || active.matches("input:not([readonly]), textarea:not([readonly])"))

      // iOS retains the home-indicator inset above its keyboard. Ignore pinch zoom
      // and small viewport changes from browser chrome, not just editor focus.
      keyboard = (editing || keyboard) && root.clientHeight - viewport.height * viewport.scale > 100

      if (keyboard) root.style.setProperty("--safe-area-inset-bottom", "0px")
      else root.style.removeProperty("--safe-area-inset-bottom")

      if (keyboard && viewport.scale === 1) {
        root.style.setProperty("--keyboard-viewport-height", `${viewport.height}px`)
        root.style.setProperty("--keyboard-viewport-top", `${viewport.offsetTop}px`)
      } else {
        clearViewport()
      }
    }

    sync()
    viewport.addEventListener("resize", sync)
    viewport.addEventListener("scroll", sync)
    window.addEventListener("resize", sync)
    document.addEventListener("focusin", sync)
    document.addEventListener("focusout", sync)
    onCleanup(() => {
      viewport.removeEventListener("resize", sync)
      viewport.removeEventListener("scroll", sync)
      window.removeEventListener("resize", sync)
      document.removeEventListener("focusin", sync)
      document.removeEventListener("focusout", sync)
      root.style.removeProperty("--safe-area-inset-bottom")
      clearViewport()
    })
  })

  return null
}
