import assert from "node:assert/strict";
import test from "node:test";
import { acceptsRun, linux, verify } from "../.github/ci-plan.mjs";

test("release reuse requires complete results for the same main push and bundle", () => {
  const expected = { repository: "example/repo", workflowId: 8, sha: "a".repeat(40), digest: "b".repeat(64) };
  const success = { status: "completed", conclusion: "success" };
  const repo = { full_name: expected.repository };
  const run = {
    ...success, id: 123, run_attempt: 1, workflow_id: expected.workflowId, path: ".github/workflows/ci.yml",
    repository: repo, head_repository: repo, head_branch: "main", head_sha: expected.sha, event: "push",
  };
  const jobs = [...verify, ...linux].map(({ name, system }) => {
    const checks = system
      ? ["Exercise the login manager, AGY CLI and request replay", "Run Bridge, session and integration suites"]
      : ["Run full regression", "Verify metering", "Run plugin diagnostics"];
    return {
      ...success, name, run_id: run.id, run_attempt: 1, head_sha: expected.sha,
      steps: ["Verify bundle " + expected.digest, ...checks].map(name => ({ name, ...success })),
    };
  });
  assert.equal(verify.length, 6);
  assert.deepEqual(verify.filter(job => job.os === "macos-latest").map(job => job.node), ["22.22.0", "24.x"]);
  assert.equal(linux.length, 15);
  assert.ok(acceptsRun(run, jobs, expected));
  for (const change of [
    { event: "pull_request" }, { head_branch: "feature" }, { workflow_id: 9 }, { path: "other.yml" },
    { head_repository: { full_name: "fork/repo" } }, { head_sha: "c".repeat(40) },
    { run_attempt: 2 }, { conclusion: "failure" }, { status: "in_progress" },
  ]) {
    assert.equal(acceptsRun({ ...run, ...change }, jobs, expected), false);
  }
  assert.equal(acceptsRun(run, jobs, { ...expected, digest: "d".repeat(64) }), false);
  assert.equal(acceptsRun(run, jobs.slice(1), expected), false);
  assert.equal(acceptsRun(run, [...jobs, jobs[0]], expected), false);
  for (const job of jobs) {
    const others = jobs.filter(other => other !== job);
    for (const change of [
      { conclusion: "skipped" }, { run_id: 124 }, { head_sha: "c".repeat(40) },
      { steps: job.steps.slice(0, -1) }, { steps: job.steps.slice(1) },
    ]) {
      assert.equal(acceptsRun(run, [...others, { ...job, ...change }], expected), false, job.name);
    }
  }
});
