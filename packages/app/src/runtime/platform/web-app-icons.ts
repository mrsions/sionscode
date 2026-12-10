export const WEB_APP_ICONS = ["classic", "terminal", "orbit", "sunrise", "prism"] as const

export type WebAppIcon = (typeof WEB_APP_ICONS)[number]

// The classic tab icon is shared; its install icons keep the build channel's branding.
export function webAppIconAssets(icon: WebAppIcon, channel: string | undefined) {
  const classic = icon === "classic"
  const selected = channel === "beta" || channel === "prod" ? channel : "dev"
  const set = classic ? selected : icon
  const directory = `icons/${set}`

  return {
    set,
    favicon: classic ? "favicon.ico?v=sions" : `${directory}/favicon.png`,
    faviconType: classic ? "image/x-icon" : "image/png",
    appleTouch: `${directory}/apple-touch-icon.png`,
    manifest: classic ? "site.webmanifest" : `${directory}/site.webmanifest`,
  }
}
