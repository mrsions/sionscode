import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import type { JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"

export function RowActions(props: {
  trigger: (el: HTMLButtonElement) => void
  name: string
  disabled?: boolean
  rename: () => void
  children: JSX.Element
}) {
  const language = useLanguage()
  // Transfer focus only after the closing menu releases its focus trap.
  let renameOnClose = false

  return (
    <Menu placement="bottom-end" gutter={4}>
      <Menu.Trigger
        ref={props.trigger}
        as={IconButton}
        variant="ghost-muted"
        size="large"
        icon={<Icon name="outline-dots" />}
        aria-label={language.t("dialog.provider.accounts.options", { account: props.name })}
        disabled={props.disabled}
      />
      <Menu.Portal>
        <Menu.Content
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            if (!renameOnClose) return
            renameOnClose = false
            event.preventDefault()
            props.rename()
          }}
        >
          <Menu.Item
            onSelect={() => {
              renameOnClose = true
            }}
          >
            {language.t("common.rename")}
          </Menu.Item>
          {props.children}
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}
