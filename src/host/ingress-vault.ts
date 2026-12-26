export { shadowDirectory, withShadowDirectory } from "./dsh-shadow.js";

export interface IngressStageExtra {
  resultFrom?: number;
}

export interface IngressEngine {
  observeIngress(threshold: number, read: boolean, ptcSearch: boolean, large: boolean): void;
  appendOnlyGuard?: () => boolean | undefined;
  avoidsGuardedPressure?: (agent: unknown, request: unknown, original: number, preview: number) => boolean;
  stage: (target: string, text: string, lengths: number[], extra?: IngressStageExtra) => void;
}

// DSH calls archive synchronously before registering a reread. Each invocation
// stages its own original. Only publish the preview after the host store commits.
export function archive(
  engine: IngressEngine,
  _agent: unknown,
  target: string,
  text: string,
  metadata: { lengths: number[] } & IngressStageExtra
): void {
  engine.stage(target, text, metadata.lengths, metadata);
}
