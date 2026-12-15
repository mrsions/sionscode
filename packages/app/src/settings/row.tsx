import type { Component, JSX } from "solid-js"
import "@/settings/settings.css"

export interface SettingsRowProps {
  title: string | JSX.Element
  labelledBy?: string
  description: string | JSX.Element
  children: JSX.Element
  footer?: JSX.Element
  align?: "start"
  nested?: "parent" | "child"
  disabled?: boolean
}

export const SettingsRow: Component<SettingsRowProps> = (props) => {
  return (
    <div
      data-component="settings-row"
      role={props.labelledBy ? "group" : undefined}
      aria-labelledby={props.labelledBy}
      data-align={props.align}
      data-nested={props.nested}
      data-disabled={props.disabled ? "" : undefined}
    >
      <div data-slot="settings-row-copy">
        <div data-slot="settings-row-title">{props.title}</div>
        <div data-slot="settings-row-description">{props.description}</div>
      </div>
      <div data-slot="settings-row-control">{props.children}</div>
      {props.footer}
    </div>
  )
}
