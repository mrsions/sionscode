import { createEffect, Show } from "solid-js"
import type { SessionInfo } from "@opencode/client/promise"
import { Icon } from "@opencode/ui/icon"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { pathKey } from "@/workspaces/path-key"

/** Independent markers: a child can also run in a worktree on a non-main branch. */
export function SessionKindIcons(props: { worktree?: string; branch?: string; parentID?: string }) {
  const language = useLanguage()

  return (
    <Show when={props.worktree || (props.branch && props.branch !== "main") || props.parentID}>
      <span class="inline-flex shrink-0 items-center gap-1 text-v2-icon-icon-muted">
        <Show when={props.worktree}>
          {(directory) => (
            <span
              role="img"
              title={language.t("session.kind.worktree", { directory: directory() })}
              aria-label={language.t("session.kind.worktree", { directory: directory() })}
            >
              <Icon name="outline-worktree" />
            </span>
          )}
        </Show>
        <Show when={props.branch && props.branch !== "main" ? props.branch : undefined}>
          {(branch) => (
            <span
              role="img"
              title={language.t("session.kind.branch", { branch: branch() })}
              aria-label={language.t("session.kind.branch", { branch: branch() })}
            >
              <Icon name="branch" />
            </span>
          )}
        </Show>
        <Show when={props.parentID}>
          <span role="img" title={language.t("session.kind.subagent")} aria-label={language.t("session.kind.subagent")}>
            <Icon name="fork" />
          </span>
        </Show>
      </span>
    </Show>
  )
}

export function SessionKindIndicators(props: { server: ServerConnection.Key; session: SessionInfo }) {
  const global = useGlobal()
  const ctx = () => global.serverCtx(props.server)

  const worktree = () => {
    const project = ctx()?.data.location.info(props.session.location)?.project

    if (!project || pathKey(project.directory) === pathKey(project.canonical)) return

    return project.directory
  }

  createEffect(() => {
    const current = ctx()
    const ref = props.session.location

    if (!current || props.session.projectID === "global") return
    // The shared location cache coalesces rows in the same checkout and refreshes on VCS events.
    void current.data.location
      .syncInfo(ref)
      .then(() => current.data.location.vcs.sync(ref))
      .catch(() => undefined)
  })

  return (
    <SessionKindIcons
      worktree={worktree()}
      branch={ctx()?.data.location.vcs.info(props.session.location)?.branch.current}
      parentID={props.session.parentID}
    />
  )
}
