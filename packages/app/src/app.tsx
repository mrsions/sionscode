import "@/index.css"
import { Schema } from "effect"
import { WebSettingsProfileSync } from "@/settings/profiles/provider"
import { useWebSettingsProfiles } from "@/settings/profiles/state"
import { VoiceProvider } from "@/voice/context"
import { VoiceOverlay } from "@/voice/composer"
import { DialogProvider } from "@opencode/ui/context/dialog"
import { FileComponentProvider } from "@opencode/ui/context/file"
import { installFocusRescue } from "@opencode/ui/context/focus-rescue"
import { Font } from "@opencode/ui/font"
import { ThemeProvider } from "@opencode/ui/theme/context"
import { MetaProvider, Title } from "@solidjs/meta"
import { type BaseRouterProps, Router } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import {
  type Component,
  createRenderEffect,
  ErrorBoundary,
  type JSX,
  onCleanup,
  onMount,
  type ParentProps,
} from "solid-js"
import { Dynamic } from "solid-js/web"
import { CommandProvider } from "@/shell/commands/command"
import { DesktopCommands } from "@/shell/commands/desktop"
import { KeySequenceHint } from "@/shell/commands/key-sequence"
import { ProjectIconsProvider } from "@/shell/layout/project-icons"
import { GlobalProvider } from "@/runtime/server/runtime"
import { SessionTitleRegeneratorProvider } from "@/session/commands/regenerate-title"
import { LanguageProvider, UiI18nBridge, type Locale } from "@/runtime/i18n/language"
import { ServerConnection, ServersProvider } from "@/runtime/server/registry"
import { WebInteractionsContext } from "@/settings/web-interactions"
import { MediaGalleryContext } from "@opencode/ui/context/media-gallery"
import { DiagramActionsContext } from "@opencode/session-ui/context/diagram-actions"
import { WebLinkActions } from "@/runtime/platform/web-link-actions"
import { SettingsProvider, useSettings } from "@/settings/model"
import { TabsProvider } from "@/shell/tabs/tabs"
import { ErrorPage } from "@/shell/errors/error"
import { AppRoutes, File, preloadRoute } from "@/shell/routes/routes"
import { PluginRoot } from "@/runtime/plugin/root"
import { baseRouter } from "@/runtime/platform/base-path-router"

export { preloadRoute }

function QueryProvider(props: ParentProps) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
        refetchOnMount: false,
      },
    },
  })

  return <QueryClientProvider client={client}>{props.children}</QueryClientProvider>
}

function WebInteractions(props: ParentProps) {
  const enabled = useSettings().general.webInteraction

  return (
    <WebInteractionsContext.Provider value={enabled}>
      <MediaGalleryContext.Provider value={() => enabled("mediaGallery")}>
        <DiagramActionsContext.Provider value={() => enabled("diagramActions")}>
          <WebLinkActions />
          {props.children}
        </DiagramActionsContext.Provider>
      </MediaGalleryContext.Provider>
    </WebInteractionsContext.Provider>
  )
}

function BodyTypography() {
  createRenderEffect(() => {
    if (typeof document === "undefined") return
    document.body.classList.remove("text-12-regular")
    document.body.classList.add("font-(family-name:--font-family-text)", "text-[13px]", "font-[440]")
  })

  return null
}

// Prod crashes reach Sentry only when someone clicks Report; other channels send them as they happen.
// Builds that set no channel, such as the web app's, count as prod.
const CAPTURES_CRASHES = ["local", "dev", "beta"].includes(import.meta.env.VITE_OPENCODE_CHANNEL ?? "")

export function AppBaseProviders(
  props: ParentProps<{
    locale?: Locale
    onNativeTranslations?: Parameters<typeof LanguageProvider>[0]["onNativeTranslations"]
    onThemeApplied?: (mode: "light" | "dark", scheme: "system" | "light" | "dark") => void
  }>,
) {
  const profiles = useWebSettingsProfiles()
  const scheme = Schema.Literals(["system", "light", "dark"])
  onMount(() => onCleanup(installFocusRescue()))

  return (
    <MetaProvider>
      <Title>scode</Title>
      <Font />
      <ThemeProvider
        preferences={
          profiles && {
            theme: () => profiles.read("theme", Schema.String),
            scheme: () => profiles.read("scheme", scheme),
            setTheme: (id) => profiles.edit("theme", id),
            setScheme: (value) => profiles.edit("scheme", value),
          }
        }
        onThemeApplied={(mode, scheme) => props.onThemeApplied?.(mode, scheme)}
      >
        <LanguageProvider locale={props.locale} onNativeTranslations={props.onNativeTranslations}>
          <UiI18nBridge>
            <ErrorBoundary
              fallback={(error) => {
                if (CAPTURES_CRASHES)
                  void import("@sentry/solid").then(({ captureException }) => captureException(error))

                return <ErrorPage error={error} />
              }}
            >
              <QueryProvider>
                <DialogProvider>
                  <PluginRoot>
                    <FileComponentProvider component={File}>{props.children}</FileComponentProvider>
                  </PluginRoot>
                </DialogProvider>
              </QueryProvider>
            </ErrorBoundary>
          </UiI18nBridge>
        </LanguageProvider>
      </ThemeProvider>
    </MetaProvider>
  )
}

export function AppInterface(props: {
  children?: JSX.Element
  canonicalLocalServer?: ServerConnection.Key
  servers?: Array<ServerConnection.Any>
  router?: Component<BaseRouterProps>
}) {
  // The visual layout lives in the router root so it remains mounted across
  // route changes. Draft and session routes override only their server-bound data
  // providers beneath it.
  const Root = (rootProps: ParentProps) => (
    <TabsProvider>
      <GlobalProvider>
        <WebSettingsProfileSync>
          <SessionTitleRegeneratorProvider>
            <ProjectIconsProvider>
              <BodyTypography />
              <CommandProvider>
                <DesktopCommands />
                <VoiceProvider>
                  <WebInteractions>
                    {props.children}
                    {rootProps.children}
                  </WebInteractions>
                  <VoiceOverlay />
                </VoiceProvider>
                <KeySequenceHint />
              </CommandProvider>
            </ProjectIconsProvider>
          </SessionTitleRegeneratorProvider>
        </WebSettingsProfileSync>
      </GlobalProvider>
    </TabsProvider>
  )

  return (
    <ServersProvider canonicalLocalServer={props.canonicalLocalServer} servers={props.servers}>
      <SettingsProvider>
        <Dynamic component={props.router ?? baseRouter ?? Router} root={Root}>
          <AppRoutes />
        </Dynamic>
      </SettingsProvider>
    </ServersProvider>
  )
}
