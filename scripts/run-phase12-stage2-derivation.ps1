# Owner-operated Stage 2 derivation launcher.
# NOT YET AUTHORIZED for production writes.
# Prompts locally for the existing sec_ticker_ingest password.
# Does not echo, persist, or log the password or complete connection URL.

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
$CaFile = 'C:\Users\Admin\supabase-cert\prod-ca-2021.crt'
$Runner = Join-Path $Root 'scripts\run-universe-canonical-stage2.ts'
$PrewriteSql = Join-Path $Root 'docs\m5-optimization-phase12\stage2-derivation-prewrite.sql'
$PostwriteSql = Join-Path $Root 'docs\m5-optimization-phase12\stage2-derivation-postwrite.sql'
$PoolerUser = 'sec_ticker_ingest.egmjrygfanjnsfldzmsy'
$PoolerHost = 'aws-1-us-east-2.pooler.supabase.com'
$PoolerPort = '5432'
$Database = 'postgres'
$FrozenRetrievedAt = '2026-12-31T12:00:00.000Z'

function Clear-SecretBuffers {
  param(
    [ref]$PlainPassword,
    [ref]$EncodedPassword,
    [ref]$PlainUrl,
    [System.Security.SecureString]$SecurePassword
  )
  if ($PlainPassword.Value) { $PlainPassword.Value = $null }
  if ($EncodedPassword.Value) { $EncodedPassword.Value = $null }
  if ($PlainUrl.Value) { $PlainUrl.Value = $null }
  if ($SecurePassword) { $SecurePassword.Dispose() }
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_DATABASE_URL -ErrorAction SilentlyContinue
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA -ErrorAction SilentlyContinue
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_STAGE2_DERIVATION -ErrorAction SilentlyContinue
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_STAGE1_RECOVERY -ErrorAction SilentlyContinue
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_FULL_UNIVERSE -ErrorAction SilentlyContinue
  Remove-Item Env:ASSETSCORE_EVIDENCE_INGEST_THREE_CIK_CANARY -ErrorAction SilentlyContinue
  [GC]::Collect()
}

if ([Console]::IsInputRedirected) {
  throw 'Secure local password entry requires an interactive PowerShell window.'
}

if (-not (Test-Path -LiteralPath $CaFile)) {
  throw 'TLS CA certificate is unavailable'
}
$caText = [IO.File]::ReadAllText($CaFile)
if ($caText -notmatch '-----BEGIN CERTIFICATE-----') {
  throw 'TLS CA certificate is malformed'
}
$caText = $null

if (-not (Test-Path -LiteralPath $Runner)) { throw 'stage 2 derivation runner is unavailable' }
if (-not (Test-Path -LiteralPath $PrewriteSql)) { throw 'pre-write reconciliation SQL is unavailable' }
if (-not (Test-Path -LiteralPath $PostwriteSql)) { throw 'post-write reconciliation SQL is unavailable' }

$PrewriteResult = Join-Path $Root '.cache\m5-universe-companyfacts\stage2-derivation-prewrite-reconciliation.json'
if (-not (Test-Path -LiteralPath $PrewriteResult)) {
  throw 'passing SQL-editor pre-write reconciliation file is required before Stage 2 writes'
}

Set-Location -LiteralPath $Root

Write-Host 'ASSETSCORE PHASE 12 STAGE 2 DERIVATION'
Write-Host 'NOT YET AUTHORIZED'
Write-Host 'Allowlist: exact 515 remaining tickers / 512 CIKs. CAT/ORCL/ACN remain preserved.'
Write-Host 'This launcher never ingests Companyfacts, never fetches SEC data, and never publishes rankings.'
Write-Host 'Reconciliation must use the authenticated SQL-editor path, not sec_ticker_ingest.'

& npx tsx (Join-Path $Root 'scripts\evaluate-stage2-reconciliation.ts') --mode prewrite --input $PrewriteResult
if ($LASTEXITCODE -ne 0) {
  throw 'pre-write SQL-editor reconciliation failed; no write attempted'
}

& npx tsx $Runner --cache-dir '.cache/m5-universe-companyfacts' --retrieved-at $FrozenRetrievedAt
if ($LASTEXITCODE -ne 0) {
  throw 'stage 2 dry-run failed; no write attempted'
}

$securePassword = $null
$plainPassword = $null
$encodedPassword = $null
$plainUrl = $null
try {
  Write-Host 'Login: sec_ticker_ingest.egmjrygfanjnsfldzmsy'
  Write-Host 'Host: aws-1-us-east-2.pooler.supabase.com'
  Write-Host 'The password is entered locally and is not displayed.'
  $securePassword = Read-Host 'Enter the existing sec_ticker_ingest password' -AsSecureString
  if (-not $securePassword -or $securePassword.Length -lt 1) {
    throw 'restricted password was not entered'
  }

  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
  try {
    $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }

  $encodedPassword = [Uri]::EscapeDataString($plainPassword)
  $plainPassword = $null
  $plainUrl = 'postgresql://{0}:{1}@{2}:{3}/{4}' -f $PoolerUser, $encodedPassword, $PoolerHost, $PoolerPort, $Database
  $encodedPassword = $null

  $env:ASSETSCORE_EVIDENCE_INGEST_DATABASE_URL = $plainUrl
  $env:ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA = $CaFile
  $env:ASSETSCORE_EVIDENCE_INGEST_STAGE2_DERIVATION = 'phase12-stage2-derivation-515'
  $plainUrl = $null

  & npx tsx $Runner --execute-stage2-derivation --cache-dir '.cache/m5-universe-companyfacts' --retrieved-at $FrozenRetrievedAt --prewrite-reconciliation $PrewriteResult
  if ($LASTEXITCODE -ne 0) {
    throw 'stage 2 derivation did not accept every remaining ticker; post-write SQL-editor reconciliation is required'
  }

  Write-Host 'STAGE2_WRITES_COMPLETED_POSTWRITE_RECONCILIATION_REQUIRED'
  Write-Host 'Independent post-write reconciliation must now run through the authenticated Supabase SQL-editor path.'
  Write-Host 'Do not use sec_ticker_ingest, service_role, or canonical_scoring_read for reconciliation.'
  Write-Host 'Do not publish rankings or activate adapters.'
} finally {
  Clear-SecretBuffers -PlainPassword ([ref]$plainPassword) -EncodedPassword ([ref]$encodedPassword) -PlainUrl ([ref]$plainUrl) -SecurePassword $securePassword
}
