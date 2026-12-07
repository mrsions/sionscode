import { createEffect, For, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { prefersReducedMotion } from "@opencode/ui/motion"
import { LogoLetter, LogoLetters, LogoViewBox } from "@opencode/ui/logo"

const target = LogoLetters.map((_, index) => index)

const randomLetter = () => 1 + Math.floor(Math.random() * (target.length - 1))

export function AnimatedWordmark(props: { active: boolean }) {
  const [state, setState] = createStore({ letters: [...target] })
  const timers = new Set<ReturnType<typeof setTimeout>>()

  createEffect(
    on(
      () => props.active,
      (active) => {
        timers.forEach(clearTimeout)
        timers.clear()

        if (!active || prefersReducedMotion()) {
          setState("letters", [...target])

          return
        }

        const starts = target.map((letter, index) => (index === 0 ? letter : randomLetter()))
        const settles = target.map(() => 6 + Math.floor(Math.random() * 8))
        const last = Math.max(...settles)
        setState("letters", starts)

        Array.from({ length: last }, (_, index) => index + 1).forEach((tick) => {
          const timer = setTimeout(() => {
            setState(
              "letters",
              target.map((letter, index) => (index === 0 || tick >= settles[index] ? letter : randomLetter())),
            )
            timers.delete(timer)
          }, tick * 75)

          timers.add(timer)
        })
      },
    ),
  )

  onCleanup(() => timers.forEach(clearTimeout))

  return (
    <svg class="settings-about-wordmark" viewBox={LogoViewBox} aria-hidden="true">
      <For each={state.letters}>
        {(letter, index) => (
          <g transform={`translate(${LogoLetters[index()].cx - LogoLetters[letter].cx} 0)`}>
            <LogoLetter letter={LogoLetters[letter]} />
          </g>
        )}
      </For>
    </svg>
  )
}
