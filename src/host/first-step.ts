import { createUserMessage, orderFirstStep } from "dsh:planner";
import { isHostSystemEnvelopeOnly } from "../economics/penro-fold.js";
import type { FirstStepPrefixCommit } from "../economics/penro-estimators.js";
import type { GeminiContent } from "../types.js";

export function isStablePrefix(message: GeminiContent): boolean {
  return isHostSystemEnvelopeOnly(message) &&
    message.parts[0]?.text?.trimStart().startsWith("<SYSTEM_MESSAGE>") === true;
}

// Gemini can split a single instruction baseline across consecutive rows.
// Give DSH its ordered changes and keep the original wire coordinates for replay.
export function firstStepCommit(
  rows: GeminiContent[], id: string, seeded: boolean,
  fingerprint: (message: GeminiContent) => string, signal?: AbortSignal,
): FirstStepPrefixCommit | null {
  const host = rows.slice(1);
  if (!host.length || !host.every(isHostSystemEnvelopeOnly)) return null;
  const dynamic = host.findIndex(row => !isStablePrefix(row));
  const stable = dynamic < 0 ? host : host.slice(0, dynamic);
  if (!stable.length) return null;
  const hostFps = stable.map(fingerprint);
  const userFp = fingerprint(rows[0]!);
  const task = createUserMessage({ id: userFp, source: { kind: "user" } });
  const instructions = createUserMessage({
    id: hostFps.join(","),
    content: stable.flatMap(row => row.parts.map(part => ({ type: "text", text: part.text }))),
    source: {
      kind: "agent-instructions", form: "instructions", baseline: true,
      baselineIdentity: hostFps.join(","),
      changes: hostFps.map((digest, index) => ({ action: "set", path: "contents/" + (index + 1), digest })),
    },
  });
  const messages = [task, instructions];
  const engine = { standDown: () => false };
  const session = {
    id, header: { isSeeded: seeded }, inheritedEventCount: 0, surface: { nodes: [] },
    requestHeader: () => undefined,
  };
  const agent = { session, ctx: { compaction: engine } };
  const decision = orderFirstStep(engine, { agent, messages: [task], signal }, { kind: "enter", messages });
  return decision.messages[0] === instructions ? { userFp, hostCount: stable.length, hostFps } : null;
}
