# Todo-backed action memory

A plan describes intent. Only recorded actions, results and reports describe experience. A completed checkbox is never proof that an edit worked or a test passed.

## Contract

- With action memory and Todo enabled, each user request already supplies an implicit task. No extra model call, visible checklist or tool permission is needed for a short task. Keep the existing explicit Todo opt-out. Settings → Labs can also disable Todo grouping and restore request-based action memory.
- Successful `todowrite` snapshots refine the work into tasks. Follow a task across reordered lists and explicit resumption. Keep duplicates distinct. Never assign ambiguous parallel work to an arbitrary item. When there is no reliable owner, use the request as fallback. An edit, replacement, removal, cancellation or resume must not silently transfer evidence to unrelated work.
- Do not count plan updates as attempts. Keep actual failures, changes, checks and unfinished work, including short actions that never justify a fold. Preserve the distinction between observations and model reports. Surface the plan, its state and the evidence together in project-scoped `search_actions`; keep `recall_action` as the way to reopen source messages.
- Protect active work from action folds. Completion or cancellation makes its experience eligible for summarization. Preserve the latest plan and pending items. Reopening work makes the underlying history available again. Retain the existing cost, recent-message, model and caching controls; a change of task state invalidates incompatible saved replacements. Full-session compaction stays independent.
- Derive ownership from durable history. Replays, staged and committed reverts, and disabling or re-enabling the feature must respect transcript boundaries and project visibility.

## Implementation tickets

| ID  | Depends on | Acceptance                                                                                                                                                                     |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TM1 | —          | One deterministic task timeline handles implicit requests, successful list updates, reorder, duplicate labels, ambiguous work, replacement, terminal states and resume.        |
| TM2 | —          | Labs preference and localized discoverability. Verify default behavior, opt-out, opt-in and the existing Todo permission boundary.                                             |
| TM3 | TM1, TM2   | Index and retrieve task experience with real evidence, source IDs, project isolation and revert-safe state. Plan-only updates are not search hits.                             |
| TM4 | TM1, TM2   | Fold by task; protect open and reopened work, invalidate stale drafts and applied folds, and distinguish plan status from actual results in both fallback and model summaries. |
| TM5 | TM3, TM4   | Exercise one real session path end to end, including mixed success and failure, short tasks, reopening and recall. Record verification in the PR.                              |
