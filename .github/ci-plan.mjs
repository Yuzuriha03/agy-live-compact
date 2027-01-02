import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const systems = [
  "ubuntu:jammy", "ubuntu:noble", "ubuntu:resolute", "debian:bookworm", "debian:trixie",
  "fedora:44", "fedora:45", "rockylinux:8", "rockylinux:9", "opensuse:16.0",
  "opensuse:tumbleweed", "mint:wilma", "archlinux:current", "devuan:excalibur",
];

// Generate job names and the list of required checks from the same matrix.
export const verify = ["ubuntu-latest", "windows-latest", "macos-latest"].flatMap(os =>
  ["22.22.0", "24.x"].map(node => ({ os, node, name: "verify (" + os + ", " + node + ")" })));
export const linux = systems.flatMap(system =>
  (system === "ubuntu:jammy" ? ["24.x", "22.16.0"] : ["24.x"]).map(node => ({
    system, node, name: "Linux Bridge / " + system + " / Node " + node,
  })));

function passed(item) {
  return item.status === "completed" && item.conclusion === "success";
}

// Only a completed push to this repository's main branch can stand in for
// a tag run. A PR, cached dependency or run with only some jobs is insufficient.
export function acceptsRun(run, jobs, { repository, workflowId, sha, digest }) {
  if (!passed(run) || run.workflow_id !== workflowId || run.path !== ".github/workflows/ci.yml" ||
      run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
      run.event !== "push" || run.head_branch !== "main" || run.head_sha !== sha) return false;
  const checks = [...verify, ...linux];
  return checks.every(check => {
    const matches = jobs.filter(job => job.name === check.name);
    if (matches.length !== 1) return false;
    const job = matches[0];
    if (!passed(job) || job.head_sha !== sha || job.run_id !== run.id || job.run_attempt !== run.run_attempt) return false;
    const required = check.system
      ? ["Exercise the login manager, AGY CLI and request replay", "Run Bridge, session and integration suites"]
      : ["Run full regression", "Verify metering", "Run plugin diagnostics"];
    return ["Verify bundle " + digest, ...required].every(name =>
      job.steps?.some(step => step.name === name && passed(step)));
  });
}

async function findRun(sha, digest) {
  const repository = process.env.GITHUB_REPOSITORY;
  async function api(path) {
    const response = await fetch(process.env.GITHUB_API_URL + "/repos/" + repository + "/actions/" + path, {
      headers: { Authorization: "Bearer " + process.env.GH_TOKEN, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error("GitHub Actions API returned " + response.status);
    return response.json();
  }
  const { workflow_id: workflowId } = await api("runs/" + process.env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(workflowId)) return;
  const { workflow_runs: runs } = await api("workflows/" + workflowId +
    "/runs?branch=main&event=push&status=success&per_page=1&head_sha=" + sha);
  const run = runs[0];
  if (!run) return;
  const result = await api("runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100");
  if (result.total_count === result.jobs.length &&
      acceptsRun(run, result.jobs, { repository, workflowId, sha, digest })) return run.id;
}

async function plan() {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const digest = createHash("sha256").update(readFileSync("dist/agy-live-compact.mjs")).digest("hex");
  let run;
  if (process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF_TYPE === "tag") {
    try {
      run = await findRun(sha, digest);
    } catch (error) {
      console.warn("Running both matrices because the previous run could not be verified.", error.message);
    }
  }
  const mode = run ? "reuse" : "test";
  const summary = (run ? "Reusing successful main run " + run : "Running both test matrices") +
    "\n\nCommit " + sha + "\n\nBundle SHA-256 " + digest + "\n";
  console.log(summary);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  appendFileSync(process.env.GITHUB_OUTPUT, [
    "mode=" + mode, "digest=" + digest,
    "verify=" + JSON.stringify({ include: verify }),
    "linux=" + JSON.stringify({ include: linux }),
  ].join("\n") + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await plan();
