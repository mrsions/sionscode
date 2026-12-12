/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Logo } from "../../src/component/logo"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { emptyThemeSource } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test.each([20, 80])("renders the leading S in the %i-column wordmark", async (width) => {
  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig()}>
        <ThemeProvider mode="dark" source={emptyThemeSource}>
          <Logo />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width, height: 24 },
  )
  try {
    await app.renderOnce()
    const rows = app.captureCharFrame().split("\n")
    const first = width < 24 ? 0 : 1
    expect(rows.slice(first, first + 3).map((row) => row.slice(0, 4))).toEqual(["█▀▀▀", "▀▀▀█", "▀▀▀▀"])
  } finally {
    app.renderer.destroy()
  }
})
