import { Worker, parentPort, workerData } from "node:worker_threads";
import type { LiveCompactSettings } from "../types.js";
import { openGenerationPlanner, type EncodedBody, type GenerationPlanner, type LeaseCallback, type PlanInput } from "./generation.js";

type Request =
  | { type: "ready" }
  | { type: "prepare"; input: PlanInput }
  | { type: "retry"; id: number; failure: EncodedBody }
  | { type: "stats"; settings: LiveCompactSettings }
  | { type: "finish"; id: number; response?: EncodedBody }
  | { type: "close" };

type Reply =
  | { type: "lease"; key: string; until: number }
  | { type: "result"; ticket: number; value?: unknown; failed?: boolean };

// Only the HTTP worker owns sockets. The planner owns the SQLite connection,
// the original DSH retry closures and the ordering of request observations.
export async function runPlanningWorker() {
  const channel = parentPort!;
  const { settings, instance } = workerData;
  const lease: LeaseCallback = (key, until) => channel.postMessage({ type: "lease", key, until });
  const planner = await openGenerationPlanner(settings, instance, lease, key => lease(key, 0));
  channel.on("message", async ({ ticket, request }: { ticket: number; request: Request }) => {
    try {
      let value: unknown;
      switch (request.type) {
        case "ready": value = planner.backend; break;
        case "prepare": value = await planner.prepare(request.input); break;
        case "retry": value = await planner.retry(request.id, request.failure); break;
        case "stats": value = await planner.stats(request.settings); break;
        case "finish": planner.finish(request.id, request.response); break;
        case "close":
          try { await planner.close(); }
          finally { channel.close(); }
          return;
      }
      channel.postMessage({ type: "result", ticket, value });
    } catch {
      channel.postMessage({ type: "result", ticket, failed: true });
    }
  });
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export async function openPlanningWorker(
  settings: LiveCompactSettings, instance: string, onLease?: LeaseCallback,
): Promise<GenerationPlanner> {
  // Use the immutable bundle already loaded by this Bridge, including during
  // hot swap. Never launch a planner from a partially installed disk image.
  let active: Worker | undefined;
  let closed = false;
  let sequence = 0;
  const pending = new Map<number, PendingCall>();

  function disconnect(worker: Worker) {
    if (active !== worker) return;
    active = undefined;
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(Error("Bridge planner unavailable"));
    }
    pending.clear();
  }

  function start() {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { role: "agy-live-compact-planner", settings, instance },
      execArgv: ["--no-warnings"], stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.once("error", () => disconnect(worker));
    worker.once("exit", () => disconnect(worker));
    worker.on("message", (response: Reply) => {
      if (active !== worker) return;
      if (response.type === "lease") {
        onLease?.(response.key, response.until);
        return;
      }
      const call = pending.get(response.ticket);
      if (!call) return;
      pending.delete(response.ticket);
      clearTimeout(call.timer);
      if (response.failed) call.reject(Error("Bridge planning failed"));
      else call.resolve(response.value);
    });
    return worker;
  }

  // A stuck calculation can only retire the planner. Fail the pending plans
  // once and let the HTTP worker forward their untouched bodies. Replaying a
  // request that was already submitted could duplicate a model generation.
  async function call<T>(request: Request): Promise<T> {
    if (closed) throw Error("Bridge planner closed");
    const worker = active ??= start();
    const ticket = ++sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        disconnect(worker);
        void worker.terminate().catch(() => {});
      }, 8000);
      pending.set(ticket, { resolve: value => resolve(value as T), reject, timer });
      try {
        worker.postMessage({ ticket, request });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(ticket);
        reject(error);
      }
    });
  }

  const backend = await call<string>({ type: "ready" });
  return {
    backend,
    prepare: input => call({ type: "prepare", input }),
    retry: (id, failure) => call({ type: "retry", id, failure }),
    stats: current => call({ type: "stats", settings: current }),
    finish(id, response) {
      if (active && !closed) void call({ type: "finish", id, response }).catch(() => {});
    },
    async close() {
      closed = true;
      const worker = active;
      if (!worker) return;
      const stopped = new Promise<void>(resolve => worker.once("exit", () => resolve()));
      const timer = setTimeout(() => { void worker.terminate().catch(() => {}); }, 2000);
      worker.postMessage({ request: { type: "close" } });
      await stopped;
      clearTimeout(timer);
    },
  };
}
