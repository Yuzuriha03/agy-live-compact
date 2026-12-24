import { resolveSpineHome } from "../config/settings.js";

export interface IngressStageExtra {
  resultFrom?: number;
  previewSha256?: string;
}

export interface IngressEngine {
  thresholdTokens: number;
  stage: (target: string, text: string, lengths: number[], extra?: IngressStageExtra) => void;
}

export const shadowDirectory = resolveSpineHome;

// DSH calls archive synchronously before registering a reread. Each invocation
// stages its own original. Only publish the preview after the host store commits.
export function archive(
  engine: IngressEngine,
  _agent: unknown,
  target: string,
  text: string,
  metadata: { lengths: number[] } & IngressStageExtra
): void {
  engine.stage(target, text, metadata.lengths, {
    ...(metadata.resultFrom !== undefined ? { resultFrom: metadata.resultFrom } : {}),
    ...(metadata.previewSha256 !== undefined ? { previewSha256: metadata.previewSha256 } : {}),
  });
}
