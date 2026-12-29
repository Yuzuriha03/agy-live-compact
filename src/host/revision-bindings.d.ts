declare module "*/upstream/penro-revisions.js" {
  export interface RevisionRequest {
    inline?: string;
    preview?: string;
  }
  export function revisionPlan(exec: object, result: object): {
    request?: RevisionRequest;
    fallback?: string;
  } | undefined;
  export function revisionText(id: string, request: RevisionRequest, text: string): unknown;
  export function priceNotice(candidate: unknown, estimate: (text: string) => number, fallback?: string): string | undefined;
}

declare module "*/upstream/penro-ingress.js" {
  export function pendingIngressMetrics(): unknown;
  export function prepareOffload(...args: Parameters<typeof offload>): {
    read: boolean;
    archive: import("./ingress-vault.js").IngressArchive;
    publish(): ReturnType<typeof offload>;
  } | undefined;
}
