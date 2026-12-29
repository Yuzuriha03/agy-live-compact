import { AsyncLocalStorage } from "node:async_hooks";
import { installHybrid, type ContextTool } from "../upstream/penro-host.js";
import type { PenroSessionController } from "../upstream/penro-fold.js";
import { offload, pendingIngressMetrics, prepareOffload } from "../upstream/penro-ingress.js";
import { priceNotice, revisionPlan } from "../upstream/penro-revisions.js";
import type { LiveCompactSettings } from "../types.js";
import { withShadowDirectory } from "./dsh-shadow.js";
import { createUserMessage } from "./dsh-planner.js";
import { weakToken } from "../upstream/penro-ingress-kind.js";
import { archiveIngress, type IngressArchive, type IngressMessage } from "./ingress-vault.js";

type Ingress = Parameters<typeof offload>;
type ToolExec = Ingress[1] & { definition?: object; token?: unknown };
type Decision = { kind: "accept"; content?: NonNullable<ReturnType<typeof offload>>["content"] };
type PreExecute = (exec: ToolExec, next: () => void) => void;
type PostExecute = (exec: ToolExec, result: Ingress[2], next: () => Decision) => Promise<Decision>;
type Agent = { session: { id?: string } };
interface Binding {
  agent: Agent;
  penro?: PenroSessionController | Ingress[3];
  settings?: LiveCompactSettings | Ingress[4];
  ingress?: Ingress[0];
  definition?: object;
  name?: string;
  appendOnly?: boolean;
}

// The DSH registration belongs to the process. Its live agent and tool
// definition belong to just one AGY callback, including across awaits.
const bindings = new AsyncLocalStorage<Binding>();
function active() {
  const binding = bindings.getStore();
  if (!binding) throw Error("No active Live Compact session");
  return binding;
}

let contextTool: ContextTool;
let preExecute: PreExecute;
let postExecute: PostExecute;
let guard: (exec: object) => string | undefined;
const tools = {
  register(tool: ContextTool) {
    contextTool = tool;
  },
  get(name: string, agent?: Agent) {
    if (contextTool?.name === name) return contextTool;
    const binding = bindings.getStore();
    if (binding && binding.agent === agent && binding.name === name) return binding.definition;
  },
  guard(check: typeof guard) {
    guard = check;
  },
  ctx: {
    on(event: string, callback: PreExecute | PostExecute) {
      if (event === "tools/pre-execute") preExecute = callback as PreExecute;
      else if (event === "tools/post-execute") postExecute = callback as PostExecute;
      else throw Error("Unsupported DSH tool event: " + event);
    },
  },
};

interface PreparedRequest {
  sessionId: string;
  messages: Array<{ content: Array<{ type: string; text?: string }>; source?: { kind?: string } }>;
}
const llm = { stream: (request: PreparedRequest) => request };
const requests = new WeakSet<object>();
const engine = {
  ctx: {
    tokenMeter: {
      measure: () => active().ingress!.ctx.tokenMeter.measure(),
      estimateMessage: (message: IngressMessage) => active().ingress!.ctx.tokenMeter.estimateMessage(message),
    },
  },
  hostService(name: string) {
    if (name === "tools") return tools;
    if (name === "llm") return llm;
  },
  sessionState: {
    get(id: string) {
      const current = active();
      if (current.agent.session.id !== id) return;
      const state = current.penro?.state;
      return { ...current, frozen: state?.frozen, enabled: state?.enabled };
    },
  },
  stateFor(agent: Agent) {
    const current = active();
    if (current.agent !== agent || !current.penro) throw Error("No active Live Compact session");
    return current;
  },
  get liveConfig() { return active().settings; },
  standDown() {
    const settings = active().settings;
    return Boolean(settings && "standDown" in settings && settings.standDown);
  },
  appendOnlyGuard() {
    const binding = active();
    return binding.appendOnly || binding.ingress?.appendOnlyGuard?.();
  },
  saveIngressAsync(agent: Agent, archive: IngressArchive) {
    const binding = active();
    const ingress = binding.ingress;
    if (binding.agent !== agent || !ingress) return;
    const session = agent.session;
    return {
      current: () => active() === binding && binding.agent === agent && agent.session === session &&
        ingress.current(),
      // AGY stores the pricing receipt and original together. Only adopt
      // the staged text after DSH's final ownership and abort checks.
      record: () => () => { archiveIngress(ingress, archive); },
    };
  },
  observeIngress(...args: Parameters<Ingress[0]["observeIngress"]>) {
    active().ingress!.observeIngress(...args);
  },
  avoidsGuardedPressure(...args: Parameters<NonNullable<Ingress[0]["avoidsGuardedPressure"]>>) {
    return active().ingress!.avoidsGuardedPressure?.(...args) ?? false;
  },
  tableFits(...args: Parameters<NonNullable<Ingress[0]["tableFits"]>>) {
    return active().ingress!.tableFits?.(...args) ?? false;
  },
  tableChange(...args: Parameters<Ingress[0]["tableChange"]>) {
    return active().ingress!.tableChange(...args);
  },
};

function markAgentLoopRequest<T extends object>(request: T): T {
  requests.add(request);
  return request;
}

installHybrid(engine, {
  liveAgent: (state?: Binding) => state?.agent,
  isAgentLoopRequest: (request: object) => requests.has(request),
  markAgentLoopRequest,
  createUserMessage,
});
export { contextTool };

function ownedAgent<T extends Agent>(agent: T) {
  return { ...agent, ctx: { compaction: engine } };
}

// Older hosts expose presentCall only through tools.get before execution.
// Keep modern and unbound calls on the upstream definition path.
export function prepareIngress<T extends ToolExec>(exec: T): T {
  if (!exec.definition || !weakToken(exec.token) || exec.name === "run_code") return exec;
  const agent = ownedAgent(exec.agent);
  const captured = { ...exec, agent, definition: undefined };
  bindings.run({ agent, name: exec.name, definition: exec.definition }, () => preExecute(captured, () => {}));
  return captured;
}

export function postExecuteIngress(...args: Ingress): Promise<ReturnType<typeof offload>> {
  const [ingress, exec, result, penro, settings] = args;
  const agent = ownedAgent(exec.agent);
  return bindings.run({ agent, ingress, penro, settings }, async () => {
    const decision = await postExecute({ ...exec, agent }, result, () => ({ kind: "accept" }));
    if (decision.content) return { kind: "accept" as const, content: decision.content };
  });
}

// The synchronous Bridge has no tools/post-execute callback. Follow the
// same DSH admission and repricing order, staging only the selected original.
export function bridgeIngress(declared: boolean, ...args: Ingress): ReturnType<typeof offload> {
  const [ingress, exec, result, controller, settings] = args;
  if (controller.policy.settings.preset === "paper-v1") return offload(...args);
  if (pendingIngressMetrics()) return;
  const initial = declared ? revisionPlan(exec, result) : undefined;
  const fallback = initial?.fallback ? { text: initial.fallback, compared: false } : undefined;
  let plan = prepareOffload(ingress, exec, result, controller, settings, fallback);
  if (!plan) return;
  const revision = declared ? initial : revisionPlan(exec, result);
  if (revision?.request) {
    const change = ingress.tableChange(exec.agent, revision.request, plan.archive.body);
    const hint = priceNotice(change, controller.estimate, revision.fallback);
    if (hint && hint !== revision.fallback) {
      plan = prepareOffload(ingress, exec, result, controller, settings, { text: hint, compared: true }, plan.read);
    }
  }
  if (plan && archiveIngress(ingress, plan.archive)) return plan.publish();
}

export function prepareModelNotice(
  source: Agent, penro: PenroSessionController, settings: LiveCompactSettings,
  messages: PreparedRequest["messages"], options: Record<string, unknown>, appendOnly: boolean,
) {
  const agent = ownedAgent(source);
  const sessionId = agent.session.id;
  if (!sessionId) throw Error("Missing AGY conversation ID");
  return bindings.run({ agent, penro, settings, appendOnly }, () => {
    const request = markAgentLoopRequest({ ...options, sessionId, messages });
    const prepared = withShadowDirectory(settings.shadowDir, () => llm.stream(request));
    if (prepared === request) return;
    const notice = prepared.messages.at(-1);
    if (notice?.source?.kind === "live-compact-notice") return notice.content?.[0]?.text;
  });
}

export async function executeContext(
  source: Agent, penro: PenroSessionController, settings: LiveCompactSettings,
  args: Record<string, unknown>, execution: Record<string, unknown>,
) {
  const agent = ownedAgent(source);
  return bindings.run({ agent, penro, settings }, async () => {
    const exec = { ...execution, agent };
    const denial = guard(exec);
    if (denial) throw Error(denial);
    const result = await withShadowDirectory(settings.shadowDir, () => contextTool.execute(args, exec));
    return JSON.parse(result) as unknown;
  });
}
