# Owner-operated read-only verification for market_data_scoring_read.
# Prompts locally for the market-data password.
# Does not echo, persist, or log the password.
# Does not place the password on the command line.
# Do not run until a separate owner authorization names this verification.

$ErrorActionPreference = 'Stop'

$Root = 'C:\Users\Admin\assetscore-x535-phase1-canonical-foundation'
$VerifyScript = Join-Path $Root 'scripts\run-market-data-scoring-read-verification.ts'
$TsxCli = Join-Path $Root 'node_modules\tsx\dist\cli.mjs'
$CaFile = 'C:\Users\Admin\supabase-cert\prod-ca-2021.crt'
$ChildTimeoutMs = 600000
$Stage = 'startup'
$Process = $null

function Stop-MarketDataChild {
  if ($Process -and -not $Process.HasExited) {
    try {
      & taskkill.exe /PID $Process.Id /T /F | Out-Null
    } catch {
      try { $Process.Kill() } catch { }
    }
  }
}

if ([Console]::IsInputRedirected) {
  throw 'Secure local password entry requires an interactive PowerShell window.'
}
if (-not (Test-Path -LiteralPath $VerifyScript)) {
  throw 'market-data verification script is unavailable'
}
if (-not (Test-Path -LiteralPath $TsxCli)) {
  throw 'local tsx runner is unavailable'
}
if (-not (Test-Path -LiteralPath $CaFile)) {
  throw 'TLS CA certificate is unavailable'
}
$caText = [IO.File]::ReadAllText($CaFile)
if ($caText -notmatch '-----BEGIN CERTIFICATE-----') {
  throw 'TLS CA certificate is malformed'
}
$caText = $null

$securePassword = $null
$plainPassword = $null
try {
  $Stage = 'password-prompt'
  Write-Host 'market_data_scoring_read read-only verification'
  Write-Host 'Project: egmjrygfanjnsfldzmsy'
  Write-Host 'Username: market_data_scoring_read.egmjrygfanjnsfldzmsy'
  Write-Host 'Host: aws-1-us-east-2.pooler.supabase.com'
  Write-Host 'Database: postgres'
  Write-Host 'The password is entered locally and is not displayed.'
  $securePassword = Read-Host 'Enter the existing market_data_scoring_read password' -AsSecureString
  if (-not $securePassword -or $securePassword.Length -lt 1) {
    throw 'market-data password was not entered'
  }
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
  try {
    $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }

  $Stage = 'child-startup'
  $node = (Get-Command node.exe).Source
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $node
  $startInfo.Arguments = '"' + $TsxCli + '" "' + $VerifyScript + '"'
  $startInfo.WorkingDirectory = $Root
  $startInfo.UseShellExecute = $false
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.CreateNoWindow = $true
  $Process = New-Object System.Diagnostics.Process
  $Process.StartInfo = $startInfo
  [void]$Process.Start()

  $Stage = 'stdin-delivery'
  $Process.StandardInput.WriteLine($plainPassword)
  $Process.StandardInput.Close()
  $plainPassword = $null

  $Stage = 'child-execution'
  $stdoutTask = $Process.StandardOutput.ReadToEndAsync()
  $stderrTask = $Process.StandardError.ReadToEndAsync()
  if (-not $Process.WaitForExit($ChildTimeoutMs)) {
    Stop-MarketDataChild
    throw "market-data verifier timed out during $Stage after $ChildTimeoutMs ms"
  }
  $stdout = $stdoutTask.Result
  $stderr = $stderrTask.Result
  if ($stdout) { Write-Host $stdout }
  if ($stderr) { Write-Host $stderr }
  if ($Process.ExitCode -ne 0) {
    throw "market-data read-only verification failed during $Stage with exit code $($Process.ExitCode)"
  }
  Write-Host 'Market-data verification finished. Report written without credentials.'
} catch {
  Write-Host ("Market-data verification interrupted or failed during stage: {0}" -f $Stage)
  throw
} finally {
  Stop-MarketDataChild
  if ($plainPassword) { $plainPassword = $null }
  if ($securePassword) { $securePassword.Dispose() }
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  [GC]::Collect()
}
