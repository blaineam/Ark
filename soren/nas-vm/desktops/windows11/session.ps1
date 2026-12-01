# Runs one cmd.exe command line inside the logged-in desktop session (SSH sessions have no desktop),
# unelevated like a normal user's programs. Prints its output and exits with its exit code.
param([Parameter(Mandatory)][string]$Job, [int]$TimeoutSeconds = 3600)
$ErrorActionPreference = 'Stop'
$timedOut = $false
$dir = "C:\soren\jobs\$Job"
# A second script keeps %errorlevel% from being expanded before the command has run.
Set-Content -Path "$dir\run.cmd" -Encoding ascii -Value @(
  '@echo off'
  "call `"$dir\command.cmd`" > `"$dir\out.log`" 2>&1"
  "echo %errorlevel% > `"$dir\exit.tmp`""
  "move /y `"$dir\exit.tmp`" `"$dir\exit.txt`" > nul"
)
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/d /c `"$dir\run.cmd`"" -WorkingDirectory $dir
$who = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\qa" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds ($TimeoutSeconds + 60)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $Job -Action $action -Principal $who -Settings $settings -Force | Out-Null
try {
  Start-ScheduledTask -TaskName $Job
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while (-not (Test-Path "$dir\exit.txt")) {
    if ((Get-Date) -gt $deadline) {
      # Stopping the task leaves its children running: end the whole process tree.
      Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like "*$Job\run.cmd*" } |
        ForEach-Object { taskkill /T /F /PID $_.ProcessId | Out-Null }
      Stop-ScheduledTask -TaskName $Job
      [Console]::Error.WriteLine("soren: timed out after $TimeoutSeconds s")
      $timedOut = $true; break
    }
    Start-Sleep -Milliseconds 500
  }
  if (Test-Path "$dir\out.log") {
    # Shared read: a program the command left running may still hold the log open.
    $log = [IO.File]::Open("$dir\out.log", 'Open', 'Read', 'ReadWrite')
    $out = [Console]::OpenStandardOutput()
    try { $log.CopyTo($out); $out.Flush() } finally { $log.Close() }
  }
  if ($timedOut) { $code = 124 } else { $code = [int](Get-Content "$dir\exit.txt" -Raw).Trim() }
}
finally { Unregister-ScheduledTask -TaskName $Job -Confirm:$false }
exit $code
