import { expect, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@opencode/util/encode"

// An accessible name can still be complete when the end of the visible label is clipped.
export async function expectLabelEndVisible(label: Locator) {
  await expect
    .poll(() =>
      label.evaluate((el) => {
        const range = document.createRange()
        const tree = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        let last: Node | undefined

        while (tree.nextNode()) {
          if (tree.currentNode.textContent?.trim()) last = tree.currentNode
        }

        if (!last) return false

        range.selectNodeContents(last)
        const text = range.getBoundingClientRect()

        for (let node = last.parentElement; node; node = node.parentElement) {
          if (getComputedStyle(node).overflowX === "visible") continue

          const box = node.getBoundingClientRect()

          if (text.right > box.right + 1 || text.left < box.left - 1) return false
        }

        return true
      }),
    )
    .toBe(true)
}

/** Opens the side panel's "Open file" launcher tab from the strip's + menu. */
export async function openFileLauncher(panel: Locator) {
  await panel.getByRole("button", { name: "Add tab", exact: true }).click()
  await panel
    .page()
    .getByRole("menuitem", { name: /^Open file/ })
    .click()
}

/** Opens the file browser with its shortcut: it reuses the selected launcher, else opens another. */
export async function browseFiles(page: Page) {
  await page.keyboard.press("Control+Alt+P")
}

/** Opens the Review tab from the launcher an empty side panel lists. */
export async function openReviewLauncher(panel: Locator) {
  await panel.getByRole("button", { name: /^Review/ }).click()
}

/** The session keys whose side strips the stored layout holds, in stored order, once the app has saved them. */
export function storedStrips(page: Page) {
  return page.evaluate((): string[] => {
    const layout: { sessionTabs?: Record<string, { all: string[] }> } = JSON.parse(localStorage.getItem("opencode.global.dat:layout") ?? "{}")

    return Object.keys(layout.sessionTabs ?? {})
  })
}

/** Storage that restores the Review tab, selected, in each session's side strip, as the app writes it. */
export function reviewTabs(directory: string, ...sessions: string[]) {
  return {
    "opencode.global.dat:layout": {
      sessionTabs: Object.fromEntries(
        sessions.map((id) => [
          `local\u0000${base64Encode(directory)}/${id}`,
          { all: ["review:changes"], active: "review:changes" },
        ]),
      ),
    },
  }
}
