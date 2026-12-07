import { $ } from "bun"

if (process.platform !== "win32") {
  process.exitCode = (await $`scode service restart`.nothrow()).exitCode
} else {
  // A service-owned Windows shell is terminated with the old service. Let WMI own the
  // restart process so both stop and ensure finish even if this caller disappears.
  const restart = String.raw`
    $ErrorActionPreference = 'Stop'
    $log = Join-Path ([IO.Path]::GetTempPath()) ("sions-restart-" + [guid]::NewGuid() + ".log")
    $env:SIONS_RESTART_LOG = $log
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
      ShowWindow = [uint16]0
      EnvironmentVariables = [string[]](Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value })
    }
    Write-Host "Restarting scode; log: $log"
    $worker = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = '"' + $env:ComSpec + '" /d /c scode service restart > "%SIONS_RESTART_LOG%" 2>&1'
      CurrentDirectory = (Get-Location).Path
      ProcessStartupInformation = $startup
    }
    if ($worker.ReturnValue -ne 0) { throw "Could not launch restart (WMI error $($worker.ReturnValue))" }
    $process = [Diagnostics.Process]::GetProcessById($worker.ProcessId)
    # Keep a handle across exit so .NET can still read the worker's exit code.
    $null = $process.Handle
    $process.WaitForExit()
    Get-Content -LiteralPath $log
    if ($process.ExitCode -ne 0) { exit $process.ExitCode }
    Remove-Item -LiteralPath $log
  `
  process.exitCode = (await $`powershell.exe -NoProfile -NonInteractive -Command ${restart}`.nothrow()).exitCode
}
