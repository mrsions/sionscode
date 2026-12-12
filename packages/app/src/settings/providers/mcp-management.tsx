import type { ExperimentalMcpRegisterInput, McpInventoryItem } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Switch } from "@opencode/ui/switch"
import { TextField } from "@opencode/ui/text-field"
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { formatServerError } from "@/runtime/server/errors"
import { ConsoleName, ConsoleReplaced } from "./console-link"

type Scope = ExperimentalMcpRegisterInput["scope"]

type Kind = McpInventoryItem["kind"]

const kinds = ["tool", "resource", "template", "prompt"] as const

const prefix = "settings.extensions.mcp"

export function useMcpManagement(scope: Scope, directory: () => string | undefined) {
  const data = useData()
  const sdk = useServerSDK()
  const location = createMemo(() => ({ directory: directory() ?? data.location.default().directory }))
  createEffect(() => {
    const ref = location()

    if (sdk.connection.status() === "connected") void data.location.flags.sync(ref).catch(() => undefined)
  })

  return {
    scope,
    location,
    flag: () => data.location.flags.list(location())?.catalog_discovery,
  }
}

type Manager = ReturnType<typeof useMcpManagement>

export function McpManagementAction(props: { manager: Manager }) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const data = useData()
  const dialog = useDialog()

  const labs = useQuery(() => {
    const location = props.manager.location()

    return {
      queryKey: [sdk.scope, "mcp-labs", location.directory],
      enabled: props.manager.flag() === false,
      queryFn: ({ signal }) => sdk.api.experimental.settings.labs({ location }, { signal }),
      retry: false,
    }
  })

  const enable = useMutation(() => ({
    mutationFn: async () => {
      const location = props.manager.location()
      const revision = labs.data?.revision

      if (!revision) return
      await sdk.api.experimental.settings.setLab({ location, key: "catalog_discovery", enabled: true, revision })
      data.location.flags.invalidate(location)
      await data.location.flags.sync(location)
    },
    onError: () => void labs.refetch(),
  }))

  function add() {
    const location = props.manager.location()
    const scope = props.manager.scope
    // Dialogs mount outside the settings server's context. Bind registration and refresh to this server.
    dialog.show(() => (
      <AddMcp
        scope={scope}
        save={async (server, config) => {
          await sdk.api.experimental.mcp.register({ location, scope, server, config })
          data.location.mcp.server.invalidate(location)
          void data.location.mcp.server.sync(location).catch(() => undefined)

          if (scope === "global" && location.directory !== data.location.default().directory) {
            data.location.mcp.server.invalidate()
            void data.location.mcp.server.sync().catch(() => undefined)
          }
        }}
      />
    ))
  }

  return (
    <Show
      when={props.manager.flag() !== undefined}
      fallback={
        <span class="text-13-regular text-v2-text-text-muted">{language.t("settings.extensions.manageConfig")}</span>
      }
    >
      <div class="flex flex-col items-end gap-1">
        <Button
          size="small"
          variant="neutral"
          disabled={
            enable.isPending ||
            (!props.manager.flag() &&
              !labs.data?.switches.some((item) => item.key === "catalog_discovery" && item.writable))
          }
          onClick={() => (props.manager.flag() ? add() : enable.mutate())}
        >
          <Icon name={props.manager.flag() ? "plus-small" : "settings-gear"} />
          {language.t(props.manager.flag() ? `${prefix}.add` : `${prefix}.enable`)}
        </Button>
        <Show when={!props.manager.flag() && labs.data}>
          {(settings) => (
            <span class="text-12-regular text-v2-text-text-muted">
              {language.t(
                settings().switches.some((item) => item.key === "catalog_discovery" && item.writable)
                  ? settings().scope === "project"
                    ? `${prefix}.enableProject`
                    : `${prefix}.enableServer`
                  : `${prefix}.override`,
              )}
            </span>
          )}
        </Show>
        <Show when={!props.manager.flag() && labs.isError}>
          <Button size="small" variant="ghost-muted" onClick={() => void labs.refetch()}>
            {language.t(`${prefix}.refresh`)}
          </Button>
        </Show>
        <Show when={enable.isError}>
          <span role="alert">{formatServerError(enable.error, language.t)}</span>
        </Show>
      </div>
    </Show>
  )
}

function AddMcp(props: {
  scope: Scope
  save: (server: string, config: ExperimentalMcpRegisterInput["config"]) => Promise<void>
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const form = createUniqueId()
  const [name, setName] = createSignal("")
  const [transport, setTransport] = createSignal<"remote" | "local">("remote")
  const [url, setUrl] = createSignal("")
  const [command, setCommand] = createSignal("")
  const [args, setArgs] = createSignal("")
  const [headers, setHeaders] = createSignal("")
  const [environment, setEnvironment] = createSignal("")

  const save = useMutation(() => ({
    mutationFn: (input: Pick<ExperimentalMcpRegisterInput, "server" | "config">) =>
      props.save(input.server, input.config),
  }))

  const validName = () =>
    /^[a-zA-Z0-9_-]+$/.test(name().trim()) && !["__proto__", "constructor", "prototype"].includes(name().trim())

  const config = createMemo((): ExperimentalMcpRegisterInput["config"] | undefined => {
    const pairs: [string, string][] = []

    for (const line of (transport() === "remote" ? headers() : environment())
      .split(/\r?\n/)
      .filter((line) => line.trim())) {
      const split = line.indexOf("=")
      const key = line.slice(0, split).trim()

      if (split < 1 || !key || pairs.some(([name]) => name === key)) return
      pairs.push([key, line.slice(split + 1).trim()])
    }

    if (transport() === "remote") {
      if (!/^https?:$/.test(URL.parse(url().trim())?.protocol ?? "")) return

      return { type: "remote", url: url().trim(), ...(pairs.length && { headers: Object.fromEntries(pairs) }) }
    }

    if (command().trim())
      return {
        type: "local",
        command: [
          command().trim(),
          ...args()
            .split(/\r?\n/)
            .filter((line) => line !== ""),
        ],
        ...(pairs.length && { environment: Object.fromEntries(pairs) }),
      }
  })

  return (
    <Dialog fit class="settings-server-dialog">
      <DialogHeader>
        <DialogTitle>{language.t(`${prefix}.add`)}</DialogTitle>
      </DialogHeader>
      <DialogBody class="px-4 py-3">
        <form
          id={form}
          class="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            const value = config()

            if (validName() && value && !save.isPending)
              save.mutate({ server: name().trim(), config: value }, { onSuccess: () => dialog.close() })
          }}
        >
          <p class="text-13-regular text-v2-text-text-muted">
            {language.t(`settings.configuration.scope.${props.scope}`)}
          </p>
          <TextField
            label={language.t(`${prefix}.name`)}
            description={language.t(`${prefix}.nameHint`)}
            value={name()}
            onChange={setName}
            disabled={save.isPending}
          />
          <label class="configuration-scope">
            {language.t(`${prefix}.transport`)}
            <select
              value={transport()}
              disabled={save.isPending}
              onChange={(event) => setTransport(event.currentTarget.value === "local" ? "local" : "remote")}
            >
              <option value="remote">{language.t(`${prefix}.remote`)}</option>
              <option value="local">{language.t(`${prefix}.local`)}</option>
            </select>
          </label>
          <Show
            when={transport() === "remote"}
            fallback={
              <>
                <TextField
                  label={language.t(`${prefix}.command`)}
                  placeholder="npx"
                  value={command()}
                  onChange={setCommand}
                  disabled={save.isPending}
                />
                <TextField
                  multiline
                  label={language.t(`${prefix}.args`)}
                  value={args()}
                  onChange={setArgs}
                  disabled={save.isPending}
                />
              </>
            }
          >
            <TextField
              label={language.t(`${prefix}.url`)}
              placeholder="https://example.org/mcp"
              value={url()}
              onChange={setUrl}
              disabled={save.isPending}
            />
          </Show>
          <details class="mcp-manager-advanced">
            <summary>{language.t(transport() === "remote" ? `${prefix}.headers` : `${prefix}.env`)}</summary>
            <TextField
              multiline
              label={language.t(`${prefix}.pairs`)}
              value={transport() === "remote" ? headers() : environment()}
              onChange={(value) => (transport() === "remote" ? setHeaders(value) : setEnvironment(value))}
              disabled={save.isPending}
            />
          </details>
          <Show when={save.isError}>
            <p role="alert">{formatServerError(save.error, language.t)}</p>
          </Show>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost-muted" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button form={form} type="submit" variant="submit" disabled={!validName() || !config() || save.isPending}>
          {language.t(`${prefix}.add`)}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}

export function McpServerRow(props: {
  manager: Manager
  name: string
  status: string
  console?: string
  replaces?: string
  children: JSX.Element
}) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)
  const panel = createUniqueId()

  const dot = () => (
    <span class="settings-mcp-status">
      <span class="mcp-status-dot" data-status={props.status} aria-hidden="true" />
    </span>
  )

  const name = () => <bdi class="settings-extension-name truncate">{props.name}</bdi>

  return (
    <div class="mcp-manager-server">
      <div class="settings-extension-row settings-mcp-row" data-status={props.status}>
        <div class="settings-extension-lead">
          <Show
            when={props.manager.flag()}
            fallback={
              <>
                {dot()}
                <Show when={!props.console}>{name()}</Show>
              </>
            }
          >
            <button
              class="mcp-manager-disclosure"
              type="button"
              aria-expanded={open()}
              aria-controls={panel}
              aria-label={language.t(`${prefix}.items`, { name: props.name })}
              onClick={() => setOpen((value) => !value)}
            >
              <Icon name="fill-triangle-down" class="mcp-manager-chevron" />
              {dot()}
              <Show when={!props.console}>{name()}</Show>
            </button>
          </Show>
          <Show when={props.console}>{(href) => <ConsoleName name={props.name} href={href()} />}</Show>
          <Show when={props.replaces}>{(href) => <ConsoleReplaced name={props.name} href={href()} />}</Show>
        </div>
        <div class="settings-extension-trailing">{props.children}</div>
      </div>
      <div id={panel} hidden={!(props.manager.flag() && open())}>
        <Show when={props.manager.flag() && open()}>
          <Show
            when={props.status === "connected"}
            fallback={<p class="mcp-manager-message">{language.t(`${prefix}.connectHint`)}</p>}
          >
            <McpItems manager={props.manager} server={props.name} />
          </Show>
        </Show>
      </div>
    </div>
  )
}

function McpItems(props: { manager: Manager; server: string }) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const cache = useQueryClient()
  const [filter, setFilter] = createSignal("")
  const key = () => [sdk.scope, "mcp-inventory", props.manager.location().directory, props.server]

  const inventory = useQuery(() => {
    const location = props.manager.location()
    const server = props.server

    return {
      queryKey: key(),
      queryFn: ({ signal }) =>
        sdk.api.experimental.mcp.inventory({ server, location }, { signal }).then((result) => result.data),
      retry: false,
    }
  })

  const invalidate = () => cache.invalidateQueries({ queryKey: key() })

  for (const event of ["config.updated", "command.updated"] as const)
    onCleanup(sdk.event.on(event, (value) => {
      if (!value.location || value.location.directory === props.manager.location().directory) void invalidate()
    }))

  for (const event of ["mcp.resources.changed", "mcp.status.changed"] as const)
    onCleanup(
      sdk.event.on(event, (value) => {
        if (value.data.server === props.server && (!value.location || value.location.directory === props.manager.location().directory)) void invalidate()
      }),
    )
  // The same item names may occur under different kinds (e.g. a prompt and tool named "review").

  const pin = useMutation(() => ({
    mutationFn: (input: { kind: Kind; key: string; pinned: boolean }) =>
      sdk.api.experimental.mcp.pin({
        server: props.server,
        location: props.manager.location(),
        scope: props.manager.scope,
        ...input,
      }),
    onSuccess: invalidate,
    onError: invalidate,
  }))

  const rows = (kind: Kind) =>
    (inventory.data ?? []).filter(
      (row) =>
        row.kind === kind &&
        [row.name, row.key, row.description].join(" ").toLowerCase().includes(filter().trim().toLowerCase()),
    )

  return (
    <div class="mcp-manager-inventory">
      <div class="mcp-manager-intro">
        <span>{language.t(`${prefix}.pinHint`)}</span>
        <Button size="small" variant="ghost-muted" disabled={inventory.isFetching} onClick={() => void invalidate()}>
          {language.t(`${prefix}.refresh`)}
        </Button>
      </div>
      <Show when={inventory.isPending}>
        <p role="status">{language.t("common.loading")}</p>
      </Show>
      <Show when={inventory.isError}>
        <p role="alert">{formatServerError(inventory.error, language.t)}</p>
      </Show>
      <Show when={pin.isError}>
        <p role="alert">{formatServerError(pin.error, language.t)}</p>
      </Show>
      <Show when={(inventory.data?.length ?? 0) > 8}>
        <TextField label={language.t(`${prefix}.filter`)} value={filter()} onChange={setFilter} />
      </Show>
      <Show when={inventory.isSuccess && !kinds.some((kind) => rows(kind).length)}>
        <p>{language.t(`${prefix}.empty`)}</p>
      </Show>
      <For each={kinds}>
        {(kind) => (
          <Show when={rows(kind).length}>
            <section class="mcp-manager-group" aria-label={language.t(`${prefix}.${kind}`)}>
              <h4>{language.t(`${prefix}.${kind}`)}</h4>
              <For each={rows(kind).map((item) => item.key)}>
                {(id) => {
                  const item = () => inventory.data!.find((row) => row.kind === kind && row.key === id)!

                  return (
                    <div class="mcp-manager-item">
                      <div class="min-w-0">
                        <bdi class="settings-extension-name">{item().name}</bdi>
                        <Show when={id !== item().name}>
                          <p>
                            <bdi dir="ltr">{id}</bdi>
                          </p>
                        </Show>
                        <Show when={item().description}>
                          <p>{item().description}</p>
                        </Show>
                        <Show when={item().usage}>
                          {(usage) => (
                            <>
                              <p>{language.t("settings.configuration.mcpUsageCounts", usage())}</p>
                              <Show when={usage().recommendation !== "none"}>
                                <p>
                                  {language.t(
                                    usage().recommendation === "pin"
                                      ? "settings.configuration.mcpSuggestPin"
                                      : "settings.configuration.mcpSuggestUnpin",
                                  )}
                                </p>
                              </Show>
                            </>
                          )}
                        </Show>
                      </div>
                      <Switch
                        checked={item().pinned}
                        disabled={pin.isPending}
                        onChange={(pinned) => pin.mutate({ kind, key: id, pinned })}
                      >
                        <span aria-hidden="true">{language.t(`${prefix}.pin`)}</span>
                        <span class="sr-only">{language.t(`${prefix}.pinItem`, { name: item().name })}</span>
                      </Switch>
                    </div>
                  )
                }}
              </For>
            </section>
          </Show>
        )}
      </For>
    </div>
  )
}
