import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { promisify } from "node:util";

export interface LoginSpec {
  id: string;
  port: number;
  dir: string;
  bundle: string;
  node: string;
  taskDigest?: string;
}

type LoginAction = "install" | "resume" | "run" | "publish" | "remove" | "inspect" | "upgrade" | "retire-old";
type LoginState = "absent" | "owned" | "published" | "conflict" | "retired" | "busy";

// The task must be able to restore the user endpoint even after an offline
// uninstall removes the entire plugin. Share the same ownership checks with
// the interactive manager. No values from the spec are evaluated as code.
const common = String.raw`
$ErrorActionPreference = 'Stop'
$spec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = 'AGY Live Compact Bridge (' + $sid + ')'
$url = 'http://127.0.0.1:' + $spec.port
$description = 'AGY Live Compact Bridge ' + $spec.id + ' at ' + $url
$exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$prefix = '-NoProfile -NonInteractive -WindowStyle Hidden -Command ' + [char]34
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')

function Find-LoginTask {
  try { return $folder.GetTask($name) }
  catch {
    if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
    return $null
  }
}

function Is-CurrentUser([string]$account) {
  if ($account -ceq $sid) { return $true }
  if (!$account) { return $false }
  try {
    return [Security.Principal.NTAccount]::new($account).Translate([Security.Principal.SecurityIdentifier]).Value -ceq $sid
  } catch { return $false }
}

function Is-Owned($task) {
  if (!$task -or $task.Name -cne $name) { return $false }
  $def = $task.Definition
  if ($def.Actions.Count -ne 1 -or $def.Triggers.Count -ne 1 -or
      $def.RegistrationInfo.Description -cne $description -or $def.Settings.Hidden -or
      $def.Principal.LogonType -ne 3 -or $def.Principal.RunLevel -ne 0 -or
      !(Is-CurrentUser $def.Principal.UserId)) { return $false }
  $trigger = $def.Triggers.Item(1)
  $step = $def.Actions.Item(1)
  $actual = $step.Arguments.Replace([string][char]13, '')
  $sameAction = [string]::Equals($actual, $expectedArgs.Replace([string][char]13, ''), [StringComparison]::Ordinal)
  if (!$sameAction -and $installedDigest) {
    # A newer plugin can retire a previous version's exact task definition.
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($actual))
      $sameAction = [BitConverter]::ToString($hash).Replace('-', '') -eq $installedDigest
    } finally { $sha.Dispose() }
  }
  return ($trigger.Type -eq 9 -and (Is-CurrentUser $trigger.UserId) -and
          $step.Type -eq 0 -and !$step.WorkingDirectory -and
          [string]::Equals($step.Path, $exe, [StringComparison]::OrdinalIgnoreCase) -and
          $sameAction)
}

function User-Endpoint {
  # Compare the actual value, never the expansion of another user's setting.
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (!$key) { return $null }
  try {
    $value = $key.GetValue('CLOUD_CODE_URL', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -ne $value -and $key.GetValueKind('CLOUD_CODE_URL') -ne [Microsoft.Win32.RegistryValueKind]::String) {
      return 'foreign'
    }
    return $value
  } finally { $key.Dispose() }
}

function Restore-Endpoint {
  if ([string]::Equals((User-Endpoint), $url, [StringComparison]::Ordinal)) {
    [Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', $null, 'User')
  }
}
`;

// This is the task's only action. The argument is one quoted PowerShell
// command. Paths travel as data and are passed as separate native arguments.
const onLogin = String.raw`
$expectedArgs = $prefix + [Environment]::GetCommandLineArgs()[-1] + [char]34
$task = Find-LoginTask
if (!(Is-Owned $task)) { exit 0 }

function Missing-Plugin {
  $manifest = Join-Path (Split-Path (Split-Path $spec.bundle -Parent) -Parent) 'plugin.json'
  $journal = Join-Path $spec.dir 'bridge-login.json'
  foreach ($file in @($spec.bundle, $manifest, $spec.node, $journal)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { return $true }
  }
  try {
    $state = [IO.File]::ReadAllText($journal) | ConvertFrom-Json
    return ($state.id -cne $spec.id -or $state.phase -eq 'off')
  } catch { return $true }
}

for ($attempt = 0; $attempt -lt 4; $attempt++) {
  if (Missing-Plugin) {
    Start-Sleep -Seconds 2
    if (Missing-Plugin) { break }
  }
  $task = Find-LoginTask
  if (!(Is-Owned $task)) { exit 0 }
  if (!$task.Enabled) { break }
  # Release the interactive task host immediately. The supervisor and its
  # worker must not share a console with PowerShell or Windows Terminal.
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $spec.node
  $start.WorkingDirectory = $spec.dir
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $quote = [char]34
  $start.Arguments = '--no-warnings ' + $quote + $spec.bundle + $quote + ' bridge-supervise ' + $spec.id + ' ' + $quote + $spec.dir + $quote
  try {
    $supervisor = [Diagnostics.Process]::Start($start)
    $supervisor.Dispose()
    exit 0
  } catch { Start-Sleep -Seconds 1 }
}
if (Is-Owned (Find-LoginTask)) {
  # A stopped task may leave a PID record even though no process owns the
  # old address. Use only fixed filenames and only this installation's IDs.
  $record = Join-Path $spec.dir 'bridge.pid'
  $journal = Join-Path $spec.dir 'bridge-login.json'
  $lock = Join-Path $spec.dir 'bridge-wiring.lock'
  $held = $false
  if (Test-Path -LiteralPath $spec.dir -PathType Container) {
    for ($retry = 0; $retry -lt 100; $retry++) {
      try {
        $file = [IO.File]::Open($lock, 'CreateNew', 'Write', 'None')
        try {
          $bytes = [Text.Encoding]::ASCII.GetBytes([string]$PID)
          $file.Write($bytes, 0, $bytes.Length)
          $held = $true
        } finally { $file.Dispose() }
        break
      } catch [IO.IOException] { Start-Sleep -Milliseconds 120 }
    }
  }
  try {
    if (!(Is-Owned (Find-LoginTask))) { exit 0 }
    Restore-Endpoint
    if (Is-Owned (Find-LoginTask)) { $folder.DeleteTask($name, 0) }
    if (!$held) { exit 0 }
    try {
      if (Test-Path -LiteralPath $record -PathType Leaf) {
        $listener = [IO.File]::ReadAllText($record) | ConvertFrom-Json
        if ($listener.instance -ceq $spec.id -and $listener.port -eq $spec.port -and
            !(Get-Process -Id $listener.pid -ErrorAction SilentlyContinue)) { [IO.File]::Delete($record) }
      }
      if (Test-Path -LiteralPath $journal -PathType Leaf) {
        $current = [IO.File]::ReadAllText($journal) | ConvertFrom-Json
        if ($current.id -ceq $spec.id -and $current.port -eq $spec.port) { [IO.File]::Delete($journal) }
      }
    } catch { }
  } finally {
    if ($held -and [IO.File]::ReadAllText($lock) -ceq [string]$PID) { [IO.File]::Delete($lock) }
  }
}
exit 0
`;

const manage = String.raw`
function Inspect-Login {
  $task = Find-LoginTask
  $value = User-Endpoint
  if ([Environment]::GetEnvironmentVariable('CLOUD_CODE_URL', 'Machine')) { return 'conflict' }
  if (!$task) {
    if ($null -ne $value) { return 'conflict' }
    return 'absent'
  }
  if (!(Is-Owned $task) -or !$task.Enabled) { return 'conflict' }
  if ($null -eq $value) { return 'owned' }
  if ($value -ceq $url) { return 'published' }
  return 'conflict'
}

function Register-Login {
  $def = $scheduler.NewTask(0)
  $def.RegistrationInfo.Description = $description
  $def.Principal.UserId = $sid
  $def.Principal.LogonType = 3  # TASK_LOGON_INTERACTIVE_TOKEN
  $def.Principal.RunLevel = 0   # TASK_RUNLEVEL_LUA
  $def.Settings.Hidden = $false
  $def.Settings.AllowDemandStart = $true
  $def.Settings.DisallowStartIfOnBatteries = $false
  $def.Settings.StopIfGoingOnBatteries = $false
  $def.Settings.ExecutionTimeLimit = 'PT0S'
  $def.Settings.MultipleInstances = 2  # TASK_INSTANCES_IGNORE_NEW
  $trigger = $def.Triggers.Create(9)   # TASK_TRIGGER_LOGON
  $trigger.UserId = $sid
  $step = $def.Actions.Create(0)       # TASK_ACTION_EXEC
  $step.Path = $exe
  $step.Arguments = $expectedArgs
  try {
    # TASK_CREATE only. A task appearing after the check wins the race.
    $null = $folder.RegisterTaskDefinition($name, $def, 2, $sid, $null, 3)
  } catch {
    $hr = $_.Exception.GetBaseException().HResult
    if ($hr -eq -2147024891) { return 'denied' }
    if ($hr -eq -2147024713) { return 'conflict' }
    throw
  }
  try {
    $task = Find-LoginTask
    if (!(Is-Owned $task)) { return 'conflict' }
    # A paused AGY service can still own its verified, pass-through
    # listener. Reuse it and register only the next logon in that case.
    if ($operation -ne 'resume') { return 'launch-owned' }
    return 'owned'
  } catch {
    if (Is-Owned (Find-LoginTask)) { $folder.DeleteTask($name, 0) }
    throw
  }
}

if ($operation -eq 'remove') {
  # With no task the caller supplies the original spec from its trusted
  # installation journal. A different task at this name is never touched.
  $task = Find-LoginTask
  Restore-Endpoint
  if ($task) {
    if (!(Is-Owned (Find-LoginTask))) { return 'conflict' }
    $folder.DeleteTask($name, 0)
  }
  if ((User-Endpoint) -ceq $url -or (Is-Owned (Find-LoginTask))) { return 'conflict' }
  return 'absent'
}

$state = Inspect-Login
if ($operation -eq 'inspect') { return $state }
if ($operation -eq 'retire-old') {
  # One-time handoff from installations predating private worker upgrades.
  # Only an idle child of this registration's original supervisor may exit.
  if ($state -ne 'published') { return 'conflict' }
  $expected = $env:AGY_BRIDGE_HANDOFF | ConvertFrom-Json
  $file = Join-Path $spec.dir 'bridge.pid'
  function Test-Record {
    if ($expected.missingRecord) { return !(Test-Path -LiteralPath $file) }
    $record = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    return ($record.instance -ceq $spec.id -and $record.port -eq $spec.port -and
            $record.pid -eq $expected.pid -and $record.host -eq '127.0.0.1' -and
            $record.startedAt -ceq $expected.startedAt)
  }
  # Never use a PID supplied by HTTP to choose a process. Pin the sole
  # loopback listener, then verify both members of the sign-in process tree.
  $filter = "LocalAddress='127.0.0.1' AND State=2 AND LocalPort=" + [int]$spec.port
  $listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter $filter)
  if ($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne $expected.pid -or !(Test-Record)) { return 'conflict' }
  $child = Get-Process -Id ([int]$listeners[0].OwningProcess)
  $null = $child.Handle
  $worker = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $child.Id)
  $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$worker.ParentProcessId)
  $start = $spec.node + ' --no-warnings ' + $spec.bundle + ' '
  $tail = ' ' + $spec.id + ' ' + $spec.dir
  if ($worker.ExecutablePath -ine $spec.node -or $parent.ExecutablePath -ine $spec.node -or
      (Invoke-CimMethod -InputObject $worker -MethodName GetOwnerSid).Sid -cne $sid -or
      (Invoke-CimMethod -InputObject $parent -MethodName GetOwnerSid).Sid -cne $sid -or
      $parent.CreationDate -gt $worker.CreationDate -or
      $worker.CommandLine.Replace([string][char]34, '') -ine ($start + 'bridge-login' + $tail) -or
      $parent.CommandLine.Replace([string][char]34, '') -ine ($start + 'bridge-supervise' + $tail)) { return 'conflict' }
  $journal = [IO.File]::ReadAllText((Join-Path $spec.dir 'bridge-login.json')) | ConvertFrom-Json
  if ($journal.phase -ne 'on' -or $journal.id -cne $spec.id -or $journal.port -ne $spec.port -or
      $journal.node -cne $spec.node -or $journal.bundle -cne $spec.bundle -or $journal.dir -cne $spec.dir -or
      $journal.taskDigest -cne $installedDigest -or (Inspect-Login) -ne 'published') { return 'conflict' }
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash([IO.File]::ReadAllBytes($spec.bundle))
    if ([BitConverter]::ToString($hash).Replace('-', '') -ine $expected.digest) { return 'conflict' }
  } finally { $sha.Dispose() }
  $request = [Net.HttpWebRequest]::Create($url + '/healthz')
  $request.Proxy = $null
  $request.AllowAutoRedirect = $false
  $request.KeepAlive = $false
  $request.Timeout = 1500
  $response = $request.GetResponse()
  try {
    if ([int]$response.StatusCode -ne 200) { return 'conflict' }
    $reader = [IO.StreamReader]::new($response.GetResponseStream())
    $health = $reader.ReadToEnd() | ConvertFrom-Json
  } finally { $response.Dispose() }
  if ($health.ok -ne $true -or $health.service -cne 'agy-live-compact-bridge' -or $health.owner -cne 'startup' -or
      $health.instance -cne $spec.id -or $health.pid -ne $child.Id -or [bool]$health.liveUpgrade -ne $expected.missingRecord -or
      $health.workerStartedAt -cne $expected.startedAt -or $health.bundleDigest -cne $expected.workerDigest -or
      $child.HasExited -or !(Test-Record)) { return 'conflict' }
  if (($health.activeRequests -isnot [int] -and $health.activeRequests -isnot [long]) -or $health.activeRequests -ne 0 -or
      ($health.idleMs -isnot [int] -and $health.idleMs -isnot [long]) -or $health.idleMs -lt 1500) { return 'busy' }
  $child.Kill()
  return 'retired'
}
if ($operation -eq 'upgrade') {
  if ($state -ne 'published') { return $state }
  $task = Find-LoginTask
  if (!(Is-Owned $task)) { return 'conflict' }
  $def = $task.Definition
  $step = $def.Actions.Item(1)
  if ($step.Arguments.Replace([string][char]13, '') -cne $expectedArgs.Replace([string][char]13, '')) {
    $step.Arguments = $expectedArgs
    # TASK_UPDATE changes only this already-owned registration.
    $null = $folder.RegisterTaskDefinition($name, $def, 4, $sid, $null, 3)
  }
  $installedDigest = $null
  if (!(Is-Owned (Find-LoginTask))) { throw 'Bridge task update did not persist' }
  return Inspect-Login
}
if ($operation -eq 'install' -or $operation -eq 'resume') {
  if ($state -ne 'absent') { return 'conflict' }
  return Register-Login
}
if ($state -ne 'owned' -and $state -ne 'published') { return $state }
if ($operation -eq 'run') {
  $task = Find-LoginTask
  if (!(Is-Owned $task)) { return 'conflict' }
  if ($state -eq 'published' -and $task.State -ne 4 -and $task.State -ne 2) { return 'launch-published' }
} elseif ($operation -eq 'publish' -and $state -eq 'owned') {
  if ((Inspect-Login) -ne 'owned') { return 'conflict' }
  [Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', $url, 'User')
}
return Inspect-Login
`;

function launchSource({ id, port, dir, bundle, node }: LoginSpec) {
  const payload = Buffer.from(JSON.stringify({ id, port, dir, bundle, node })).toString("base64");
  const shared = "$payload = '" + payload + "'\n" + common;
  return { shared, command: shared + onLogin };
}

export function loginTaskDigest(spec: LoginSpec) {
  const args = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + launchSource(spec).command + '"';
  return createHash("sha256").update(args.replaceAll("\r", "")).digest("hex");
}

export async function windowsLogin(
  action: LoginAction, spec: LoginSpec,
  handoff?: { pid: number; startedAt: string; digest: string; workerDigest: string; missingRecord: boolean },
): Promise<LoginState> {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== "win32" || !systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
    throw Error("Windows Task Scheduler is unavailable");
  }
  const { id, port, dir, bundle, node } = spec;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      ![dir, node, bundle].every(file => /^[a-z]:[\\/]/i.test(file) && !/[\x00-\x1f"]/.test(file)) ||
      path.basename(node).toLowerCase() !== "node.exe" || path.basename(bundle) !== "agy-live-compact.mjs") {
    throw Error("Invalid Bridge login specification");
  }

  const { shared, command } = launchSource(spec);
  const script = [
    shared,
    "$installedDigest = $env:AGY_LOGIN_DIGEST",
    "$operation = $env:AGY_LOGIN_ACTION",
    "$command = @'",
    command,
    "'@",
    "$expectedArgs = $prefix + $command + [char]34",
    manage,
  ].join("\n");
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
    windowsHide: true, timeout: 12_000,
    env: {
      ...process.env, AGY_LOGIN_ACTION: action, AGY_LOGIN_DIGEST: spec.taskDigest ?? "",
      AGY_BRIDGE_HANDOFF: handoff ? JSON.stringify(handoff) : "",
    },
  });
  const state = stdout.trim();
  // Starting a scheduled console action from an interactive desktop can
  // briefly flash a window. Launch directly after the ownership check, and
  // keep the supervisor independent of the manager's stdout and MCP pipes.
  if (state === "launch-owned" || state === "launch-published") {
    const child = spawn(node, ["--no-warnings", bundle, "bridge-supervise", id, dir], {
      cwd: dir, stdio: "ignore", windowsHide: true, detached: true,
    });
    await once(child, "spawn");
    child.unref();
    return state === "launch-owned" ? "owned" : "published";
  }
  if (state === "denied") {
    throw Object.assign(Error("Windows Task Scheduler denied registration (EACCES)"), { code: "EACCES" });
  }
  if (state === "absent" || state === "owned" || state === "published" || state === "conflict" ||
      state === "retired" || state === "busy") return state;
  throw Error("Unexpected Windows Task Scheduler response");
}
