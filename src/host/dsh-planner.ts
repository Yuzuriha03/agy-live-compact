import { randomUUID } from "node:crypto";
import type { GeminiDshSession } from "../cutter/gemini-surface-session.js";

export const CompactionId = (id: string) => id;
export const createUserMessage = <Input extends object>(input: Input) => ({ role: "user" as const, ...input });
export const toolPairingBalancedBefore = (session: GeminiDshSession, seq: number) => !session._indexEventBeforeUnbalanced(seq);
export const toolPairingBalancedAfter = (session: GeminiDshSession, seq: number) => !session._indexEventAfterUnbalanced(seq);

// The archive is stored transactionally by AGY. A selector quote has no
// physical path and must never create a placeholder file.
export function freshShadowFile(kind: string, key: string): string {
  const safeKey = String(key || "session").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return "spine-shadow://" + kind + "/" + safeKey + "/" + randomUUID();
}

type CommandEvent = { type: string; data?: { message?: { content?: Array<{ type: string }> } } };

export function bindCommandReader(read: (event: unknown) => string) {
  return (event: CommandEvent) => {
    const block = event?.type === "assistant/message" &&
      event.data?.message?.content?.find(part => part?.type === "tool-call");
    return read(block ? { type: "tool/call", data: block } : event);
  };
}

// Select and commit must see the same profile setting without changing
// process.env while another request is running.
export function bindCardUsage<T>(create: (env: Pick<NodeJS.Process, "env">) => T) {
  const fromEnvironment = create(process);
  const enabled = create({ env: { SPINE_CARD_USAGE: "1" } });
  const disabled = create({ env: { SPINE_CARD_USAGE: "0" } });
  return (value?: boolean) => value == null ? fromEnvironment : value ? enabled : disabled;
}

type Selector = (session: unknown, measurement: unknown, key: string, context: { cardUsage?: boolean }) => unknown;

export function bindSelector(create: (env: Pick<NodeJS.Process, "env">) => Selector): Selector {
  const select = bindCardUsage(create);
  return (session, measurement, key, context = {}) => select(context.cardUsage)(session, measurement, key, context);
}

export function tagAgyPointer<T extends { summary: Array<string | { text: string }> }>(original: T, tagged: T): T {
  if (tagged !== original) {
    const pointer = tagged.summary.at(-1);
    if (pointer && typeof pointer !== "string") {
      pointer.text = pointer.text.replace("Call live_compact_context ", "Call mcp_agy-live-compact_spine_context ");
    }
  }
  return tagged;
}
