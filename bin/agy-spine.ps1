param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$AgyArgs
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bundle = Join-Path (Split-Path -Parent $ScriptDir) "dist\agy-live-compact.mjs"
& node --no-warnings $Bundle cli bridge run -- @AgyArgs
exit $LASTEXITCODE
