declare module "*/upstream/penro-evidence.js" {
  export interface IngressProof {
    target: string;
    seq: number;
    from: number;
    previewSha256: string;
  }
  export function evidenceBindings(
    session: { surface: { nodes: number[] }; eventAt(seq: number): unknown },
    target: string,
  ): IngressProof[] | undefined;
  export function findEvidence(input: {
    sessionKey: string; proofs: IngressProof[]; query?: string;
  }): { target: string; seq: number; historical: true; text?: string; rows?: string } | undefined;
}
