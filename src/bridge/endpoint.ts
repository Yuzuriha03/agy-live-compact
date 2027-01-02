import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BRIDGE_DRAIN_MS } from "./lifecycle.js";

export function privateWorkerChannel() {
  let prefix = path.join(os.tmpdir(), "agy-");
  // Darwin's sockaddr_un.sun_path has 104 bytes including its terminator.
  if (process.platform === "darwin" && Buffer.byteLength(prefix + "XXXXXX/bridge.sock") >= 104) {
    prefix = "/tmp/agy-";
  }
  const directory = process.platform === "win32" ? undefined : mkdtempSync(prefix);
  const socketPath = directory ? path.join(directory, "bridge.sock") : "\\\\.\\pipe\\agy-live-compact-" + randomUUID();
  return {
    socketPath,
    remove() {
      if (!directory) return;
      try {
        if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) rmSync(socketPath, { force: true });
        rmdirSync(directory);
      } catch {
        // No recursive removal if an unexpected file was placed in the directory.
      }
    },
  };
}

async function reserveLoopback(server: net.Server, port: number) {
  // Bind the actual listener directly in the dynamic range. A handoff must
  // either acquire the original address or leave ownership to the other client.
  for (let attempt = 0; ; attempt++) {
    const candidate = port === 0 ? randomInt(49152, 65536) : port;
    try {
      server.listen({ host: "127.0.0.1", port: candidate, exclusive: true });
      await once(server, "listening");
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const unavailable = code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");
      if (port !== 0 || !unavailable || attempt >= 15) throw error;
    }
  }
}

/**
 * Reserve one loopback address for the duration of an AGY launch. Worker
 * replacement never returns that port to the OS. Only sockets that have not
 * sent data to a worker can wait for a replacement.
 */
export async function openClientEndpoint(port = 0) {
  let socketPath: string | undefined;
  const pending = new Set<net.Socket>();
  const peers = new Map<net.Socket, net.Socket>();
  const sockets = new Set<net.Socket>();
  let closing: Promise<void> | undefined;

  function attach(client: net.Socket) {
    if (!socketPath || client.destroyed || peers.has(client)) return;
    const worker = net.connect(socketPath);
    peers.set(client, worker);
    worker.once("error", () => {
      // The pipe can disappear before the owner receives the worker exit.
      // A still-paused client keeps its original deadline for the next bind.
      if (peers.get(client) === worker && !pending.has(client)) client.destroy();
    });
    worker.once("close", () => {
      if (peers.get(client) !== worker) return;
      peers.delete(client);
      if (client.destroyed || pending.has(client)) return;
      client.end();
      client.setTimeout(1000, () => client.destroy());
    });
    worker.once("connect", () => {
      if (client.destroyed || closing || peers.get(client) !== worker) {
        worker.destroy();
        return;
      }
      // Once piping starts this socket can never be assigned to another worker.
      pending.delete(client);
      client.setTimeout(0);
      client.pipe(worker);
      worker.pipe(client);
    });
  }

  const server = net.createServer({ pauseOnConnect: true }, client => {
    if (closing || pending.size >= 64) {
      client.destroy();
      return;
    }
    sockets.add(client);
    client.once("error", () => client.destroy());
    client.once("close", () => {
      peers.get(client)?.destroy();
      peers.delete(client);
      pending.delete(client);
      sockets.delete(client);
    });
    client.setTimeout(12_000, () => client.destroy());
    pending.add(client);
    attach(client);
  });

  const reservedPort = await reserveLoopback(server, port);

  async function drain(workerClosed: Promise<void>) {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    for (const client of pending) client.destroy();
    const timer = setTimeout(() => {
      for (const client of sockets) client.destroy();
    }, BRIDGE_DRAIN_MS);
    try {
      // A rejected worker shutdown must not cancel the client drain deadline.
      const [, worker] = await Promise.allSettled([stopped, workerClosed]);
      if (worker.status === "rejected") throw worker.reason;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    port: reservedPort,
    onListening(file: string) {
      if (closing) return;
      socketPath = file;
      for (const client of pending) {
        peers.get(client)?.destroy();
        peers.delete(client);
        attach(client);
      }
    },
    onUnavailable(file: string) {
      if (file !== socketPath) return;
      socketPath = undefined;
      if (closing) return;
      for (const client of pending) {
        peers.get(client)?.destroy();
        peers.delete(client);
      }
    },
    close(workerClosed: Promise<void>) {
      return closing ??= drain(workerClosed);
    },
  };
}
