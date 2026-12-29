import { expect, test } from "bun:test"
import { transitionService, type ServiceEvent, type ServiceState } from "./service-machine"

const release = { version: "0.1.105", automatic: true, state: "available" } as const

function updates() {
  let state: ServiceState = { status: "idle", offer: null }

  return (event: ServiceEvent) => {
    const step = transitionService(state, event)
    state = step.state

    return step.actions
  }
}

test("an open tab recovers a missed announcement without repeating a dismissed offer", () => {
  const send = updates()

  expect(send({ type: "refresh" })).toEqual(["read"])
  expect(send({ type: "read", offer: release })).toEqual(["show"])
  expect(send({ type: "refresh" })).toEqual(["read"])
  expect(send({ type: "read", offer: { ...release } })).toEqual([])
  expect(send({ type: "refresh" })).toEqual(["read"])
  expect(send({ type: "read", offer: null })).toEqual(["dismiss"])
  expect(send({ type: "install", version: release.version })).toEqual([])
  expect(send({ type: "refresh" })).toEqual(["read"])
  expect(send({ type: "read", offer: release })).toEqual(["show"])
})

test("an announcement during a snapshot replaces the stale result before asking", () => {
  const send = updates()

  send({ type: "refresh" })
  expect(send({ type: "refresh" })).toEqual([])
  expect(send({ type: "read", offer: release })).toEqual(["read"])
  expect(send({ type: "read", offer: { ...release, version: "0.1.106" } })).toEqual(["show"])
  expect(send({ type: "install", version: release.version })).toEqual([])
  expect(send({ type: "install", version: "0.1.106" })).toEqual(["install"])
  expect(send({ type: "install", version: "0.1.106" })).toEqual([])
  expect(send({ type: "requested", offer: null })).toEqual(["failed"])
})

test("approval of a notify-only offer wins over a pending read, and disposal ignores late results", () => {
  const send = updates()
  const offer = { ...release, automatic: false }

  send({ type: "refresh" })
  send({ type: "read", offer })
  send({ type: "refresh" })
  expect(send({ type: "install", version: offer.version })).toEqual(["install"])
  expect(send({ type: "read", offer: null })).toEqual([])
  expect(send({ type: "requested", offer: { ...offer, state: "requested" } })).toEqual(["show"])
  expect(send({ type: "install", version: offer.version })).toEqual([])
  send({ type: "refresh" })
  expect(send({ type: "dispose" })).toEqual(["dismiss"])
  expect(send({ type: "read", offer: { ...offer, state: "installed" } })).toEqual([])
})
