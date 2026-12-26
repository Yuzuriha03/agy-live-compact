import assert from "node:assert/strict";
import test from "node:test";
import { importHost } from "./import-host.mjs";

const {
  compactSummaryHistory,
  detectNativeCompaction,
  prepareThunder,
  rememberThunderPrefix,
} = await importHost("thunder");

const user = (text) => ({ role: "user", parts: [{ text }] });
const model = (text) => ({ role: "model", parts: [{ text }] });

// Real AGY 1.6.x default family: no <result> wrapper.
const DEFAULT_SUMMARY_INSTRUCTION = [
  "Write a continuation summary for the conversation so far.",
  "Capture the user's goals, decisions, changed files, and unresolved errors.",
  "Wrap your response in <summary></summary> tags.",
].join("\n");

// Real AGY 1.6.x Begin/End override family: no <result> wrapper, wrap line at the end.
const BEGIN_END_OVERRIDE_INSTRUCTION = [
  "Write a continuation summary for the conversation so far.",
  "Begin your summary with the following line, verbatim",
  "CONTINUATION_SUMMARY:",
  "Record decisions, files, failures, and remaining work.",
  "End your summary with the following block, verbatim",
  "<summary>",
  "...continuation text...",
  "</summary>",
  "Wrap your response in <summary></summary> tags.",
].join("\n");

function makeTail(instruction = DEFAULT_SUMMARY_INSTRUCTION) {
  return [
    user([
      "<USER_REQUEST>",
      "Compact the conversation history.",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "source: cli",
      "workspace: test-project",
      "</ADDITIONAL_METADATA>",
    ].join("\n")),
    user("<SYSTEM_MESSAGE>\nContext compaction housekeeping.\n</SYSTEM_MESSAGE>"),
    user(instruction),
  ];
}

function makeHistory() {
  return [
    user("<USER_REQUEST>\nFix src/auth.ts and preserve the public contract.\n</USER_REQUEST>"),
    {
      role: "model",
      parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "src/auth.ts" } } }],
    },
    {
      role: "model",
      parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { output: "Error: missing return" } } }],
    },
    model("I found the failing branch and will patch it."),
  ];
}

function makePayload(history = makeHistory(), tail = makeTail()) {
  return {
    model: "gemini-2.5-pro",
    project: "test-project",
    request: {
      contents: [...structuredClone(history), ...structuredClone(tail)],
      systemInstruction: { role: "user", parts: [{ text: "You are Antigravity." }] },
      tools: [{ functionDeclarations: [{ name: "read_file" }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
      cachedContent: "projects/test/cachedContents/123",
    },
  };
}

test("Disabling the experimental Thunder path preserves the native compaction request", () => {
  const payload = makePayload();
  const before = structuredClone(payload);
  const result = prepareThunder(payload, { enabled: false });
  assert.equal(result.kind, "disabled");
  assert.equal(result.mode, "passthrough");
  assert.equal(result.payload, payload);
  assert.deepEqual(payload, before);
});

test("ordinary generation and partial summary markers pass through", () => {
  const ordinary = {
    request: {
      contents: [user("Please summarize this file"), model("Sure"), user("What changed?")],
    },
  };
  assert.equal(detectNativeCompaction(ordinary).kind, "passthrough");
  assert.equal(prepareThunder(ordinary, { enabled: true }).kind, "passthrough");

  const singleMarker = makePayload([
    user("Keep working"),
    model("Working"),
    user("Next step"),
  ], [
    user("<USER_REQUEST>Please continue</USER_REQUEST>"),
    user("<SYSTEM_MESSAGE>Rules</SYSTEM_MESSAGE>"),
    user(`Mentioning Write a continuation summary in a question about <summary>`),
  ]);
  assert.equal(detectNativeCompaction(singleMarker).kind, "passthrough");
  assert.equal(prepareThunder(singleMarker, { enabled: true }).kind, "passthrough");

  const partialTemplates = [
    "Write a continuation summary for the conversation so far.",
    "Wrap your response in <summary></summary> tags.",
    "Begin your summary with the following line, verbatim\n<summary>",
    "End your summary with the following block, verbatim\n</summary>",
  ];
  for (const partial of partialTemplates) {
    const payload = makePayload(makeHistory(), [user(partial)]);
    assert.equal(detectNativeCompaction(payload).kind, "passthrough", partial);
    assert.equal(prepareThunder(payload, { enabled: true }).kind, "passthrough", partial);
  }
});

test("conservative detection accepts the CLI three-message tail shape for the default template", () => {
  assert.equal(DEFAULT_SUMMARY_INSTRUCTION.includes("<result>"), false);
  const payload = makePayload();
  payload.request.contents[payload.request.contents.length - 1] = {
    role: "user",
    parts: [
      { text: DEFAULT_SUMMARY_INSTRUCTION.slice(0, 90) },
      { text: DEFAULT_SUMMARY_INSTRUCTION.slice(90) },
    ],
  };
  const detection = detectNativeCompaction(payload);
  assert.equal(detection.kind, "native-compaction");
  assert.equal(detection.history.length, payload.request.contents.length - 3);
  assert.equal(detection.tail.length, 3);
});

test("CLI first tail message with ADDITIONAL_METADATA is accepted and preserved verbatim", () => {
  const payload = makePayload();
  const originalFirstTail = structuredClone(payload.request.contents.at(-3));
  assert.ok(originalFirstTail.parts[0].text.includes("</USER_REQUEST>\n<ADDITIONAL_METADATA>"));

  const detection = detectNativeCompaction(payload);
  assert.equal(detection.kind, "native-compaction");
  assert.equal(detection.tail.length, 3);

  const result = prepareThunder(payload, { enabled: true, state: { previous: "" } });
  assert.equal(result.kind, "send-less");
  assert.deepEqual(result.payload.request.contents[1], originalFirstTail);
  assert.deepEqual(result.payload.request.contents.slice(1), payload.request.contents.slice(-3));
});

test("local regression recognizes the real default template ending in the wrap line", () => {
  assert.equal(DEFAULT_SUMMARY_INSTRUCTION.includes("<result>"), false);
  const payload = makePayload(makeHistory(), [
    user("<SYSTEM_MESSAGE>\nCompaction housekeeping.\n</SYSTEM_MESSAGE>"),
    user(DEFAULT_SUMMARY_INSTRUCTION),
  ]);
  const detection = detectNativeCompaction(payload);
  assert.equal(detection.kind, "native-compaction");
  assert.equal(detection.tail.length, 2);
  assert.equal(detection.tail.at(-1).parts[0].text, DEFAULT_SUMMARY_INSTRUCTION);
  assert.equal(prepareThunder(payload, { enabled: true, state: { previous: "" } }).kind, "send-less");
});

test("local regression recognizes the real Begin/End override template without <result>", () => {
  assert.equal(BEGIN_END_OVERRIDE_INSTRUCTION.includes("<result>"), false);
  assert.ok(BEGIN_END_OVERRIDE_INSTRUCTION.endsWith("Wrap your response in <summary></summary> tags."));
  const payload = makePayload(makeHistory(), [user(BEGIN_END_OVERRIDE_INSTRUCTION)]);
  const detection = detectNativeCompaction(payload);
  assert.equal(detection.kind, "native-compaction");
  assert.equal(detection.history.length, makeHistory().length);
  assert.equal(detection.tail.length, 1);
  const prepared = prepareThunder(payload, { enabled: true, state: { previous: "" } });
  assert.equal(prepared.kind, "send-less");
  assert.equal(prepared.payload.request.contents.length, 2);
  assert.equal(prepared.payload.request.contents[1].parts[0].text, BEGIN_END_OVERRIDE_INSTRUCTION);
});

test("attach branch returns the original payload unchanged", () => {
  const history = [user("<USER_REQUEST>Fix src/auth.ts</USER_REQUEST>"), model("I found the failing branch.")];
  const payload = makePayload(history);
  const before = structuredClone(payload);
  const state = rememberThunderPrefix(history, 4321);
  const doubleJoined = "<USER_REQUEST>Fix src/auth.ts</USER_REQUEST>\n\nI found the failing branch.";

  const exactResult = prepareThunder(payload, {
    enabled: true,
    modelKind: "flash",
    state: { previous: doubleJoined, prefixTokens: 4321 },
  });
  assert.equal(exactResult.kind, "attach");
  assert.equal(exactResult.payload, payload);
  assert.deepEqual(payload, before);
  assert.equal(state.previous.includes("\n\n"), false, "remembered prefix uses single newlines");
});

test("send-less replaces history with one slim user message and preserves envelope and tail", () => {
  const payload = makePayload();
  const before = structuredClone(payload);
  const result = prepareThunder(payload, {
    enabled: true,
    modelKind: "flash",
    state: { previous: "", prefixTokens: 10 },
  });
  assert.equal(result.kind, "send-less");
  assert.notEqual(result.payload, payload);
  const contents = result.payload.request.contents;
  assert.equal(contents.length, 4);
  assert.equal(contents[0].role, "user");
  assert.equal(contents[0].parts.length, 1);
  const slim = contents[0].parts[0].text;
  assert.ok(slim.startsWith("Fix src/auth.ts and preserve the public contract."));
  assert.ok(slim.includes("Facts already copied locally:"));
  assert.ok(slim.includes("Uncovered prose to summarize:"));
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(contents[i + 1], payload.request.contents.at(-3 + i));
  }
  assert.ok(contents[1].parts[0].text.includes("<ADDITIONAL_METADATA>"));
  assert.equal(result.payload.request.systemInstruction, payload.request.systemInstruction);
  assert.equal(result.payload.request.tools, payload.request.tools);
  assert.equal(result.payload.request.generationConfig, payload.request.generationConfig);
  assert.equal(result.payload.request.cachedContent, payload.request.cachedContent);
  assert.equal(result.payload.model, payload.model);
  assert.deepEqual(payload, before, "input payload must not be mutated");

  const rootPayload = {
    model: "gemini-2.5-pro",
    contents: [...makeHistory(), ...makeTail()],
    systemInstruction: { parts: [{ text: "Root system instruction" }] },
    tools: [{ functionDeclarations: [{ name: "grep" }] }],
    generationConfig: { temperature: 0 },
  };
  const rootResult = prepareThunder(rootPayload, { enabled: true, state: { previous: "" } });
  assert.equal(rootResult.kind, "send-less");
  assert.equal(rootResult.payload.contents.length, 4);
  assert.equal(rootResult.payload.systemInstruction, rootPayload.systemInstruction);
  assert.equal(rootResult.payload.tools, rootPayload.tools);
  assert.equal(rootResult.payload.generationConfig, rootPayload.generationConfig);
});

test("bounded pre-slim retains both task ends while Thunder keeps its 500-character limit", () => {
  const task = "START " + "a".repeat(4000) + " END-CLAUSE";
  const history = [user("<USER_REQUEST>" + task + "</USER_REQUEST>")];
  const slim = compactSummaryHistory(history, 16000).parts[0].text;
  const section = slim.split("Facts retained")[0];
  assert.match(section, /START .*END-CLAUSE/s);
  const thunder = prepareThunder(makePayload(history), { enabled: true });
  assert.equal(thunder.taskLine, task.slice(0, 500));
});

test("taskLine extracts only the user directive and ignores system, metadata, tools, and models", () => {
  const history = [
    user([
      "<USER_REQUEST>",
      "Fix src/auth.ts and preserve the public contract.",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "os: windows",
      "workspace: test-project",
      "</ADDITIONAL_METADATA>",
    ].join("\n")),
    model("MODEL_PROSE_MUST_NOT_BE_TASK"),
    {
      role: "model",
      parts: [{ functionCall: { id: "call-2", name: "read_file", args: { path: "src/auth.ts" } } }],
    },
    {
      role: "model",
      parts: [{ functionResponse: { id: "call-2", name: "read_file", response: { output: "TOOL_OUTPUT_MUST_NOT_BE_TASK" } } }],
    },
    user("<SYSTEM_MESSAGE>\nSYSTEM_RULE_MUST_NOT_BE_TASK\n</SYSTEM_MESSAGE>"),
    user("<ADDITIONAL_METADATA>\nMETADATA_ONLY\n</ADDITIONAL_METADATA>"),
  ];
  const result = prepareThunder(makePayload(history), { enabled: true, state: { previous: "" } });
  assert.equal(result.kind, "send-less");
  assert.equal(result.taskLine, "Fix src/auth.ts and preserve the public contract.");
  assert.ok(result.payload.request.contents[0].parts[0].text.startsWith(
    "Fix src/auth.ts and preserve the public contract.\nFacts already copied locally:"
  ));
});

test("taskLine never falls back to tool receipts, metadata, system envelopes, or model text", () => {
  const history = [
    model("MODEL_PROSE_MUST_NOT_BE_TASK"),
    { role: "model", parts: [{ functionCall: { id: "call-3", name: "run_command", args: { command: "pwd" } } }] },
    { role: "model", parts: [{ functionResponse: { id: "call-3", name: "run_command", response: { output: "/tmp/project" } } }] },
    user("<SYSTEM_MESSAGE>\nSYSTEM_ONLY\n</SYSTEM_MESSAGE>"),
    user("<ADDITIONAL_METADATA>\nMETADATA_ONLY\n</ADDITIONAL_METADATA>"),
  ];
  const result = prepareThunder(makePayload(history), { enabled: true, state: { previous: "" } });
  assert.equal(result.kind, "send-less");
  assert.equal(result.taskLine, "");
  const slim = result.payload.request.contents[0].parts[0].text;
  const taskLine = slim.split("\n")[0];
  assert.equal(taskLine, "Continue the current task.");
  for (const forbidden of ["MODEL_PROSE_MUST_NOT_BE_TASK", "/tmp/project", "SYSTEM_ONLY", "METADATA_ONLY"]) {
    assert.equal(taskLine.includes(forbidden), false);
  }
});

test("ordinary USER_REQUEST quoting a full summary template always passes through", () => {
  for (const template of [DEFAULT_SUMMARY_INSTRUCTION, BEGIN_END_OVERRIDE_INSTRUCTION]) {
    const payload = makePayload(makeHistory(), [
      user("<SYSTEM_MESSAGE>\nRules\n</SYSTEM_MESSAGE>"),
      user(`<USER_REQUEST>\n${template}\n</USER_REQUEST>`),
    ]);
    assert.equal(detectNativeCompaction(payload).kind, "passthrough", template.slice(0, 40));
    const result = prepareThunder(payload, { enabled: true });
    assert.equal(result.kind, "passthrough");
    assert.equal(result.payload, payload);
  }

  const quotedWithMetadata = makePayload(makeHistory(), [
    user(`<USER_REQUEST>\n${DEFAULT_SUMMARY_INSTRUCTION}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nquoted: true\n</ADDITIONAL_METADATA>`),
  ]);
  assert.equal(detectNativeCompaction(quotedWithMetadata).kind, "passthrough");
});

test("prepareThunder reuses a supplied detection without revalidation", () => {
  const payload = makePayload();
  const detection = detectNativeCompaction(payload);
  assert.equal(detection.kind, "native-compaction");

  const reused = prepareThunder(payload, {
    enabled: true,
    detection,
    modelKind: "flash",
    state: { previous: "", prefixTokens: 10 },
  });
  const direct = prepareThunder(payload, {
    enabled: true,
    modelKind: "flash",
    state: { previous: "", prefixTokens: 10 },
  });
  assert.equal(reused.kind, "send-less");
  assert.deepEqual(reused.payload, direct.payload);

  const cachedPass = prepareThunder(payload, {
    enabled: true,
    detection: { kind: "passthrough", reason: "cached detection" },
  });
  assert.equal(cachedPass.kind, "passthrough");
  assert.equal(cachedPass.reason, "cached detection");
  assert.equal(cachedPass.payload, payload);
});

test("27B attach cap boundary is 80,000 and flash ignores the cap", () => {
  const history = [user("alpha"), model("beta")];
  const previous = "alpha\n\nbeta";
  const atCap = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "27b",
    state: { previous, prefixTokens: 80000 },
  });
  assert.equal(atCap.kind, "attach");

  const overCap = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "27b",
    state: { previous, prefixTokens: 80001 },
  });
  assert.equal(overCap.kind, "send-less");

  const flash = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "flash",
    state: { previous, prefixTokens: 500000 },
  });
  assert.equal(flash.kind, "attach");
});

test("shared prefix ratio 0.9 attaches and below 0.9 sends less", () => {
  const history = [user("a".repeat(1000))];
  const atThreshold = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "flash",
    state: { previous: `${"a".repeat(900)}${"b".repeat(100)}` },
  });
  assert.equal(atThreshold.kind, "attach");

  const belowThreshold = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "flash",
    state: { previous: `${"a".repeat(899)}${"b".repeat(101)}` },
  });
  assert.equal(belowThreshold.kind, "send-less");
});

test("rememberThunderPrefix joins with \\n while prepareThunder compares \\n\\n", () => {
  const history = [user("ab"), model("cd")];
  const remembered = rememberThunderPrefix(history, 77);
  assert.equal(remembered.previous, "ab\ncd");
  assert.equal(remembered.prefixTokens, 77);

  const separatorMismatch = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "flash",
    state: remembered,
  });
  assert.equal(separatorMismatch.kind, "send-less");

  const doubleNewlinePrevious = prepareThunder(makePayload(history), {
    enabled: true,
    modelKind: "flash",
    state: { previous: "ab\n\ncd", prefixTokens: 77 },
  });
  assert.equal(doubleNewlinePrevious.kind, "attach");
});

test("unknown attachments in history or tail cause pass-through", () => {
  const attachmentHistory = makeHistory();
  attachmentHistory.push({
    role: "user",
    parts: [
      { text: "Inspect this screenshot" },
      { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
    ],
  });
  const payload = makePayload(attachmentHistory);
  assert.equal(detectNativeCompaction(payload).kind, "passthrough");
  const result = prepareThunder(payload, { enabled: true });
  assert.equal(result.kind, "passthrough");
  assert.equal(result.payload, payload);

  const tailWithFile = makeTail();
  tailWithFile[2].parts.push({ fileData: { fileUri: "file:///tmp/a.txt" } });
  const tailPayload = makePayload(makeHistory(), tailWithFile);
  assert.equal(detectNativeCompaction(tailPayload).kind, "passthrough");
});

test("incomplete or malformed compaction instructions pass through", () => {
  const truncatedSummary = makePayload(makeHistory(), [
    user("<SYSTEM_MESSAGE>\nCompaction housekeeping.\n</SYSTEM_MESSAGE>"),
    user("Write a continuation summary for the conversation so far.\nWrap your response"),
  ]);
  assert.equal(detectNativeCompaction(truncatedSummary).kind, "passthrough");

  const missingHeader = makePayload(makeHistory(), [
    user("<SYSTEM_MESSAGE>\nCompaction housekeeping.\n</SYSTEM_MESSAGE>"),
    user("Wrap your response in <summary></summary> tags."),
  ]);
  assert.equal(detectNativeCompaction(missingHeader).kind, "passthrough");

  const incompleteOverride = makePayload(makeHistory(), [
    user("Write a continuation summary for the conversation so far.\nBegin your summary with the following line, verbatim\n<summary>"),
  ]);
  assert.equal(detectNativeCompaction(incompleteOverride).kind, "passthrough");

  const missingSummaryTail = { request: { contents: [...makeHistory(), ...makeTail().slice(0, 2)] } };
  assert.equal(detectNativeCompaction(missingSummaryTail).kind, "passthrough");

  const instructionWithoutHistory = { request: { contents: [user(DEFAULT_SUMMARY_INSTRUCTION)] } };
  assert.equal(detectNativeCompaction(instructionWithoutHistory).kind, "passthrough");

  const wrongRole = makePayload();
  wrongRole.request.contents.at(-1).role = "model";
  assert.equal(detectNativeCompaction(wrongRole).kind, "passthrough");

  const truncatedMetadata = makePayload(makeHistory(), [
    user("<USER_REQUEST>\nCompact now.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nsource: cli"),
    user("<SYSTEM_MESSAGE>\nRules\n</SYSTEM_MESSAGE>"),
    user(DEFAULT_SUMMARY_INSTRUCTION),
  ]);
  assert.equal(detectNativeCompaction(truncatedMetadata).kind, "passthrough");
});
