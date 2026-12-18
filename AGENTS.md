# Working in the sionscode fork

## Branches and releases

- After the required checks pass, commit only the task's changes and push them to `origin/dev` unless the user specifies otherwise. Verify the remote branch contains the commit before reporting completion. If blocked, report what remains unpushed and why.
- Start from `origin/dev`. All changes, including hotfixes, documentation, CI and release fixes, land on `dev` first. Ordinary pushes and PRs target `dev`. Upstream snapshots flow from `anomalyco/opencode:dev` through `base` to `dev`, preserving each branch's `.github/workflows/`.
- `main` is release-only. An explicit release request or the approved periodic promotion authorizes a single squash commit of the entire tested `origin/dev` without a PR. Fetch both refs; if `git merge-base --is-ancestor origin/main origin/dev` fails, merge `main` into `dev` first and retest.
- From detached `origin/main`, run `git merge --squash <tested-dev-sha>` and `git diff --cached --exit-code <tested-dev-sha> --` before committing. Push the candidate to `sions-release-<tested-dev-sha>` and require `sions/dev-to-main` on that commit. Recheck both remote tips and the candidate, then `git push origin HEAD:refs/heads/main` from the candidate. Stop if any ref moved. Never force-push, bypass protection or delete `dev`.
- Fetch again, verify `git diff --exit-code <tested-sha> origin/main --`, merge the release commit back into `dev` and verify the remote refs and `main` build. Preserve published history; fast-forward local checkouts only when clean, including untracked files.
- Keep one Korean root `README.md`. Record fork changes in `changes.md`; take `CHANGELOG.md` from upstream. Releases do not use Changesets.
- Branch names: at most three hyphen-separated words, no slash or type prefix. Commit and PR titles: `type(scope): summary`, with at most one scope; types are `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.

## Development and verification

- Install from the root with `bun install --frozen-lockfile` using the Bun version in the root manifest's `packageManager`. Workspaces export source; package tests do not need a dependency build.
- Root test discovery is disabled. Run a single unit file from its package, e.g. `bun test test/web-ui.test.ts` from `packages/cli`. Before editing tests, read the matching `.sionscode/skills/<name>/SKILL.md`: `unit-tests` for Bun, `tui-tests` for OpenTUI renderers, `app-e2e-tests` for browser journeys, `component-tests` for Lab fixtures.
- Run `bun run typecheck` in the affected package for quick feedback; root `bun run check` runs lint then local typechecks. CI uses the official compiler: reproduce discrepancies with `bun run typecheck:tsc`, not bare `tsc`.
- For GUI changes also run `bun run lint:changed` at the root. Root `check` lets warning-level GUI diagnostics through; the pre-push hook checks committed changes and CI compares against `HEAD^1`.

## Localization

- Add or update Korean translations in the same change as new or changed user-visible strings. Use the owning package’s i18n keys for labels, descriptions, accessibility text, errors, and built-in metadata shown in settings or search. Preserve placeholders and technical identifiers.

## Client and API boundaries

- Maintain the TUI and browser clients. Put browser layouts and workflows in `packages/app` and browser extensions in `packages/gui-plugins`; the upstream Electron host is outside this fork's release scope.
- Core and Protocol depend on Schema; Server consumes Core and Protocol. Client runtime may import Schema and Protocol, never Core or Server. The SDK composes Client, Core, and Server.
- After changing public Protocol or Server `HttpApi`, run `bun run generate` **from `packages/client`**. Change the contract or generator, not generated Promise/Effect files.
- Start new endpoints at `/api/experimental/<group>/...`, with identifier `experimental.<group>.<method>` and description "Experimental: may change without compatibility guarantees." Put experimental additions to stable endpoints under `experimental`. Update callers when an experimental route moves; for a shipped SDK/plugin API move, keep deprecated aliases until the next minor and generate client aliases in `packages/client/script/generate.ts`.
- Gate risky or staged behavior in `packages/schema/src/config/flag.ts` and read it with `Flag.enabled(...)`. Local/dev flags default on, releases off; `optInOnly` needs explicit opt-in even with `all`. Name the flag in the PR and remove it when shipping.

## Runtime contracts

- Server requests use the plugins loaded **now**: a cold list can be partial and a cold action can return not-found. Never wait or retry for activation in a handler. Long-lived clients refresh on the matching `*.updated` event; for one-shot clients see `packages/cli/src/services/plugin-startup.ts`.
- Before changing prompt admission, steering, execution or recovery, read `specs/v2/session.md`. Admission is durable before wake; message delivery consumes the inbox row and projects the visible message atomically. Execution coordination is process-global by Session ID; the runner, tools and permissions are Location-scoped.
- A step is one `llm.stream` call from reloaded history; do not add an in-memory tool loop. Record new facts in durable events and derive prior state in projections. A recovery claim is not an exactly-once guarantee.

## TUI work

- To use the installed server's live sessions and tabs from a worktree, start it with `scode service start` if needed, then run `bun run dev:live [directory]` from the root. The launcher passes an explicit server so a client version mismatch does not replace the service.
- Register fixture-driven stories in `packages/tui/src/feature-plugins/system/storybook/index.tsx`. Render the production component, keep side effects local, and list state controls in `StoryFooter`. Set `OPENCODE_STORY` to the story ID before `bun run dev:live`; exercise narrow and wide layouts.
- Select theme tokens by role: `formfield` for controls and selection, `action` for actions, feedback tokens for outcomes. Extend the theme instead of borrowing an unrelated token or raw hue; verify light, dark and custom-theme fallback.

## Repository-specific code conventions

- Import the module's own exported namespace by name; avoid star imports, renamed imports and inline `import("...")` types. Lazy-load heavy modules inside the branch that needs them.
- In Effect generators bind a service before calling its methods. For Effect v4 details use the `effect` reference in `.sionscode/opencode.jsonc`.
- In `src/config`, follow the module self-export pattern. Use snake_case Drizzle field keys so they map directly to SQL column names.

- Every new user-facing feature must be switchable on and off in Settings → Labs. Register server features in `ConfigFlag.registry` (Labs lists them automatically); give browser-only features a persisted Labs switch. Verify both states, including enabling the feature when it starts disabled.
- When graduating a user-facing feature, retain its Labs switch or migrate it to a persistent Labs preference.
