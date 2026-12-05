import { For, type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 16 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-logo-mark-shadow" d="M12 16H4V8H12V16Z" fill="var(--icon-weak-base)" />
      <path data-slot="logo-logo-mark-o" d="M12 4H4V16H12V4ZM16 20H0V0H16V20Z" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 80 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M60 80H20V40H60V80Z" fill="var(--icon-base)" />
      <path d="M60 20H20V80H60V20ZM80 100H0V0H80V100Z" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const LogoLetters = [
  {
    cx: 12,
    weak: "M0 24H18V30H0V24Z",
    fill: "var(--icon-base)",
    stem: "M24 6H0V24H18V30H0V36H24V18H6V12H24V6Z",
  },
  {
    cx: 42,
    weak: "",
    fill: "var(--icon-base)",
    stem: "M45 6H39V0H45V6ZM45 30H48V36H36V30H39V18H36V12H45V30Z",
  },
  {
    cx: 72,
    weak: "M78 30H66V18H78V30Z",
    fill: "var(--icon-strong-base)",
    stem: "M78 12H66V30H78V12ZM84 36H60V6H84V36Z",
  },
  {
    cx: 102,
    weak: "M108 36H96V18H108V36Z",
    fill: "var(--icon-strong-base)",
    stem: "M108 12H96V36H90V6H108V12ZM114 36H108V12H114V36Z",
  },
  {
    cx: 132,
    weak: "M120 24H138V30H120V24Z",
    fill: "var(--icon-strong-base)",
    stem: "M144 6H120V24H138V30H120V36H144V18H126V12H144V6Z",
  },
] as const

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 144 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <For each={LogoLetters}>
        {(letter) => (
          <g>
            <path d={letter.weak} fill="var(--icon-weak-base)" />
            <path d={letter.stem} fill={letter.fill} />
          </g>
        )}
      </For>
    </svg>
  )
}
