import { expect, test } from "bun:test"
import { WorkerService } from "../src/services/worker-service"

const input = {
  home: "/home/a b",
  config: "/home/a b/.config",
  directory: "/home/a b/worker%$&",
  command: ["/opt/a b/sions"],
  path: "/opt/a b:/usr/bin:$literal%",
}

test("systemd executes the registered worker with literal arguments and the user's PATH", () => {
  const service = WorkerService.definition({ ...input, platform: "linux" })
  expect(service.content).toContain('ExecStart="/opt/a b/sions" "worker" "run" "--directory" "/home/a b/worker%%$$&"')
  expect(service.content).toContain('Environment="PATH=/opt/a b:/usr/bin:$literal%%"')
  expect(service.content).toContain("KillMode=control-group")
})

test("launchd receives an argument array and XML-escaped paths", () => {
  const service = WorkerService.definition({ ...input, platform: "darwin" })
  expect(service.content).toContain(
    "<key>ProgramArguments</key><array><string>/opt/a b/sions</string><string>worker</string><string>run</string><string>--directory</string><string>/home/a b/worker%$&amp;</string></array>",
  )
  expect(service.content).toContain("<key>PATH</key><string>/opt/a b:/usr/bin:$literal%</string>")
  expect(service.content).toContain("<key>StandardErrorPath</key><string>/home/a b/worker%$&amp;/worker.log</string>")
})
