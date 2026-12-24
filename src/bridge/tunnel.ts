import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { hostname, portOf } from "./proxy.js";

function failure(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function waitConnected(socket: net.Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    function finish() {
      socket.off(event, ready);
      socket.off("error", fail);
      socket.off("close", fail);
    }
    function ready() {
      finish();
      resolve();
    }
    function fail(error?: Error | boolean) {
      finish();
      reject(error instanceof Error ? error : failure("EPROXYCLOSED"));
    }
    socket.once(event, ready);
    socket.once("error", fail);
    socket.once("close", fail);
  });
}

export function proxyAuthorization(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeURIComponent(proxy.username);
  const password = decodeURIComponent(proxy.password);
  return "Basic " + Buffer.from(user + ":" + password).toString("base64");
}

function connectViaHttp(proxy: URL, target: URL, signal: AbortSignal): Promise<net.Socket> {
  const authority = target.hostname + ":" + portOf(target);
  const headers: http.OutgoingHttpHeaders = { host: authority };
  const auth = proxyAuthorization(proxy);
  if (auth) headers["proxy-authorization"] = auth;
  const transport = proxy.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request({
      hostname: hostname(proxy), port: portOf(proxy), method: "CONNECT", path: authority,
      headers, agent: false, signal,
      servername: net.isIP(hostname(proxy)) ? "" : hostname(proxy),
    });
    req.once("error", reject);
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(failure(res.statusCode === 407 ? "EPROXYAUTH" : "EPROXYCONNECT"));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

// SOCKS replies have variable lengths and can arrive in arbitrary TCP fragments.
function readBytes(socket: net.Socket, count: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function finish() {
      socket.off("readable", receive);
      socket.off("close", closed);
      socket.off("end", closed);
      socket.off("error", closed);
    }
    function closed() {
      finish();
      reject(failure("EPROXYCLOSED"));
    }
    function receive() {
      const bytes: Buffer | null = socket.read(count);
      if (bytes) {
        finish();
        resolve(bytes);
      } else if (socket.destroyed || socket.readableEnded) {
        closed();
      }
    }
    socket.on("readable", receive);
    socket.once("close", closed);
    socket.once("end", closed);
    socket.once("error", closed);
    receive();
  });
}

function sized(value: string): Buffer {
  const bytes = Buffer.from(value);
  if (!bytes.length || bytes.length > 255) throw failure("EPROXYFORMAT");
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

function socksAddress(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (!net.isIPv6(host)) return Buffer.concat([Buffer.from([3]), sized(host)]);
  const normalized = hostname(new URL("http://[" + host + "]"));
  const [front, back] = normalized.split("::");
  const left = front ? front.split(":") : [];
  const right = back ? back.split(":") : [];
  const words = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const address = Buffer.alloc(17);
  address[0] = 4;
  words.forEach((v, idx) => address.writeUInt16BE(parseInt(v, 16), 1 + idx * 2));
  return address;
}

async function connectViaSocks(proxy: URL, target: URL, signal: AbortSignal): Promise<net.Socket> {
  const host = hostname(target);
  const address = proxy.protocol === "socks5:" && !net.isIP(host)
    ? (await lookup(host)).address : host;
  signal.throwIfAborted();
  // Detach cancellation before handing this socket to TLS. Aborting a signal
  // on the underlying stream after wrapping it can emit a late TLS error.
  const socket = net.connect({ host: hostname(proxy), port: portOf(proxy) });
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await waitConnected(socket, "connect");
    const method = proxy.username || proxy.password ? 2 : 0;
    socket.write(Buffer.from([5, 1, method]));
    const hello = await readBytes(socket, 2);
    if (hello[0] !== 5 || hello[1] !== method) throw failure("EPROXYAUTH");
    if (method === 2) {
      const username = sized(decodeURIComponent(proxy.username));
      const password = sized(decodeURIComponent(proxy.password));
      socket.write(Buffer.concat([Buffer.from([1]), username, password]));
      const ack = await readBytes(socket, 2);
      if (ack[0] !== 1 || ack[1] !== 0) throw failure("EPROXYAUTH");
    }
    const port = Buffer.alloc(2);
    port.writeUInt16BE(portOf(target));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(address), port]));
    const response = await readBytes(socket, 4);
    if (response[0] !== 5 || response[1] !== 0 || response[2] !== 0) throw failure("EPROXYCONNECT");
    let length: number;
    switch (response[3]) {
      case 1: length = 4; break;
      case 4: length = 16; break;
      case 3: length = (await readBytes(socket, 1))[0]!; break;
      default: throw failure("EPROXYFORMAT");
    }
    await readBytes(socket, length + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function openTunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<net.Socket> {
  const socket = proxy.protocol.startsWith("socks")
    ? await connectViaSocks(proxy, target, signal)
    : await connectViaHttp(proxy, target, signal);
  try {
    signal.throwIfAborted();
    if (target.protocol === "http:") return socket;
    const host = hostname(target);
    const secure = tls.connect({
      socket, host, servername: net.isIP(host) ? undefined : host,
      ALPNProtocols: ["http/1.1"],
    });
    const abort = () => secure.destroy();
    signal.addEventListener("abort", abort, { once: true });
    try {
      await waitConnected(secure, "secureConnect");
      return secure;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
