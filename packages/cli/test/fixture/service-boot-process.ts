import { dlopen, ptr } from "bun:ffi"

// Cleanup-only Toolhelp snapshots, not a background process or poller. Retain native
// handles and validate creation/exit times before treating a PID as our descendant.
export function track(pid: number, deadline: number, trace: (stage: string) => void) {
  const kernel = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "bool", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "bool" },
    GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "bool" },
    GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "bool" },
    TerminateProcess: { args: ["ptr", "u32"], returns: "bool" },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
    Process32FirstW: { args: ["ptr", "ptr"], returns: "bool" },
    Process32NextW: { args: ["ptr", "ptr"], returns: "bool" },
    GetLastError: { args: [], returns: "u32" },
  })
  const native = dlopen("ntdll.dll", {
    NtSuspendProcess: { args: ["ptr"], returns: "i32" },
    NtQueryInformationProcess: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  })
  function open(id: number, parent: number) {
    // QUERY_LIMITED_INFORMATION | SUSPEND_RESUME | TERMINATE | SYNCHRONIZE.
    const handle = kernel.symbols.OpenProcess(0x101801, false, id)
    if (!handle) {
      if (kernel.symbols.GetLastError() === 87) return // Exited between snapshot and open.
      throw new Error("Cannot open owned process")
    }
    if (parent) {
      const info = Buffer.alloc(48) // PROCESS_BASIC_INFORMATION, 64-bit.
      if (native.symbols.NtQueryInformationProcess(handle, 0, ptr(info), info.length, null) < 0) {
        kernel.symbols.CloseHandle(handle)
        throw new Error("Cannot verify owned process parent")
      }
      if (Number(info.readBigUInt64LE(40)) !== parent) {
        kernel.symbols.CloseHandle(handle)
        return
      }
    }
    const times = Buffer.alloc(32)
    if (!kernel.symbols.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
      kernel.symbols.CloseHandle(handle)
      throw new Error("Cannot identify owned process")
    }
    return { id, parent, handle, born: times.readBigUInt64LE(0) }
  }
  const root = open(pid, process.pid)
  if (!root) {
    native.close()
    kernel.close()
    throw new Error("Cannot retain PowerShell process handle")
  }
  const owned = [root]
  function state(process: NonNullable<ReturnType<typeof open>>) {
    const times = Buffer.alloc(32)
    const code = Buffer.alloc(4)
    if (
      !kernel.symbols.GetProcessTimes(process.handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24)) ||
      !kernel.symbols.GetExitCodeProcess(process.handle, ptr(code))
    )
      throw new Error("Cannot inspect owned process")
    return {
      exit: times.readBigUInt64LE(8),
      code: code.readUInt32LE(0),
      cpu: Number((times.readBigUInt64LE(16) + times.readBigUInt64LE(24)) / 10000n),
    }
  }
  return {
    cleanup(failed: boolean) {
      let clean = false
      try {
        // Freeze the root before discovering descendants, then freeze new descendants
        // and resnapshot until the owned tree cannot create any more children.
        for (const process of owned) {
          if (
            kernel.symbols.WaitForSingleObject(process.handle, 0) !== 0 &&
            native.symbols.NtSuspendProcess(process.handle) < 0
          ) {
            throw new Error("Cannot freeze owned process")
          }
        }
        let added = true
        while (added) {
          if (Date.now() >= deadline - 1000) throw new Error("Owned tree snapshot exhausted cleanup budget")
          added = false
          const snapshot = kernel.symbols.CreateToolhelp32Snapshot(2, 0)
          if (!snapshot || Number(snapshot) === 18446744073709552000) throw new Error("Cannot snapshot owned tree")
          try {
            const entry = Buffer.alloc(568) // PROCESSENTRY32W, Windows x64/arm64.
            entry.writeUInt32LE(entry.length)
            let next = kernel.symbols.Process32FirstW(snapshot, ptr(entry))
            if (!next) throw new Error("Cannot enumerate owned tree")
            const rows: { id: number; parent: number }[] = []
            while (next) {
              rows.push({ id: entry.readUInt32LE(8), parent: entry.readUInt32LE(32) })
              next = kernel.symbols.Process32NextW(snapshot, ptr(entry))
            }
            if (kernel.symbols.GetLastError() !== 18) throw new Error("Incomplete owned tree snapshot")
            // Parent rows are not necessarily before children in a Toolhelp snapshot.
            let discovered = true
            while (discovered) {
              discovered = false
              for (const row of rows) {
                if (owned.some((process) => process.id === row.id)) continue
                const parent = owned.find((process) => process.id === row.parent)
                if (!parent) continue
                const child = open(row.id, row.parent)
                if (!child) continue
                const parentState = state(parent)
                if (child.born < parent.born || (parentState.exit !== 0n && child.born > parentState.exit)) {
                  kernel.symbols.CloseHandle(child.handle)
                  continue // Reused parent PID, not this test's child.
                }
                owned.push(child)
                if (
                  kernel.symbols.WaitForSingleObject(child.handle, 0) !== 0 &&
                  native.symbols.NtSuspendProcess(child.handle) < 0
                ) {
                  throw new Error("Cannot freeze owned descendant")
                }
                added = discovered = true
              }
            }
          } finally {
            kernel.symbols.CloseHandle(snapshot)
          }
        }
        for (const process of owned) {
          const status = state(process)
          if (failed)
            trace(
              `os-process pid=${process.id} ppid=${process.parent} code=${status.code} exited=${status.exit !== 0n} cpu_ms=${status.cpu}`,
            )
        }
        clean = true
      } finally {
        // Also runs when inspection fails. Only retained, identity-checked handles,
        // never a process name, unchecked PID, service, or scheduler task.
        for (const process of owned.toReversed()) {
          if (kernel.symbols.WaitForSingleObject(process.handle, 0) !== 0) {
            if (!kernel.symbols.TerminateProcess(process.handle, 1)) clean = false
          }
        }
        for (const process of owned) {
          const remaining = Math.max(0, Math.min(1000, deadline - Date.now()))
          if (kernel.symbols.WaitForSingleObject(process.handle, remaining) !== 0) clean = false
          kernel.symbols.CloseHandle(process.handle)
        }
        native.close()
        kernel.close()
        trace(`cleanup processes=${owned.length} complete=${clean}`)
        if (!clean) throw new Error("Owned process cleanup did not complete within budget")
      }
    },
  }
}
