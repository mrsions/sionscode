import { Show } from "solid-js"
import { prefersReducedMotion } from "@opencode/ui/motion"
import { useLanguage } from "@/runtime/i18n/language"

export function JumpToLatest(props: {
  placement: "header" | "floating"
  visible: boolean
  inset: number
  resume: (behavior?: ScrollBehavior) => void
  focusComposer: () => void
}) {
  const language = useLanguage()
  const header = props.placement === "header"

  const button = (
    <button
      type="button"
      aria-label={language.t("session.messages.jumpToLatest")}
      class="pointer-events-auto flex items-center justify-center rounded-lg border-none cursor-pointer text-v2-text-text-base"
      classList={{
        "w-11 h-9 md:h-11 shrink-0 focus-visible:-outline-offset-2 hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed":
          header,
        "w-8 h-7 px-2 py-1.5 backdrop-blur-[2px] hover:bg-[linear-gradient(var(--v2-overlay-simple-overlay-hover),var(--v2-overlay-simple-overlay-hover))] active:bg-[linear-gradient(var(--v2-overlay-simple-overlay-pressed),var(--v2-overlay-simple-overlay-pressed))]":
          !header,
      }}
      style={
        header
          ? undefined
          : {
              "background-color": "color-mix(in srgb, var(--v2-background-bg-base) 92%, transparent)",
              "box-shadow": "var(--v2-elevation-raised), 0px 2px 8px var(--v2-background-bg-base)",
            }
      }
      onMouseDown={(event) => {
        // Keep the draft focused so the keyboard stays open and the reply fits above it.
        if (header) event.preventDefault()
      }}
      onClick={(event) => {
        if (event.detail === 0) props.focusComposer()

        props.resume(header ? undefined : prefersReducedMotion() ? "auto" : "smooth")
      }}
    >
      <svg width={header ? 20 : 16} height={header ? 20 : 16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d={header ? "M4 7L8 11L12 7M8 11V2M3 14H13" : "M12.3333 8.66665L8 13L3.66667 8.66665M8 12.6667V2.83332"}
          stroke="currentColor"
          stroke-linecap="square"
        />
      </svg>
    </button>
  )

  if (header) return <Show when={props.visible}>{button}</Show>

  return (
    <div
      class="absolute left-1/2 -translate-x-1/2 z-[60] pointer-events-none transition-[opacity,translate]"
      classList={{
        "opacity-100 translate-y-0 duration-150 ease-[cubic-bezier(.2,.8,.2,1)]": props.visible,
        "opacity-0 translate-y-1 motion-reduce:translate-y-0 duration-[110ms] ease-[cubic-bezier(.4,0,1,1)]":
          !props.visible,
      }}
      style={{ bottom: `${props.inset + 32}px` }}
      inert={!props.visible}
    >
      {button}
    </div>
  )
}
