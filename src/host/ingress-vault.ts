import { resolveSpineHome } from "../config/settings.js";

export interface IngressEngine {
  thresholdTokens: number;
  stage: (target: string, text: string, lengths: number[]) => void;
}

export const shadowDirectory = resolveSpineHome;

// DSH calls archive synchronously before registering a reread. Each invocation
// stages its own original. Only publish the preview after the host store commits.
export function archive(
  engine: IngressEngine,
  _agent: unknown,
  target: string,
  text: string,
  metadata: { lengths: number[] }
): void {
  engine.stage(target, text, metadata.lengths);
}
