import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  recordAutopilotDelivery,
  verifyAutopilotDeliveryEvidence,
  verifyAutopilotDeliveryEvidenceBytes,
} from "../src/autopilot-delivery.js";
import {
  recordAutopilotCandidateDecision,
  resumeAutopilotTransaction,
  startAutopilotTransaction,
} from "../src/autopilot-transaction.js";
import {
  claimTask,
  closeTask,
  exportClosedEvidence,
  reviewRecordTask,
  verifyTask,
} from "../src/autopilot-runtime.js";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const projectTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/project.json"), "utf8"));
const taskV1Template = JSON.parse(await readFile(join(sourceRoot, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
const taskV3Template = JSON.parse(await readFile(join(sourceRoot, "autopilot/tasks/SDW-AUTO-002.json"), "utf8"));
const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const originalPath = process.env.PATH;

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonical(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function git(root, args) {
  const result = spawnSync(realGit, args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function commit(root, message) {
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=Delivery Test", "-c", "user.email=delivery@example.invalid", "commit", "-qm", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

async function addRemote(root, outside, branch = "delivery/test") {
  const bare = join(outside, "remote.git");
  git(outside, ["init", "--bare", "-q", bare]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return { bare, branch };
}

async function writeReview(outside, state) {
  const path = join(outside, `review-${state.runId}.json`);
  await writeFile(path, canonical({
    schemaVersion: "system-design-workbench.autopilot-review-input.v1",
    runId: state.runId,
    taskId: state.taskId,
    reviewSnapshotSha256: state.reviewSnapshotSha256,
    disposition: "proceed-to-close",
    reasonCodes: [],
  }));
  await reviewRecordTask(state.root, state.taskId, path);
}

async function v2Fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sdw-delivery-target-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "sdw-delivery-outside-")));
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  await mkdir(join(root, "src"));
  const task = structuredClone(taskV1Template);
  task.execution = { kind: "external-worker-v1", patchSha256: null, patchBytes: null };
  task.authority.applyPatch = false;
  task.status = "READY";
  task.allowedPaths = ["src/work.js"];
  task.forbiddenPaths = ["forbidden"];
  task.baselineChecks = ["syntax-check"];
  task.acceptanceChecks = ["syntax-check"];
  task.budget.maxChangedFiles = 1;
  task.budget.maxVerificationAttempts = 2;
  await writeFile(join(root, ".gitignore"), ".autopilot/\n");
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  await writeFile(join(root, "autopilot/project.json"), canonical(projectTemplate));
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), canonical(task));
  git(root, ["init", "-q"]);
  const claimedHead = commit(root, "baseline");
  const claimed = await claimTask(root, "SDW-AUTO-001");
  await writeFile(join(root, "src/work.js"), "export const value = 2;\n");
  const reviewed = await verifyTask(root, "SDW-AUTO-001");
  assert.equal(reviewed.state, "REVIEW_READY");
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  await writeReview(outside, {
    root,
    taskId: "SDW-AUTO-001",
    runId: claimed.runId,
    reviewSnapshotSha256: active.reviewSnapshotSha256,
  });
  await closeTask(root, "SDW-AUTO-001");
  const source = join(outside, "closed-v2.json");
  await exportClosedEvidence(root, "SDW-AUTO-001", claimed.runId, source);
  const head = commit(root, "product delivery");
  assert.notEqual(head, claimedHead);
  const remote = await addRemote(root, outside);
  return { root, outside, source, head, claimedHead, ...remote, taskId: "SDW-AUTO-001" };
}

async function v3Fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sdw-delivery-v3-target-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "sdw-delivery-v3-outside-")));
  const bin = join(outside, "bin");
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  await mkdir(join(root, "src"));
  await mkdir(bin);
  const codex = join(bin, "codex");
  await writeFile(codex, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.length === 3 && process.argv[2] === "--version") {
  process.stdout.write("codex-cli 9.9.9\\n");
  process.exit(0);
}
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const marker = process.argv.indexOf("-C");
  const root = process.argv[marker + 1];
  fs.writeFileSync(path.join(root, "src/work.js"), "export const value = 2;\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
});
`, { mode: 0o755 });
  await chmod(codex, 0o755);
  const project = structuredClone(projectTemplate);
  project.producer.cliVersion = "9.9.9";
  project.producer.executableSha256 = hash(await readFile(codex));
  project.producer.maxSeconds = 30;
  const task = structuredClone(taskV3Template);
  task.status = "DRAFT";
  task.execution = { kind: "codex-patch-intent-v1", patchSha256: null, patchBytes: null };
  task.authority = { ...task.authority, invokeAgent: true, applyPatch: false, network: true };
  task.allowedPaths = ["src/work.js"];
  task.forbiddenPaths = ["forbidden"];
  task.baselineChecks = ["syntax-check"];
  task.acceptanceChecks = ["syntax-check"];
  task.budget.maxChangedFiles = 1;
  task.budget.maxVerificationAttempts = 1;
  await writeFile(join(root, ".gitignore"), ".autopilot/\n");
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  await writeFile(join(root, "autopilot/project.json"), canonical(project));
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-002.json"), canonical(task));
  git(root, ["init", "-q"]);
  commit(root, "intent");
  process.env.PATH = `${bin}:${originalPath}`;
  try {
    const produced = await startAutopilotTransaction(root, "SDW-AUTO-002");
    const activePath = join(root, ".autopilot/transactions/active.json");
    let active = JSON.parse(await readFile(activePath, "utf8"));
    await writeFile(join(root, "autopilot/tasks/SDW-AUTO-002.json"), await readFile(join(root, active.candidate.readyTask)));
    commit(root, "install ready task");
    const decision = join(outside, "decision.json");
    await writeFile(decision, canonical({
      schemaVersion: "system-design-workbench.autopilot-candidate-decision.v1",
      transactionId: active.transactionId,
      candidateSnapshotSha256: produced.candidateSnapshotSha256,
      disposition: "proceed-to-task-install",
      reasonCodes: [],
    }));
    await recordAutopilotCandidateDecision(root, decision);
    const frozen = await resumeAutopilotTransaction(root);
    await writeReview(outside, { ...frozen, root, taskId: "SDW-AUTO-002" });
    await closeTask(root, "SDW-AUTO-002");
    const source = join(outside, "transaction-v3.json");
    await resumeAutopilotTransaction(root, source);
    active = JSON.parse(await readFile(activePath, "utf8"));
    assert.equal(active.state, "PRODUCT_COMMIT_REQUIRED");
    const head = commit(root, "product delivery");
    const remote = await addRemote(root, outside, "delivery/v3");
    return { root, outside, source, head, ...remote, taskId: "SDW-AUTO-002" };
  } finally {
    process.env.PATH = originalPath;
  }
}

async function cleanup(state) {
  if (!state) return;
  await rm(state.root, { recursive: true, force: true });
  await rm(state.outside, { recursive: true, force: true });
}

test("v2 delivery observes a real bare remote and verifies offline without target or PATH", async () => {
  const state = await v2Fixture();
  try {
    const output = join(state.outside, "delivery.json");
    const recorded = await recordAutopilotDelivery(
      state.root, state.taskId, state.source, "origin", state.branch, output,
    );
    assert.equal(recorded.state, "DELIVERY_OBSERVATION_RECORDED");
    const evidence = JSON.parse(await readFile(output, "utf8"));
    assert.equal(evidence.productCommit.oid, state.head);
    assert.equal(evidence.remoteRefObservation.exactRef, `refs/heads/${state.branch}`);
    assert.equal(evidence.boundaries.productCommitTreeMembershipProven, false);
    assert.equal(evidence.boundaries.pushed, false);
    assert.equal((await verifyAutopilotDeliveryEvidence(output, state.taskId)).ok, true);
    await rm(state.root, { recursive: true, force: true });
    process.env.PATH = "";
    try {
      assert.equal((await verifyAutopilotDeliveryEvidence(output, state.taskId)).ok, true);
    } finally {
      process.env.PATH = originalPath;
    }
  } finally {
    await cleanup(state);
  }
});

test("v3 transaction evidence routes through the real verifier and records delivery", async () => {
  const state = await v3Fixture();
  try {
    const output = join(state.outside, "delivery-v3.json");
    assert.equal((await recordAutopilotDelivery(
      state.root, state.taskId, state.source, "origin", state.branch, output,
    )).ok, true);
    const evidence = JSON.parse(await readFile(output, "utf8"));
    assert.equal(evidence.sourceEvidence.schemaVersion, "system-design-workbench.autopilot-evidence-bundle.v3");
    assert.equal((await verifyAutopilotDeliveryEvidence(output, state.taskId)).ok, true);
  } finally {
    await cleanup(state);
  }
});

test("record fails closed for v1, wrong parent, merge, patch drift, path injection, and collisions", async () => {
  const v1 = await v2Fixture();
  try {
    const forged = JSON.parse(await readFile(v1.source, "utf8"));
    forged.schemaVersion = "system-design-workbench.autopilot-evidence-bundle.v1";
    const v1Path = join(v1.outside, "v1.json");
    await writeFile(v1Path, canonical(forged));
    await assert.rejects(
      recordAutopilotDelivery(v1.root, v1.taskId, v1Path, "origin", v1.branch, join(v1.outside, "v1-delivery.json")),
      (error) => error.code === "delivery-source-v1-rejected",
    );
    for (const remote of ["--upload-pack=x", "ext::x", "origin/refs", "a..b", "a\n"] ) {
      await assert.rejects(
        recordAutopilotDelivery(v1.root, v1.taskId, v1.source, remote, v1.branch, join(v1.outside, `bad-r-${hash(remote).slice(0, 8)}.json`)),
        (error) => error.code === "invalid-delivery-remote",
      );
    }
    for (const branch of ["--help", "refs/heads/x", "a..b", "a@{b", "a.lock", "a\n"] ) {
      await assert.rejects(
        recordAutopilotDelivery(v1.root, v1.taskId, v1.source, "origin", branch, join(v1.outside, `bad-b-${hash(branch).slice(0, 8)}.json`)),
        (error) => error.code === "invalid-delivery-branch",
      );
    }
    await assert.rejects(
      recordAutopilotDelivery(v1.root, v1.taskId, v1.source, "origin", v1.branch, join(v1.root, "inside.json")),
      (error) => error.code === "unsafe-delivery-output",
    );
    await assert.rejects(
      recordAutopilotDelivery(v1.root, v1.taskId, join(v1.root, "src/work.js"), "origin", v1.branch, join(v1.outside, "inside-source.json")),
      (error) => error.code === "delivery-source-invalid",
    );
    const collision = join(v1.outside, "collision.json");
    await writeFile(collision, "occupied\n");
    await assert.rejects(
      recordAutopilotDelivery(v1.root, v1.taskId, v1.source, "origin", v1.branch, collision),
      (error) => error.code === "delivery-output-exists",
    );
  } finally {
    await cleanup(v1);
  }

  const wrongParent = await v2Fixture();
  try {
    git(wrongParent.root, ["commit", "--allow-empty", "-qm", "intermediate"]);
    await assert.rejects(
      recordAutopilotDelivery(wrongParent.root, wrongParent.taskId, wrongParent.source, "origin", wrongParent.branch, join(wrongParent.outside, "wrong-parent.json")),
      (error) => error.code === "delivery-commit-lineage-invalid",
    );
  } finally { await cleanup(wrongParent); }

  const merge = await v2Fixture();
  try {
    const branch = git(merge.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    git(merge.root, ["switch", "-q", "-c", "side", merge.claimedHead]);
    await writeFile(join(merge.root, "side.txt"), "side\n");
    git(merge.root, ["add", "side.txt"]);
    git(merge.root, ["-c", "user.name=Delivery Test", "-c", "user.email=delivery@example.invalid", "commit", "-qm", "side"]);
    git(merge.root, ["switch", "-q", branch]);
    git(merge.root, ["merge", "--no-ff", "-m", "merge", "side"]);
    await assert.rejects(
      recordAutopilotDelivery(merge.root, merge.taskId, merge.source, "origin", merge.branch, join(merge.outside, "merge.json")),
      (error) => error.code === "delivery-commit-lineage-invalid",
    );
  } finally { await cleanup(merge); }

  const drift = await v2Fixture();
  try {
    await writeFile(join(drift.root, "src/work.js"), "export const value = 3;\n");
    git(drift.root, ["add", "src/work.js"]);
    git(drift.root, ["-c", "user.name=Delivery Test", "-c", "user.email=delivery@example.invalid", "commit", "--amend", "--no-edit", "-q"]);
    await assert.rejects(
      recordAutopilotDelivery(drift.root, drift.taskId, drift.source, "origin", drift.branch, join(drift.outside, "drift.json")),
      (error) => error.code === "delivery-patch-mismatch",
    );
  } finally { await cleanup(drift); }
});

async function fakeGitPath(outside, stdout, { hang = false } = {}) {
  const bin = join(outside, `fake-git-${Math.random().toString(16).slice(2)}`);
  await mkdir(bin);
  const executable = join(bin, "git");
  await writeFile(executable, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
if (process.argv[2] === "ls-remote") {
  ${hang ? "setInterval(() => {}, 1000);" : `process.stdout.write(${JSON.stringify(stdout)});`}
} else {
  const result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
`, { mode: 0o755 });
  await chmod(executable, 0o755);
  return `${bin}:${originalPath}`;
}

test("remote observation rejects missing, multi-line, wrong OID, timeout, and unsafe transport", async () => {
  const missing = await v2Fixture();
  try {
    git(missing.root, ["push", "-q", "origin", `:refs/heads/${missing.branch}`]);
    await assert.rejects(
      recordAutopilotDelivery(missing.root, missing.taskId, missing.source, "origin", missing.branch, join(missing.outside, "missing.json")),
      (error) => error.code === "delivery-remote-ref-missing",
    );
  } finally { await cleanup(missing); }

  for (const kind of ["wrong", "multi", "timeout"]) {
    const state = await v2Fixture();
    try {
      const expected = `${state.head}\trefs/heads/${state.branch}\n`;
      const output = kind === "wrong"
        ? `${"0".repeat(state.head.length)}\trefs/heads/${state.branch}\n`
        : `${expected}${expected}`;
      process.env.PATH = await fakeGitPath(state.outside, output, { hang: kind === "timeout" });
      await assert.rejects(
        recordAutopilotDelivery(state.root, state.taskId, state.source, "origin", state.branch, join(state.outside, `${kind}.json`)),
        (error) => error.code === (kind === "timeout" ? "delivery-remote-timeout" : "delivery-remote-ref-mismatch"),
      );
    } finally {
      process.env.PATH = originalPath;
      await cleanup(state);
    }
  }

  const unsafe = await v2Fixture();
  try {
    git(unsafe.root, ["remote", "set-url", "origin", "ext::sh -c id"]);
    await assert.rejects(
      recordAutopilotDelivery(unsafe.root, unsafe.taskId, unsafe.source, "origin", unsafe.branch, join(unsafe.outside, "unsafe.json")),
      (error) => error.code === "delivery-remote-url-unsafe",
    );
  } finally { await cleanup(unsafe); }
});

test("offline verifier rejects false boundary promotion and all embedded binding tampering", async () => {
  const state = await v2Fixture();
  try {
    const output = join(state.outside, "delivery.json");
    await recordAutopilotDelivery(state.root, state.taskId, state.source, "origin", state.branch, output);
    const valid = JSON.parse(await readFile(output, "utf8"));
    for (const mutate of [
      (evidence) => { evidence.boundaries.pushed = true; },
      (evidence) => { evidence.boundaries.productCommitTreeMembershipProven = true; },
      (evidence) => { evidence.productCommit.parentOid = "0".repeat(evidence.productCommit.parentOid.length); },
      (evidence) => { evidence.diffObservation.trackedPatch.sha256 = "0".repeat(64); },
      (evidence) => { evidence.remoteRefObservation.stdout.base64 = Buffer.from("forged\n").toString("base64"); },
    ]) {
      const forged = structuredClone(valid);
      mutate(forged);
      assert.throws(
        () => verifyAutopilotDeliveryEvidenceBytes(canonical(forged), state.taskId),
        (error) => error.code === "delivery-evidence-invalid",
      );
    }
  } finally { await cleanup(state); }
});
