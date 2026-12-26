import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const WORKER = `
import assert from 'node:assert/strict';
import { setup } from './test/helpers/hybrid.mjs';
import Engine from './index.js';
import compaction from '@deepseek-ai/dsh-compaction-basic/package.json' with { type: 'json' };
import * as sessions from '@deepseek-ai/dsh-session';
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';

const SUMMARY_TEXT = 'Summary: completed pressure fixture; latest work continues.';
const OVERFLOW_SUMMARY = 'Summary after overflow recovery.';

function makeLogger(warnings) {
  return {
    info() {},
    debug() {},
    warn(line) { warnings.push(String(line)); },
    error(line) { warnings.push(String(line)); },
  };
}

function count(events, type) {
  return events.filter((event) => event.type === type).length;
}

async function makeFixture({ engineConfig, contextWindow, mockText, warnings }) {
  let afterFn;
  const fakeT = { after(fn) { afterFn = fn; } };
  const x = await setup(fakeT, { auto: false, ...engineConfig });
  x.ctx.logger = makeLogger(warnings);
  const state = { modelCalls: 0, purposes: [] };
  x.llm.resolveModelInfo = async () => ({ context: { contextWindow }, defaultMaxTokens: engineConfig.maxTokens });
  x.llm.stream = async function* (options) {
    state.modelCalls += 1;
    state.purposes.push(options.purpose ?? null);
    yield { type: 'text-delta', index: 0, text: mockText };
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 100, outputTokens: 12 } };
  };
  x.llm.streamWithRegistration = x.llm.stream;
  const autoEngine = new Engine(x.ctx.isolate('compaction-auto'), { auto: true, ...engineConfig });
  await autoEngine.answeredRoute;
  const cleanup = async () => { if (afterFn) await afterFn(); };
  return { x, autoEngine, state, cleanup };
}

function addLargeRounds(x, prefix, count = 5) {
  for (let i = 0; i < count; i += 1) {
    x.round(prefix + i, 'diagnostic evidence ' + i + '\\n' + 'x'.repeat(2600));
  }
}

async function preStep(x, signal = new AbortController().signal) {
  return x.ctx.waterfall('agent/pre-step', {
    agent: x.agent, modelSelection: x.agent.options, messages: [], signal, step: 1,
  }, () => ({ kind: 'accept', messages: [] }));
}

async function restoreSession(x) {
  const events = x.session.snapshotEvents();
  if (sessions.Session) return sessions.Session.create(x.session.id, events);
  const { Session } = await import('@deepseek-ai/dsh-session-store');
  const { ArraySessionData } = await import('@deepseek-ai/dsh-session-data');
  const data = new ArraySessionData({
    header: x.session.header, events: [...events], inheritedEventCount: x.session.inheritedEventCount,
  }, x.ctx.sessionData);
  return Session.fromData(data, { mode: 'restore' });
}

function summarize(events, x) {
  const summaryEvent = events.find((event) => event.type === 'compaction/summary');
  const replacement = events.find((event) => event.surfaceOp?.op === 'replace');
  const replacementText = (replacement?.data?.content ?? replacement?.data?.message?.content ?? []).map((block) => block.text ?? '').join('');
  return {
    compactStarts: count(events, 'compaction/start'),
    compactSummaries: count(events, 'compaction/summary'),
    compactEnds: count(events, 'compaction/end'),
    summaryText: summaryEvent?.data?.summary?.map((block) => block.text ?? '').join('') ?? '',
    replacementSourceKind: replacement?.data?.source?.kind ?? replacement?.data?.message?.source?.kind ?? null,
    replacementMentionsSummary: replacementText.includes(SUMMARY_TEXT),
  };
}

async function belowThresholdScenario() {
  const warnings = [];
  const { x, state, cleanup } = await makeFixture({
    warnings,
    contextWindow: 200000,
    mockText: SUMMARY_TEXT,
    engineConfig: { localCut: false, thresholdRatio: 0.5, retainTokens: 500, headroomTokens: 200, maxTokens: 400, compactionRetries: 0 },
  });
  try {
    x.begin('Investigate below-threshold fixture');
    addLargeRounds(x, 'large-');
    const before = x.meter.measure(x.session).totalTokens;
    const generation = x.session.surface.replaceGeneration;
    const seq = x.session.seq;
    const result = await preStep(x);
    const events = x.session.snapshotEvents();
    assert.equal(result.kind, 'accept');
    assert.equal(state.modelCalls, 0);
    assert.equal(x.meter.measure(x.session).totalTokens, before);
    assert.equal(x.session.surface.replaceGeneration, generation);
    assert.equal(x.session.seq, seq);
    assert.equal(count(events, 'compaction/start'), 0);
    return { before, modelCalls: state.modelCalls };
  } finally { await cleanup(); }
}

async function aboveThresholdScenario() {
  const warnings = [];
  const { x, autoEngine, state, cleanup } = await makeFixture({
    warnings,
    contextWindow: 6000,
    mockText: SUMMARY_TEXT,
    engineConfig: { localCut: false, thresholdRatio: 0.5, retainTokens: 500, headroomTokens: 200, maxTokens: 400, compactionRetries: 0 },
  });
  try {
    x.begin('Investigate pressure fixture');
    addLargeRounds(x, 'large-');
    const before = x.meter.measure(x.session).totalTokens;
    assert.ok(before > 3000, 'fixture must start above the 3000-token pressure threshold: ' + before);
    const result = await preStep(x);
    assert.equal(result.kind, 'accept');
    const afterFirst = x.meter.measure(x.session).totalTokens;
    assert.ok(afterFirst < 3000, 'automatic pressure must reduce below threshold: ' + afterFirst);
    const first = summarize(x.session.snapshotEvents(), x);
    assert.equal(state.modelCalls, 1);
    assert.deepEqual(state.purposes, ['compaction']);
    assert.equal(first.compactStarts, 1);
    assert.equal(first.compactSummaries, 1);
    assert.equal(first.compactEnds, 1);
    assert.equal(first.summaryText.slice(0, SUMMARY_TEXT.length), SUMMARY_TEXT);
    const pointer = first.summaryText.slice(SUMMARY_TEXT.length);
    assert.match(pointer, /^\\[shadow:official:\\d+-[a-f0-9]{8}\\]\\n/);
    assert.match(pointer, /Never invent or redefine missing codebooks/);
    assert.equal(first.replacementMentionsSummary, true);

    // Old-session restoration: a newly constructed Session from the durable
    // snapshot must measure identically and compact again under fresh pressure.
    const restored = await restoreSession(x);
    const restoredBefore = x.meter.measure(x.session).totalTokens;
    assert.equal(x.meter.measure(restored).totalTokens, restoredBefore);
    const append = (type, data, opts = {}) => restored.append(type, data, opts);
    append('turn/start', { turn: 2 });
    for (let i = 0; i < 4; i += 1) {
      const pair = { turn: 2, step: i + 1 };
      append('step/start', pair);
      append('assistant/message', { ...pair, stream: [], message: createAssistantMessage({ source: { provider: 'fixture', model: 'gpt-5.4' }, content: [{ type: 'tool-call', id: 'r-large-' + i, name: 'shell', arguments: JSON.stringify({ command: 'pwd' }) }] }) }, { surfaceOp: 'append' });
      append('tool/call', { ...pair, callId: 'r-large-' + i, name: 'shell', arguments: JSON.stringify({ command: 'pwd' }) });
      append('tool/result', { ...pair, message: createToolResultMessage({ callId: 'r-large-' + i, content: [{ type: 'text', text: 'restored evidence ' + i + '\\n' + 'y'.repeat(2600) }], isError: false }) }, { surfaceOp: 'append' });
      append('step/end', pair);
    }
    const restoredPressured = x.meter.measure(restored).totalTokens;
    assert.ok(restoredPressured > 3000, 'restored fixture must exceed threshold again: ' + restoredPressured);
    const agent2 = { session: restored, ctx: x.ctx, options: { provider: 'fixture', model: 'gpt-5.4' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    const second = await autoEngine.compactIfNeeded(agent2, 'pressure', new AbortController().signal);
    assert.ok(second, 'restored session must compact under pressure');
    const restoredAfter = x.meter.measure(restored).totalTokens;
    assert.ok(restoredAfter < 3000, 'restored session must fall below threshold: ' + restoredAfter);
    assert.equal(state.modelCalls, 2);
    return { before, afterFirst, restoredBefore, restoredPressured, restoredAfter, modelCalls: state.modelCalls, first };
  } finally { await cleanup(); }
}

async function emptySummaryScenario() {
  const warnings = [];
  const { x, state, cleanup } = await makeFixture({
    warnings,
    contextWindow: 6000,
    mockText: '   ',
    engineConfig: { localCut: false, thresholdRatio: 0.5, retainTokens: 500, headroomTokens: 200, maxTokens: 400, compactionRetries: 0 },
  });
  try {
    x.begin('Investigate empty summary fixture');
    addLargeRounds(x, 'large-');
    const before = x.meter.measure(x.session).totalTokens;
    const generation = x.session.surface.replaceGeneration;
    const result = await preStep(x);
    const events = x.session.snapshotEvents();
    assert.equal(result.kind, 'accept', 'step pressure failures must not abort the step');
    assert.equal(state.modelCalls, 1);
    assert.equal(x.meter.measure(x.session).totalTokens, before);
    assert.equal(x.session.surface.replaceGeneration, generation);
    assert.equal(count(events, 'compaction/start'), 1);
    assert.equal(count(events, 'compaction/summary'), 0);
    assert.equal(count(events, 'compaction/end'), 1);
    assert.ok(warnings.some((line) => line.includes('continuing the turn')), 'empty summary must fail closed with a warning');
    return { before, modelCalls: state.modelCalls, warnings: warnings.length };
  } finally { await cleanup(); }
}

async function abortedScenario() {
  const warnings = [];
  const { x, state, cleanup } = await makeFixture({
    warnings,
    contextWindow: 6000,
    mockText: SUMMARY_TEXT,
    engineConfig: { localCut: false, thresholdRatio: 0.5, retainTokens: 500, headroomTokens: 200, maxTokens: 400, compactionRetries: 0 },
  });
  try {
    x.begin('Investigate aborted pressure fixture');
    addLargeRounds(x, 'large-');
    const before = x.meter.measure(x.session).totalTokens;
    const aborted = new AbortController();
    aborted.abort();
    const result = await preStep(x, aborted.signal);
    assert.equal(result.kind, 'accept');
    assert.equal(state.modelCalls, 0);
    assert.equal(x.meter.measure(x.session).totalTokens, before);
    assert.equal(count(x.session.snapshotEvents(), 'compaction/start'), 0);
    return { before, modelCalls: state.modelCalls };
  } finally { await cleanup(); }
}

async function overflowScenario() {
  const warnings = [];
  const { x, state, cleanup } = await makeFixture({
    warnings,
    contextWindow: 200000,
    mockText: OVERFLOW_SUMMARY,
    engineConfig: { localCut: false, thresholdRatio: 0.9, retainTokens: 500, headroomTokens: 200, maxTokens: 400, maxOverflowRetries: 1 },
  });
  try {
    x.begin('Investigate overflow fixture');
    for (let i = 0; i < 3; i += 1) x.round('large-' + i, 'diagnostic evidence ' + i + '\\n' + 'x'.repeat(2600));
    const before = x.meter.measure(x.session).totalTokens;
    // DSH 0.4 delivers overflow through its unified request-finish event.
    const finish = compaction.version.startsWith('0.4.');
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED' };
    const event = finish ? { reason: { kind: 'error', failure } } : { failure };
    const result = await x.ctx.waterfall(finish ? 'agent/request-finish' : 'agent/request-error',
      { agent: x.agent, ...event, signal: new AbortController().signal }, () => ({ kind: 'fail' }));
    assert.deepEqual(result, { kind: 'retry' });
    const after = x.meter.measure(x.session).totalTokens;
    assert.ok(after < before, 'overflow recovery must shrink the surface');
    assert.equal(state.modelCalls, 1);
    const events = x.session.snapshotEvents();
    assert.equal(count(events, 'compaction/start'), 1);
    assert.equal(count(events, 'compaction/summary'), 1);
    assert.equal(count(events, 'compaction/end'), 1);
    return { before, after, modelCalls: state.modelCalls, kind: result.kind };
  } finally { await cleanup(); }
}

const result = {
  belowThreshold: await belowThresholdScenario(),
  aboveThresholdAndRestore: await aboveThresholdScenario(),
  emptySummary: await emptySummaryScenario(),
  aborted: await abortedScenario(),
  overflow: await overflowScenario(),
};
console.log('NATIVE_PRESSURE_RESULT ' + JSON.stringify(result));
`;

function pinnedUpstreamDir() {
  const dir = process.env.SPINE_UPSTREAM_REF_DIR;
  if (!dir) return null;
  assert.ok(existsSync(join(dir, "index.js")), `SPINE_UPSTREAM_REF_DIR does not point at a dsh-live-compact checkout: ${dir}`);
  return dir;
}

function gitBlobSha1(path) {
  const buffer = Buffer.from(readFileSync(path, "utf8").replace(/\r\n/g, "\n"));
  return createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}

test("the upstream engine triggers native compaction under context pressure", { timeout: 180_000 }, (t) => {
  const refDir = pinnedUpstreamDir();
  if (!refDir) {
    t.skip("SPINE_UPSTREAM_REF_DIR is not set; pinned upstream pressure acceptance is skipped");
    return;
  }

  const manifest = JSON.parse(readFileSync(join(refDir, "package.json"), "utf8"));
  assert.equal(manifest.version, "1.3.2", "reference checkout must be the pinned dsh-live-compact 1.3.2 tree");
  const source = JSON.parse(readFileSync(new URL("../src/upstream/source.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, source.version);
  for (const [file, hash] of Object.entries(source.files)) {
    assert.equal(gitBlobSha1(join(refDir, file)), hash, `reference ${file} must match the vendored upstream blob`);
  }

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", WORKER], {
    cwd: refDir,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env },
  });
  const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
  assert.equal(child.status, 0, `upstream pressure worker failed:\n${output}`);
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("NATIVE_PRESSURE_RESULT "));
  assert.ok(line, `worker did not emit a result line:\n${output}`);
  const result = JSON.parse(line.slice("NATIVE_PRESSURE_RESULT ".length));

  assert.equal(result.belowThreshold.modelCalls, 0);
  assert.equal(result.aboveThresholdAndRestore.modelCalls, 2);
  assert.equal(result.aboveThresholdAndRestore.first.compactStarts, 1);
  assert.equal(result.aboveThresholdAndRestore.first.compactSummaries, 1);
  assert.equal(result.aboveThresholdAndRestore.first.compactEnds, 1);
  assert.equal(result.aboveThresholdAndRestore.first.replacementMentionsSummary, true);
  assert.ok(result.aboveThresholdAndRestore.before > 3000);
  assert.ok(result.aboveThresholdAndRestore.afterFirst < 3000);
  assert.ok(result.aboveThresholdAndRestore.restoredPressured > 3000);
  assert.ok(result.aboveThresholdAndRestore.restoredAfter < 3000);
  assert.equal(result.emptySummary.modelCalls, 1);
  assert.equal(result.aborted.modelCalls, 0);
  assert.equal(result.overflow.kind, "retry");
  assert.equal(result.overflow.modelCalls, 1);
  assert.ok(result.overflow.after < result.overflow.before);
});
