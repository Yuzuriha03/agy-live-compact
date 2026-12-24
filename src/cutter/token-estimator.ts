import fs from "node:fs";

import { estimateMessage } from "../upstream/token-meter/estimate.js";

// Penro prices a standalone preview, a result or a recall page as one
// user text block. Keep role and block overhead exactly once.
export function estimateTokens(text: string): number {
  return estimateMessage({ role: "user", content: [{ type: "text", text }] });
}

export interface TranscriptDelta {
  newByteCursor: number;
  addedTokens: number;
  addedSteps: number;
}

/**
 * Incrementally scans newly appended bytes of Antigravity's transcript.jsonl
 * (<app_data_dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl)
 * without re-reading earlier megabytes on every PostToolUse invocation.
 */
export function readTranscriptDelta(transcriptPath: string | undefined, fromByteOffset: number): TranscriptDelta {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { newByteCursor: fromByteOffset, addedTokens: 0, addedSteps: 0 };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size <= fromByteOffset) {
      return { newByteCursor: stat.size, addedTokens: 0, addedSteps: 0 };
    }
    const readLen = stat.size - fromByteOffset;
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, fromByteOffset);
      const slice = buf.subarray(0, bytesRead).toString("utf8");
      const lines = slice.split("\n").filter((l) => l.trim().length > 0);
      return {
        newByteCursor: fromByteOffset + bytesRead,
        addedTokens: estimateTokens(slice),
        addedSteps: lines.length,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { newByteCursor: fromByteOffset, addedTokens: 0, addedSteps: 0 };
  }
}
