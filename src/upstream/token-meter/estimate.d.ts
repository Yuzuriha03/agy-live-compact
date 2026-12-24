export function estimateMessage(message: { role: string; content: ReadonlyArray<object> }): number;
export function estimateToolsTokens(header?: { tools?: unknown[] }): number;
