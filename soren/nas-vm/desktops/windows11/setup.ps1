# First logon of the base build (runs elevated as qa, from the seed CD). Progress goes to COM1,
# which the build reads; SOREN-PROVISION-OK is the only success signal.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = $PSScriptRoot
$com = New-Object System.IO.Ports.SerialPort 'COM1', 115200
$com.Open()
function Say($m) { $com.WriteLine("soren: $m") }
function Reg($path, $name, $value, $type = 'DWord') {
  if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
  New-ItemProperty -Path $path -Name $name -Value $value -PropertyType $type -Force | Out-Null
}
function Install($exe, $argList) {
  $p = Start-Process -FilePath $exe -ArgumentList $argList -Wait -PassThru
  if ($p.ExitCode -notin 0, 3010) { throw "$exe exited $($p.ExitCode)" }
}

try {
  Say 'waiting for the network'
  $up = $false
  foreach ($i in 1..60) {
    try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://www.msftconnecttest.com/connecttest.txt' | Out-Null; $up = $true; break }
    catch { Start-Sleep 5 }
  }
  if (-not $up) { throw 'no network' }

  Say 'OpenSSH server'
  # Microsoft's standalone package: the optional-feature install goes through Windows Update
  # servicing, which can stall for a long time on a fresh install.
  Install 'msiexec.exe' "/i `"$(Join-Path $src 'openssh.msi')`" /qn /norestart"
  Start-Service sshd; Stop-Service sshd   # first start writes the default config and host keys
  $ssh = Join-Path $env:ProgramData 'ssh'
  Copy-Item (Join-Path $src 'authorized_keys') (Join-Path $ssh 'administrators_authorized_keys') -Force
  icacls (Join-Path $ssh 'administrators_authorized_keys') /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
  $conf = Join-Path $ssh 'sshd_config'
  $lines = Get-Content $conf
  Set-Content -Path $conf -Encoding ascii -Value (@('PasswordAuthentication no') + $lines)
  Set-Service sshd -StartupType Automatic
  if (-not (Get-NetFirewallRule -Name 'soren-sshd' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'soren-sshd' -DisplayName 'soren sshd' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
  }
  Start-Service sshd

  Say 'LibreOffice'
  Install 'msiexec.exe' "/i `"$(Join-Path $src 'libreoffice.msi')`" /qn /norestart"
  if (-not (Test-Path "$env:ProgramFiles\LibreOffice\program\soffice.exe")) { throw 'LibreOffice missing after install' }

  Say 'Vim'
  Install (Join-Path $src 'gvim-setup.exe') '/S /allusers'   # silent mode needs an install scope
  if (-not (Test-Path "$env:ProgramFiles\Vim\gvim.exe")) { throw 'Vim missing after install' }

  Say 'virtio display driver (S3 sleep needs it)'
  Install 'pnputil.exe' "/add-driver `"$(Join-Path $src 'viogpu\viogpudo.inf')`" /install"

  Say 'desktop settings: stay unlocked, never sleep on its own, no update churn'
  powercfg /hibernate off
  foreach ($s in 'standby-timeout-ac', 'monitor-timeout-ac', 'disk-timeout-ac') { powercfg /change $s 0 }
  powercfg /SETACVALUEINDEX SCHEME_CURRENT SUB_NONE CONSOLELOCK 0
  # Hidden "unattended sleep timeout": 2 minutes by default after a wake with no user input.
  powercfg /SETACVALUEINDEX SCHEME_CURRENT SUB_SLEEP 7bc4a2f9-d8fc-4469-b07b-33eb785aaca0 0
  powercfg /SETACTIVE SCHEME_CURRENT
  Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization' 'NoLockScreen' 1
  Reg 'HKCU:\Control Panel\Desktop' 'ScreenSaveActive' '0' 'String'
  Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' 'NoAutoUpdate' 1
  Reg 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement' 'ScoobeSystemSettingEnabled' 0
  $winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
  Reg $winlogon 'AutoAdminLogon' '1' 'String'
  Reg $winlogon 'DefaultUserName' 'qa' 'String'
  Reg $winlogon 'DefaultPassword' (Get-Content (Join-Path $src 'password') -Raw).Trim() 'String'
  Remove-ItemProperty -Path $winlogon -Name 'AutoLogonCount' -ErrorAction SilentlyContinue

  New-Item -ItemType Directory -Force 'C:\soren\jobs' | Out-Null
  Copy-Item (Join-Path $src 'session.ps1') 'C:\soren\session.ps1' -Force
  attrib -r 'C:\soren\session.ps1'   # files copied from a CD keep its read-only flag

  Say 'evaluation activation (needed within 10 days of install)'
  cscript //nologo "$env:SystemRoot\System32\slmgr.vbs" /ato | Out-Null
  $lic = Get-CimInstance SoftwareLicensingProduct -Filter "PartialProductKey IS NOT NULL AND Name LIKE 'Windows%'" | Select-Object -First 1
  Say "license status $($lic.LicenseStatus) (1 = licensed), minutes left $($lic.GracePeriodRemaining)"
  if ($lic.LicenseStatus -ne 1) { throw 'evaluation did not activate' }

  $search = Get-Service WSearch
  $def = Get-MpComputerStatus
  Say "search $($search.Status), defender realtime $($def.RealTimeProtectionEnabled)"
  $states = ((powercfg /a) -join "`n") -split 'not available' | Select-Object -First 1
  if ($states -notmatch 'Standby \(S3\)') { throw 'S3 sleep is not available' }
  $vbs = (Get-CimInstance -Namespace 'root\Microsoft\Windows\DeviceGuard' -ClassName Win32_DeviceGuard).VirtualizationBasedSecurityStatus
  if ($vbs -eq 2) { throw 'virtualization-based security is running: the guest would hang on wake' }
  Say "S3 available, virtualization-based security status $vbs (2 would be running)"
  Say "secure boot $(Confirm-SecureBootUEFI), tpm ready $((Get-Tpm).TpmReady)"
  Say "system drive $((Get-Volume -DriveLetter C).FileSystem), bitlocker $((Get-BitLockerVolume -MountPoint C:).VolumeStatus)"
  $os = Get-CimInstance Win32_OperatingSystem
  Say "$($os.Caption) $($os.Version)"
  Say 'SOREN-PROVISION-OK'
}
catch { Say "SOREN-PROVISION-FAIL $_ (line $($_.InvocationInfo.ScriptLineNumber))" }
finally {
  $com.Close()
  shutdown /s /t 15
}
