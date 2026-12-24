import { comparablePath, windowsDrivePath } from "@opencode/util/path"

export type PathKey = string & { _brand: "PathKey" }

// SAFETY: comparablePath produces the normalized string used for a workspace's persisted PathKey.
export const pathKey = (path: string) => comparablePath(path) as PathKey

// Project matching is independent of the case-preserving keys used for persisted workspace state.
export const projectPathKey = (path: string) => windowsDrivePath(path) ?? comparablePath(path)
