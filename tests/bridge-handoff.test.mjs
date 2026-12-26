import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildHost } from "../scripts/build.mjs";

const mixedDigest = "ab3baf98ad65896a80d644d3f09386aeb785bc332293eff5967ee4d3066809e6";

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "Bridge handoff "));
  const health = {
    ok: true, service: "agy-live-compact-bridge", owner: "startup", version: "1.3.0",
    pid: process.pid, instance: randomUUID(), workerStartedAt: new Date().toISOString(),
    activeRequests: 0, idleMs: 3000, liveUpgrade: true, bundleDigest: mixedDigest,
  };
  const server = http.createServer((req, res) => res.end(JSON.stringify(health)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, health, port: server.address().port };
}

test("only the mixed startup worker may be considered without a PID record", async t => {
  const { dir, port, health } = await fixture(t);
  const result = await buildHost({
    entryPoints: ["src/surfaces/bridge-manager.ts"], platform: "node", format: "esm", bundle: true, write: false,
  });
  const manager = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
  const candidate = () => manager.probeStartupCandidate(port, dir, health.instance);
  assert.equal((await manager.probeBridgeHealth(port, 1000, dir)).alive, false);
  assert.equal((await candidate()).missingRecord, true);
  assert.equal((await manager.probeStartupCandidate(port, dir, randomUUID())).alive, false);
  health.bundleDigest = "28dd07bac96c2105b3153083d69f357ef4cd3b776f582c0ea28e6303c0d59f7e";
  assert.equal((await candidate()).missingRecord, true);
  health.bundleDigest = "a".repeat(64);
  assert.equal((await candidate()).alive, false);
  health.bundleDigest = mixedDigest;
  fs.writeFileSync(path.join(dir, "bridge.pid"), "invalid");
  assert.equal((await candidate()).alive, false);
});

test("Windows migration rechecks the listener, disk image, idle state and worker identity", {
  skip: process.platform !== "win32",
}, async t => {
  const { dir, health, port } = await fixture(t);
  const spec = {
    dir, port, id: health.instance, node: path.join(dir, "node.exe"), phase: "on",
    bundle: path.join(dir, "agy-live-compact.mjs"), taskDigest: "b".repeat(64),
  };
  fs.writeFileSync(spec.bundle, "test");
  fs.writeFileSync(path.join(dir, "bridge-login.json"), JSON.stringify(spec));
  const expected = {
    pid: health.pid, digest: createHash("sha256").update("test").digest("hex"),
    startedAt: health.workerStartedAt, workerDigest: mixedDigest, missingRecord: true,
  };
  // Exercise the actual PowerShell guard with synthetic OS data. Extract only
  // the handoff block, and replace the process operation before executing it.
  const source = fs.readFileSync(new URL("../src/bridge/windows-login.ts", import.meta.url), "utf8");
  const guard = source.split("if ($operation -eq 'retire-old') {")[1].split("if ($operation -eq 'upgrade')")[0]
    .replace("$child.Kill()", "$null = 0")
    .replaceAll("Get-CimInstance", "Mock-Cim")
    .replaceAll("Invoke-CimMethod", "Mock-Sid")
    .replaceAll("Get-Process", "Mock-Child");
  assert.doesNotMatch(guard, /\.Kill\(|Get-Process|Get-CimInstance|Schedule\.Service/);
  const script = `
    $ErrorActionPreference = 'Stop'
    $spec = $env:TEST_SPEC | ConvertFrom-Json
    $sid = 'test'
    $installedDigest = $spec.taskDigest
    $url = 'http://127.0.0.1:' + $spec.port
    $state = 'published'
    function Inspect-Login { return 'published' }
    function Mock-Child { return @{ Id = $expected.pid; HasExited = $false } }
    function Mock-Sid { return @{ Sid = $sid } }
    function Mock-Cim($ClassName, $Namespace, $Filter) {
      if ($ClassName -eq 'MSFT_NetTCPConnection') { return @{ OwningProcess = [int]$env:TEST_LISTENER } }
      $role = if ($Filter -eq 'ProcessId=1') { 'bridge-supervise' } else { 'bridge-login' }
      $line = $spec.node + ' --no-warnings ' + $spec.bundle + ' ' + $role + ' ' + $spec.id + ' ' + $spec.dir
      return @{ ParentProcessId = 1; ExecutablePath = $spec.node; CreationDate = 1; CommandLine = $line }
    }
    & {${guard}`;
  async function check(listener = health.pid) {
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, TEST_SPEC: JSON.stringify(spec), TEST_LISTENER: String(listener), AGY_BRIDGE_HANDOFF: JSON.stringify(expected) },
      windowsHide: true, timeout: 10000,
    });
    return stdout.trim();
  }
  assert.equal(await check(1), "conflict");
  assert.equal(await check(), "retired");
  health.activeRequests = 1;
  assert.equal(await check(), "busy");
  health.activeRequests = 0;
  health.liveUpgrade = false;
  health.bundleDigest = expected.workerDigest = expected.digest;
  expected.missingRecord = false;
  fs.writeFileSync(path.join(dir, "bridge.pid"), JSON.stringify({
    host: "127.0.0.1", pid: health.pid, port, instance: spec.id, startedAt: expected.startedAt,
  }));
  assert.equal(await check(), "retired");
  fs.writeFileSync(spec.bundle, "changed");
  assert.equal(await check(), "conflict");
});
