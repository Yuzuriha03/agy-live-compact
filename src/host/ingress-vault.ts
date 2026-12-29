export { shadowDirectory, withShadowDirectory } from "./dsh-shadow.js";

export interface IngressStageExtra {
  resultFrom?: number;
}

export interface IngressMessage {
  role: string;
  content: Array<{ type: string; text?: string }>;
}

export interface IngressEngine {
  current(): boolean;
  ctx: {
    tokenMeter: {
      measure(): { totalTokens: number };
      estimateMessage(message: IngressMessage): number;
    };
  };
  observeIngress(threshold: number, read: boolean, ptcSearch: boolean, large: boolean): void;
  appendOnlyGuard?: () => boolean | undefined;
  avoidsGuardedPressure?: (agent: unknown, request: unknown, original: number, preview: number) => boolean;
  tableFits?: (agent: unknown, controller: unknown, total: number) => boolean;
  tableChange: (agent: unknown, request: import("../upstream/penro-revisions.js").RevisionRequest, body: string) => unknown;
  stage: (target: string, text: string, lengths: number[], extra?: IngressStageExtra) => void;
}

export interface IngressArchive {
  target: string;
  body: string;
  extra: { lengths: number[] } & IngressStageExtra;
}

// The AGY store commits the staged original and the rendered preview as
// a single row. Neither Hook nor Bridge publishes a preview before commit.
export function archiveIngress(session: Pick<IngressEngine, "stage">, archive: IngressArchive) {
  const { target, body, extra } = archive;
  session.stage(target, body, extra.lengths, extra);
  return true;
}
