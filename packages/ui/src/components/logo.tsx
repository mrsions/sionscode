import { For, Show, type ComponentProps } from "solid-js"
import badge from "../assets/favicon/favicon.svg"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <image href={badge} width="36" height="36" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <image href={badge} width="36" height="36" />
    </svg>
  )
}

// Plain uppercase outlines share the badge's 36×36 grid.
const glyphs = {
  S: "M31 3L28 9Q23 6 18 6Q10 6 10 10Q10 13 18 14Q33 16 33 25Q33 36 17 36Q8 36 2 32L5 26Q11 30 17 30Q26 30 26 25Q26 22 17 21Q3 19 3 10Q3 0 18 0Q26 0 31 3Z",
  I: "M8 0H28V6H21.5V30H28V36H8V30H14.5V6H8Z",
  O: "M18 0C8 0 3 6 3 18S8 36 18 36S33 30 33 18S28 0 18 0ZM18 7C24 7 26 11 26 18S24 29 18 29S10 25 10 18S12 7 18 7Z",
  N: "M4 36V0H11L25 23V0H32V36H25L11 13V36Z",
  C: "M32 4L28 10Q24 7 19 7Q10 7 10 18T19 29Q24 29 28 26L32 32Q27 36 19 36Q3 36 3 18T19 0Q27 0 32 4Z",
  D: "M4 0H17Q33 0 33 18T17 36H4ZM11 7V29H17Q26 29 26 18T17 7Z",
  E: "M5 0H31V7H12V14.5H29V21.5H12V29H31V36H5Z",
} as const

export const LogoColors = { base: "#30C3CA", diagonal: "#12AAB3", shadow: "#0A5B67", letter: "#FFFFFF" } as const

const letters = ["S", "I", "O", "N", "S", "C", "O", "D", "E"] as const

// The white S spans y=8..28 inside its 36-unit badge. Match that height and
// tighten the text spacing without enlarging the badge in the existing viewBox.
const textScale = 20 / 36

const inset = (letters.length * 30 - 6 - (30 + ((letters.length - 1) * 30 - 6) * textScale)) / 2

export const LogoLetters = letters.map((letter, index) => {
  const scale = index === 0 ? 1 : textScale
  const x = index === 0 ? inset : inset + 30 + (index - 1) * 30 * scale

  return {
    cx: x + 12 * scale,
    x,
    y: 9 + 12 * (1 - scale),
    scale: (2 / 3) * scale,
    badge: index === 0,
    stem: index === 0 ? "M12 8H30L25 13H13V15.5H24.5L29 20V23L24.5 28H6L10.5 23H23V20.5H10.5L7 17V13Z" : glyphs[letter],
    shadow: index === 0 ? "M7 13V17L13 23H10.5L6 28L14 36H36V14L30 8H12Z" : "",
  }
})

export const LogoLayout = { width: LogoLetters.length * 30 - 6, height: 42 } as const

export const LogoViewBox = `0 0 ${LogoLayout.width} ${LogoLayout.height}`

export function LogoLetter(props: { letter: (typeof LogoLetters)[number] }) {
  return (
    <g
      data-component="logo-letter"
      transform={`translate(${props.letter.x} ${props.letter.y}) scale(${props.letter.scale})`}
    >
      <Show when={props.letter.badge}>
        <path d="M0 0H36V36H0Z" fill={LogoColors.base} />
        <path d="M36 0V36H0Z" fill={LogoColors.diagonal} />
        <path d={props.letter.shadow} fill={LogoColors.shadow} />
      </Show>
      <path
        d={props.letter.stem}
        fill={props.letter.badge ? LogoColors.letter : "var(--v2-text-text-base)"}
        fill-rule="evenodd"
      />
    </g>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={LogoViewBox}
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <For each={LogoLetters}>{(letter) => <LogoLetter letter={letter} />}</For>
    </svg>
  )
}
