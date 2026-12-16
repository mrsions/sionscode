export * as TodoTimeline from "./todo-timeline.js"

import type { TodoTool } from "../tool/plugin/todo.js"
import type { SessionMessage } from "./message.js"

type ID = SessionMessage.ID
type Part =
  | { type: "tool"; name: string; state: { status: SessionMessage.ToolState["status"]; input?: unknown } }
  | { type: "text" | "reasoning" }

/** Full session messages or a projection retaining just the ordered parts and todowrite inputs. */
export type Message =
  | Pick<SessionMessage.User, "id" | "type" | "text">
  | { id: ID; type: "assistant"; content: readonly Part[] }
  | { id: ID; type: Exclude<SessionMessage.Info["type"], "user" | "assistant"> }

export type Task = {
  /** A task key, never a recall handle. Multiple tasks can start in the same message. */
  id: string
  source: ID
  content: string
  status: TodoTool.Info["status"] | "removed" | "implicit"
}

export type Row = {
  /** Only set for a single owner across the entire message. */
  task?: Task
  /** Indexed by assistant content position. Plan calls and reasoning have no owner. */
  parts: readonly (Task | undefined)[]
  protected: boolean
}

type Plan = { id: ID; items: Task[] }

export function snapshot(part: Part) {
  if (part.type !== "tool" || part.name !== "todowrite" || part.state.status !== "completed") return
  const input = part.state.input
  if (!input || typeof input !== "object" || !("todos" in input) || !Array.isArray(input.todos)) return
  const todos: TodoTool.Info[] = []
  for (const item of input.todos) {
    if (!item || typeof item.content !== "string" || !item.content.trim()) return
    const { status } = item
    if (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "cancelled") return
    todos.push({ content: item.content.trim(), status })
  }
  return todos
}

function open(task: Pick<Task, "status">) {
  return task.status === "in_progress" || task.status === "pending"
}

// Match labels only within consecutive lists. Dropping a label ends that identity;
// a later new task with the same name must not inherit its evidence.
function update(previous: Task[], todos: readonly Pick<Task, "content" | "status">[], source: ID, part: number) {
  const labels = Map.groupBy(previous, (task) => task.content)
  function take(content: string, status: Task["status"]) {
    const group = labels.get(content)
    if (!group) return
    const index = group.findIndex((task) => task.status === status)
    if (index >= 0) return group.splice(index, 1)[0]
  }

  // Keep unchanged duplicates through reorder and pruning. A *newly* closed
  // occurrence takes the old active slot before a pending duplicate starts.
  const matches = todos.map((todo) => (open(todo) ? undefined : take(todo.content, todo.status)))
  for (const [i, todo] of todos.entries()) {
    if (!open(todo)) matches[i] ??= take(todo.content, "in_progress")
  }
  for (const [i, todo] of todos.entries()) matches[i] ??= take(todo.content, todo.status)

  const items = todos.map(({ content, status }, index) => {
    const task = matches[index] ?? labels.get(content)?.shift()
    if (!task) return { id: `${source}:${part}:${index}`, source, content, status }
    task.status = status
    return task
  })
  for (const rest of labels.values()) {
    for (const task of rest) if (open(task)) task.status = "removed"
  }
  return items
}

/** The live timeline and the sparse search index use the same transition.
 * A task is mutated in place so earlier observations follow a later resume. */
export function advance(
  previous: Task[],
  todos: readonly Pick<Task, "content" | "status">[],
  source: ID,
  part: number,
) {
  const items = update(previous, todos, source, part)
  const active = items.filter((item) => item.status === "in_progress")
  return {
    items,
    candidates: active.length ? active : items.filter(open),
    owner: active.length === 1 ? active[0] : undefined,
  }
}

/** Replay one visible session prefix in durable order. Resolve protection only after
 * the last snapshot so completing or reopening a task also changes its old rows. */
export function build(messages: readonly Message[]) {
  const rows = new Map<ID, Row>()
  const guards = new Map<ID, Task[]>()
  let plan: Plan | undefined
  let request: Task | undefined
  let owner: Task | undefined
  let candidates: Task[] = []

  for (const message of messages) {
    const { id } = message
    if (message.type === "user") {
      request = { id, source: id, content: message.text, status: "implicit" }
      owner = request
      candidates = []
      continue
    }
    if (message.type === "idle" || message.type === "system" || message.type === "skill") continue
    if (message.type !== "assistant" && message.type !== "shell") {
      request = owner = undefined
      candidates = []
      continue
    }

    const parts: (Task | undefined)[] = []
    const owners = new Set<Task | undefined>()
    const guard = new Set<Task>()
    function record() {
      owners.add(owner)
      for (const task of candidates) guard.add(task)
      return owner
    }

    if (message.type === "assistant") {
      for (const [index, part] of message.content.entries()) {
        if (part.type === "tool" && part.name === "todowrite") {
          const todos = snapshot(part)
          if (todos) {
            const next = advance(plan?.items ?? [], todos, id, index)
            plan = { id, items: next.items }
            candidates = next.candidates
            owner = next.owner ?? request
          }
          parts.push(undefined)
        } else parts.push(part.type === "reasoning" ? undefined : record())
      }
    } else record()
    const task = owners.size === 1 ? owners.values().next().value : undefined
    rows.set(id, { task, parts, protected: !task })
    if (guard.size) guards.set(id, [...guard])
  }
  for (const [id, row] of rows) {
    if (id === plan?.id || guards.get(id)?.some(open)) row.protected = true
  }
  return { rows, plan }
}
