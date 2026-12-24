param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$AgyArgs
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bundle = Join-Path (Split-Path -Parent $ScriptDir) "dist\agy-live-compact.mjs"
$Port = if ($env:SPINE_GATEWAY_PORT) { $env:SPINE_GATEWAY_PORT } else { "18765" }

node --no-warnings $Bundle cli bridge start | Out-Null
$env:CLOUD_CODE_URL = "http://127.0.0.1:$Port"
$env:GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:$Port"

& agy @AgyArgs
