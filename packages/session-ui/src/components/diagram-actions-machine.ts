type Contact = { id: number; x: number; y: number }

type Press = { type: "idle" | "held" } | ({ type: "pending" } & Contact)

type Event =
  | { type: "start" | "move"; contact: Contact }
  | { type: "cancel" }
  | { type: "elapsed" }
  | { type: "release" }

export const idlePress: Press = { type: "idle" }

export function transitionDiagramPress(press: Press, event: Event): Press {
  if (event.type === "cancel") return idlePress

  if (event.type === "elapsed") return press.type === "pending" ? { type: "held" } : press

  if (event.type === "release") return press.type === "pending" ? idlePress : press
  const contact = event.contact

  if (event.type === "start") return press.type === "idle" ? { type: "pending", ...contact } : idlePress

  if (press.type !== "pending" || press.id !== contact.id) return press

  return Math.hypot(press.x - contact.x, press.y - contact.y) > 8 ? idlePress : press
}
