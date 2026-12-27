import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import type { WindowsProxy } from "./proxy.js";

// Read only the four WinINET settings understood by the router. The input
// pipe belongs to the Bridge worker. EOF stops the reader even on a crash.
// No scheduled task, registry writes or proxy addresses in command arguments.
const observe = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputPipe = [Console]::OpenStandardInput()
$closed = $inputPipe.ReadAsync([byte[]]::new(1), 0, 1)
$interval = [int]$env:AGY_PROXY_REFRESH_MS
do {
  $key = $null
  try {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Internet Settings')
    if (!$key) { throw 'Internet Settings unavailable' }
    $snapshot = @{
      enabled = [int]$key.GetValue('ProxyEnable', 0) -ne 0
      server = [string]$key.GetValue('ProxyServer', '')
      bypass = [string]$key.GetValue('ProxyOverride', '')
      pac = [bool]$key.GetValue('AutoConfigURL', '')
    }
    [Console]::WriteLine(($snapshot | ConvertTo-Json -Compress))
  } catch {
    [Console]::WriteLine('null')
  } finally {
    if ($key) { $key.Dispose() }
  }
} while (!$closed.Wait($interval))
`;

export function openWindowsProxyReader(interval: number) {
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", observe], {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, AGY_PROXY_REFRESH_MS: String(interval) },
  });
}

export function proxyUnavailable() {
  return Object.assign(Error("Cannot read Windows proxy settings"), { code: "WINDOWS_PROXY_UNAVAILABLE" });
}

// A live snapshot can be used synchronously by any number of requests. A
// failed read never changes the route to direct. Restart a stalled reader
// separately from request handling and discard replies from old readers.
export class WindowsProxyMonitor {
  private current?: WindowsProxy;
  private nextSample = Promise.withResolvers<void>();
  private sampledAt = 0;
  private retryDelay = 500;
  private stopReader?: () => void;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(readonly interval: number, private readonly openReader = openWindowsProxyReader) {
    this.start();
  }

  private start() {
    let child: ReturnType<typeof openWindowsProxyReader>;
    try {
      child = this.openReader(this.interval);
    } catch {
      this.restart();
      return;
    }
    const lines = createInterface({ input: child.stdout });
    const stop = () => {
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
    };
    this.stopReader = stop;
    const retry = () => {
      if (this.stopped || this.stopReader !== stop) return;
      this.stopReader = undefined;
      stop();
      this.restart();
    };
    child.on("error", retry);
    child.once("exit", retry);
    child.stdin.on("error", retry);
    lines.on("error", retry);
    child.stdout.on("error", retry);
    child.stdout.once("end", retry);
    this.timer = setTimeout(retry, 10_000).unref();
    lines.on("line", line => {
      if (this.stopReader !== stop) return;
      let value: WindowsProxy | undefined;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed?.enabled === "boolean" && typeof parsed.server === "string" &&
            typeof parsed.bypass === "string" && typeof parsed.pac === "boolean") value = parsed;
      } catch { /* A malformed snapshot is unavailable, never a direct route. */ }
      this.current = value;
      this.sampledAt = Date.now();
      this.retryDelay = 500;
      this.nextSample.resolve();
      this.nextSample = Promise.withResolvers<void>();
      clearTimeout(this.timer);
      this.timer = setTimeout(retry, this.interval + 10_000).unref();
    });
  }

  private restart() {
    clearTimeout(this.timer);
    this.current = undefined;
    this.sampledAt = 0;
    this.nextSample.resolve();
    this.nextSample = Promise.withResolvers<void>();
    this.timer = setTimeout(() => this.start(), this.retryDelay).unref();
    this.retryDelay = Math.min(10_000, this.retryDelay * 2);
  }

  async read(): Promise<WindowsProxy> {
    // Sleep/resume and a stalled reader can leave an old direct route in
    // memory. Wait for fresh data without spawning a command on this path.
    const age = Date.now() - this.sampledAt;
    if (!this.stopped && (age < 0 || age > this.interval + 1000)) {
      await this.nextSample.promise;
    }
    if (!this.current) throw proxyUnavailable();
    return this.current;
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.current = undefined;
    this.nextSample.resolve();
    this.stopReader?.();
    this.stopReader = undefined;
  }
}
