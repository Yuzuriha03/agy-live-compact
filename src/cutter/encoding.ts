import crypto from "node:crypto";

/**
 * Safely decodes arbitrary Buffer outputs (e.g., Windows cmd.exe / MSVC / PowerShell GB18030 mixed bytes)
 * into clean UTF-8 text without NUL bytes that would truncate SQLite FTS5 tokenization.
 */
export function decodeToolBuffer(input: Buffer | Uint8Array | string): string {
  if (typeof input === "string") {
    return sanitizeText(input);
  }
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true }).decode(input);
    return sanitizeText(utf8);
  } catch {
    try {
      const gb = new TextDecoder("gb18030", { fatal: false }).decode(input);
      return sanitizeText(gb);
    } catch {
      return sanitizeText(Buffer.from(input).toString("utf8"));
    }
  }
}

export function sanitizeText(text: string): string {
  // Strip NUL bytes and normalize lone CR/CRLF safely for stable line-indexed recall
  return text.replace(/\u0000/g, "").replace(/\r\n/g, "\n");
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}
