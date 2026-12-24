import http from "node:http";
import https from "node:https";
import net from "node:net";
import { hostname, portOf, type OutboundRoute } from "./proxy.js";
import { openTunnel, proxyAuthorization } from "./tunnel.js";

type ResponseHandler = (response: http.IncomingMessage) => void;
type Connected = (error: Error | null, socket?: net.Socket) => void;

// One agent per upstream and route. Node's default pool key does not include
// the proxy, its DNS policy or its authentication identity.
class RoutePool {
  private readonly agent: http.Agent;
  private readonly forward: boolean;
  private readonly pending = new Set<AbortController>();
  private inFlight = 0;
  private onDrained?: () => void;

  constructor(readonly origin: string, readonly proxy?: URL) {
    const target = new URL(origin);
    this.forward = target.protocol === "http:" && !!proxy && proxy.protocol.startsWith("http");
    const transport = (this.forward ? proxy! : target).protocol === "https:" ? https : http;
    this.agent = new transport.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, timeout: 120_000 });
    if (proxy && !this.forward) {
      // Node's async createConnection callback takes just the error on failure.
      Object.assign(this.agent, {
        createConnection: (_options: http.ClientRequestArgs, done: Connected) => this.connect(proxy, target, done),
      });
    }
  }

  private connect(proxy: URL, target: URL, done: Connected) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    this.pending.add(controller);
    const finish = () => {
      clearTimeout(timer);
      this.pending.delete(controller);
    };
    openTunnel(proxy, target, controller.signal).then(socket => {
      finish();
      done(null, socket);
    }, error => {
      finish();
      done(controller.signal.aborted ? Object.assign(Error("Proxy handshake timed out"), { code: "ETIMEDOUT" }) : error);
    });
  }

  request(target: URL, method: string, headers: http.OutgoingHttpHeaders, onResponse: ResponseHandler) {
    const endpoint = this.forward ? this.proxy! : target;
    const host = hostname(endpoint);
    if (this.forward) {
      const auth = proxyAuthorization(endpoint);
      if (auth) headers["proxy-authorization"] = auth;
    }
    const transport = endpoint.protocol === "https:" ? https : http;
    const req = transport.request({
      hostname: host,
      port: portOf(endpoint),
      method,
      path: this.forward ? target.href : target.pathname + target.search,
      servername: net.isIP(host) ? "" : host,
      agent: this.agent,
      headers,
    }, onResponse);
    this.inFlight++;
    req.once("close", () => {
      this.inFlight--;
      if (this.onDrained && !this.inFlight) this.destroy();
    });
    return req;
  }

  retire(onDrained: () => void) {
    this.onDrained = onDrained;
    if (this.inFlight === 0) this.destroy();
  }

  destroy() {
    for (const attempt of this.pending) attempt.abort();
    this.agent.destroy();
    this.onDrained?.();
    this.onDrained = undefined;
  }
}

export class BridgeTransport {
  private readonly active = new Map<string, RoutePool>();
  private readonly draining = new Set<RoutePool>();

  request(
    slot: string, target: URL, route: OutboundRoute, method: string,
    headers: http.OutgoingHttpHeaders, onResponse: ResponseHandler,
  ): http.ClientRequest {
    let pool = this.active.get(slot);
    if (!pool || pool.origin !== target.origin || pool.proxy?.href !== route.proxy?.href) {
      if (pool) {
        const previous = pool;
        this.draining.add(previous);
        previous.retire(() => this.draining.delete(previous));
      }
      pool = new RoutePool(target.origin, route.proxy);
      this.active.set(slot, pool);
    }
    return pool.request(target, method, headers, onResponse);
  }

  close() {
    for (const pool of this.active.values()) pool.destroy();
    for (const pool of this.draining) pool.destroy();
    this.active.clear();
    this.draining.clear();
  }
}
