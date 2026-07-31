import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildAcceptanceArtifact,
  buildTerminalArchive,
  buildTerminalReceipt,
  closeTask,
  executeBoundPatchTask,
  prepareBoundPatchTask,
  reviewRecordTask,
  reviewRejectTask,
  runFixedChecks,
  verifyTask,
} from "../src/autopilot-runtime.js";
import { canonicalSha256 } from "../src/autopilot-spec.js";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const cli = join(sourceRoot, "scripts/autopilot.mjs");
const projectTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/project.json"), "utf8"));
const taskTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));

function run(args, cwd = sourceRoot) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

function runAsync(args, cwd = sourceRoot) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function gitWithInput(root, args, input) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", input });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function gitBytes(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: null });
  assert.equal(result.status, 0, result.stderr?.toString() || result.stdout?.toString());
  return result.stdout;
}

function commit(root, message = "fixture") {
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=Runtime Test", "-c", "user.email=runtime@example.invalid", "commit", "-qm", message]);
}

function parsed(result) {
  assert.equal(result.stderr, "");
  const value = JSON.parse(result.stdout);
  assert.equal(value.schemaVersion, "system-design-workbench.autopilot-result.v1");
  return value;
}

async function fixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "sdw-runtime-"));
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "forbidden"), { recursive: true });
  await mkdir(join(root, "scripts"), { recursive: true });
  const project = structuredClone(projectTemplate);
  if (options.v2 !== true) {
    project.schemaVersion = "system-design-workbench.autopilot-project.v1";
    delete project.reviewPolicy;
    delete project.controllerSourceManifest;
  }
  const task = structuredClone(taskTemplate);
  task.execution = { kind: "external-worker-v1", patchSha256: null, patchBytes: null };
  task.authority.applyPatch = false;
  task.status = options.status ?? "READY";
  task.allowedPaths = options.allowedPaths ?? ["src/work.js"];
  task.forbiddenPaths = options.forbiddenPaths ?? ["forbidden"];
  task.baselineChecks = options.baselineChecks ?? ["syntax-check"];
  task.acceptanceChecks = options.acceptanceChecks ?? ["syntax-check"];
  task.budget.maxChangedFiles = options.maxChangedFiles ?? 3;
  task.budget.maxVerificationAttempts = 2;
  options.mutateProject?.(project);
  options.mutateTask?.(task);
  await writeFile(join(root, ".gitignore"), options.gitignore ?? ".autopilot/\n");
  await writeFile(join(root, "src/work.js"), options.source ?? "export const value = 1;\n");
  await writeFile(join(root, "forbidden/secret.js"), "export const secret = 1;\n");
  await writeFile(join(root, "scripts/check.mjs"), "process.exit(0);\n");
  if (options.controllerSourceDecoys === true) {
    await writeFile(join(root, "autopilot/controller-source.json"), "target controller manifest decoy\n");
    await writeFile(join(root, "src/autopilot-runtime.js"), "export const targetControllerDecoy = true;\n");
  }
  await writeFile(join(root, "autopilot/project.json"), `${JSON.stringify(project, null, 2)}\n`);
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task, null, 2)}\n`);
  git(root, ["init", "-q"]);
  commit(root);
  return { root, project, task };
}

function active(root) {
  return JSON.parse(readFileSync(join(root, ".autopilot/active.json"), "utf8"));
}

function operation(root, name, extra = []) {
  return run([name, "SDW-AUTO-001", "--root", root, ...extra]);
}

function fileSha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function runtimeTreeDigest(root) {
  const runtime = join(root, ".autopilot");
  const rows = [];
  async function walk(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const portablePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        rows.push({ path: portablePath, kind: "directory" });
        await walk(path, portablePath);
      } else {
        const bytes = await readFile(path);
        rows.push({ path: portablePath, kind: "file", bytes: bytes.length, sha256: fileSha256(bytes) });
      }
    }
  }
  await walk(runtime);
  return canonicalSha256(rows);
}

function targetSnapshot(root) {
  const head = git(root, ["rev-parse", "HEAD"]);
  const status = spawnSync("git", [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ], { cwd: root, encoding: null });
  assert.equal(status.status, 0);
  return { head, statusSha256: fileSha256(status.stdout) };
}

function exportOperation(root, runId, output, taskId = "SDW-AUTO-001") {
  return run([
    "export-closed",
    taskId,
    "--root",
    root,
    "--run",
    runId,
    "--output",
    output,
  ]);
}

function verifyExportOperation(input, taskId = "SDW-AUTO-001", cwd = sourceRoot) {
  return run(["verify-export", taskId, "--input", input], cwd);
}

async function closedFixture(options = {}) {
  const result = await reviewReadyFixture(options);
  const runId = active(result.root).runId;
  const closed = operation(result.root, "close");
  assert.equal(closed.status, 0, closed.stdout);
  return { ...result, runId };
}

async function preparedClosedFixture(options = {}) {
  const result = await fixture({
    v2: options.v2 === true,
    mutateTask(task) {
      task.status = "DRAFT";
      task.execution = {
        kind: "bound-patch-intent-v1",
        patchSha256: null,
        patchBytes: null,
      };
      task.authority.applyPatch = false;
      task.budget.maxVerificationAttempts = 1;
    },
  });
  const original = await readFile(join(result.root, "src/work.js"));
  await writeFile(join(result.root, "src/work.js"), "export const prepared = true;\n");
  const canonicalPatchBytes = gitBytes(result.root, [
    "diff",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
    "--",
    "src/work.js",
  ]);
  await writeFile(join(result.root, "src/work.js"), original);
  const canonicalPatchText = canonicalPatchBytes.toString("utf8");
  const patchText = canonicalPatchText.replace(/^index [^\n]+\n/mu, "");
  assert.notEqual(patchText, canonicalPatchText);
  const patchBytes = Buffer.from(patchText);
  gitWithInput(result.root, ["apply", "--check"], patchBytes);
  const patchDirectory = await realpath(await mkdtemp(join(tmpdir(), "sdw-prepared-patch-")));
  const patchPath = join(patchDirectory, "candidate.patch");
  await writeFile(patchPath, patchBytes);

  const prepared = await prepareBoundPatchTask(result.root, "SDW-AUTO-001", patchPath);
  await writeFile(
    join(result.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(prepared.readyTask, null, 2)}\n`,
  );
  commit(result.root, "install prepared TaskSpec");
  assert.equal(operation(result.root, "claim").status, 0);
  const executed = await executeBoundPatchTask(result.root, "SDW-AUTO-001", patchPath);
  assert.equal(executed.ok, true);
  assert.equal(operation(result.root, "verify").status, 0);
  const runId = active(result.root).runId;
  if (options.v2 === true) {
    const review = active(result.root);
    const reviewDirectory = await realpath(await mkdtemp(join(tmpdir(), "sdw-prepared-review-")));
    const reviewPath = join(reviewDirectory, "review.json");
    await writeFile(reviewPath, `${JSON.stringify({
      schemaVersion: "system-design-workbench.autopilot-review-input.v1",
      runId: review.runId,
      taskId: review.taskId,
      reviewSnapshotSha256: review.reviewSnapshotSha256,
      disposition: "proceed-to-close",
      reasonCodes: [],
    }, null, 2)}\n`);
    assert.equal((await reviewRecordTask(result.root, "SDW-AUTO-001", reviewPath)).ok, true);
  }
  assert.equal(operation(result.root, "close").status, 0);
  return {
    ...result,
    canonicalPatchBytes,
    patchBytes,
    patchDirectory,
    patchPath,
    prepared,
    runId,
  };
}

function replaceEvidenceRecord(record, raw) {
  const bytes = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
  return {
    ...record,
    bytes: bytes.length,
    sha256: fileSha256(bytes),
    base64: bytes.toString("base64"),
  };
}

function evidenceRecordJson(record) {
  return JSON.parse(Buffer.from(record.base64, "base64").toString("utf8"));
}

function refreshArchiveReceiptHashes(bundle, archive) {
  archive.terminalReceiptSha256 = bundle.receipts.at(-1).sha256;
  archive.acceptanceReceiptSha256 = bundle.receipts.find(
    (record) => record.path === archive.acceptanceReceipt,
  ).sha256;
  if (Object.hasOwn(archive, "reviewReceipt")) {
    archive.reviewReceiptSha256 = bundle.receipts.find(
      (record) => record.path === archive.reviewReceipt,
    ).sha256;
  }
}

function relinkReceiptChain(bundle, startIndex, mutate) {
  for (let index = startIndex; index < bundle.receipts.length; index += 1) {
    const raw = evidenceRecordJson(bundle.receipts[index]);
    if (index === startIndex) mutate(raw);
    if (index > 0) {
      raw.previousReceipt = bundle.receipts[index - 1].path;
      raw.previousReceiptSha256 = bundle.receipts[index - 1].sha256;
    }
    bundle.receipts[index] = replaceEvidenceRecord(bundle.receipts[index], raw);
  }
  const archive = evidenceRecordJson(bundle.archive);
  refreshArchiveReceiptHashes(bundle, archive);
  bundle.archive = replaceEvidenceRecord(bundle.archive, archive);
}

function rewriteReceiptChain(bundle, startIndex, mutate) {
  for (let index = startIndex; index < bundle.receipts.length; index += 1) {
    const raw = evidenceRecordJson(bundle.receipts[index]);
    mutate(raw, index);
    if (index > 0) {
      raw.previousReceipt = bundle.receipts[index - 1].path;
      raw.previousReceiptSha256 = bundle.receipts[index - 1].sha256;
    }
    bundle.receipts[index] = replaceEvidenceRecord(bundle.receipts[index], raw);
  }
  const archive = evidenceRecordJson(bundle.archive);
  refreshArchiveReceiptHashes(bundle, archive);
  bundle.archive = replaceEvidenceRecord(bundle.archive, archive);
}

function replaceFinalArtifactChanges(bundle, changes) {
  const archive = evidenceRecordJson(bundle.archive);
  const priorPath = archive.acceptanceArtifact;
  const priorHash = archive.acceptanceArtifactSha256;
  const artifactIndex = bundle.acceptanceArtifacts.findIndex(
    (record) => record.path === priorPath,
  );
  const artifact = evidenceRecordJson(bundle.acceptanceArtifacts[artifactIndex]);
  artifact.changes = structuredClone(changes);
  const artifactHash = canonicalSha256(artifact);
  const artifactPath = `.autopilot/acceptance/${artifactHash}.json`;
  bundle.acceptanceArtifacts[artifactIndex] = replaceEvidenceRecord(
    { ...bundle.acceptanceArtifacts[artifactIndex], path: artifactPath },
    artifact,
  );
  bundle.acceptanceArtifacts.sort((left, right) => left.path.localeCompare(right.path));

  let chainChanged = false;
  for (let index = 0; index < bundle.receipts.length; index += 1) {
    const receipt = evidenceRecordJson(bundle.receipts[index]);
    if (receipt.acceptanceArtifact === priorPath) {
      receipt.acceptanceArtifact = artifactPath;
      receipt.acceptanceArtifactSha256 = artifactHash;
      receipt.changes = structuredClone(changes);
      chainChanged = true;
    }
    if (receipt.reviewSnapshotSha256 === priorHash) {
      receipt.reviewSnapshotSha256 = artifactHash;
      chainChanged = true;
    }
    if (!chainChanged) continue;
    if (index > 0) {
      receipt.previousReceipt = bundle.receipts[index - 1].path;
      receipt.previousReceiptSha256 = bundle.receipts[index - 1].sha256;
    }
    bundle.receipts[index] = replaceEvidenceRecord(bundle.receipts[index], receipt);
  }

  archive.acceptanceArtifact = artifactPath;
  archive.acceptanceArtifactSha256 = artifactHash;
  archive.reviewSnapshotSha256 = artifactHash;
  archive.changes = structuredClone(changes);
  refreshArchiveReceiptHashes(bundle, archive);
  bundle.archive = replaceEvidenceRecord(bundle.archive, archive);
}

async function writeBundle(directory, name, bundle) {
  const path = join(directory, name);
  await writeFile(path, `${JSON.stringify(bundle, null, 2)}\n`);
  return path;
}

async function reviewReadyFixture(options = {}) {
  const result = await fixture(options);
  assert.equal(operation(result.root, "claim").status, 0);
  await writeFile(join(result.root, "src/work.js"), "export const reviewed = true;\n");
  assert.equal(operation(result.root, "verify").status, 0);
  return result;
}

test("DRAFT cannot be claimed", async () => {
  const { root } = await fixture({ status: "DRAFT" });
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "task-not-ready");
  assert.equal(existsSync(join(root, ".autopilot/active.json")), false);
});

test("claim persists CLAIMING before baseline and reaches RUNNING", async () => {
  const { root } = await fixture();
  const result = operation(root, "claim");
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parsed(result).state, "RUNNING");
  const state = active(root);
  assert.equal(state.state, "RUNNING");
  assert.equal(state.verificationAttempts, 0);
  assert.equal(state.maxVerificationAttempts, 2);
  assert.deepEqual(state.stopConditions, taskTemplate.stopConditions);
  assert.match(state.lastReceipt, /^\.autopilot\/receipts\//);
  assert.equal(existsSync(join(root, state.lastReceipt)), true);
  const receipt = JSON.parse(readFileSync(join(root, state.lastReceipt), "utf8"));
  assert.equal(receipt.claims.worktreeCleanAtLastCheck, true);
  assert.equal(receipt.claims.checkMappingFixedInSource, true);
});

test("duplicate and concurrent claims preserve the single-WIP invariant", async () => {
  const firstFixture = await fixture();
  assert.equal(operation(firstFixture.root, "claim").status, 0);
  const duplicate = operation(firstFixture.root, "claim");
  assert.equal(duplicate.status, 1);
  assert.equal(parsed(duplicate).error.code, "active-run-exists");

  const concurrentFixture = await fixture();
  const args = ["claim", "SDW-AUTO-001", "--root", concurrentFixture.root];
  const results = await Promise.all([runAsync(args), runAsync(args)]);
  assert.deepEqual(results.map((item) => item.status).sort(), [0, 1]);
  assert.ok(["controller-locked", "active-run-exists"].includes(parsed(results.find((item) => item.status === 1)).error.code));
  assert.equal(active(concurrentFixture.root).state, "RUNNING");
});

test("baseline failure conservatively retains FAILED active state", async () => {
  const { root } = await fixture({ source: "function {\n" });
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).state, "FAILED");
  assert.equal(active(root).failureCode, "baseline-check-failed");
});

test("baseline checks cannot leave a product delta and still enter RUNNING", async () => {
  const { root } = await fixture({ baselineChecks: ["project-check"] });
  await writeFile(join(root, "scripts/check.mjs"), [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync('src/work.js', 'export const baselineMutated = true;\\n');",
  ].join("\n"));
  commit(root, "mutating baseline");
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).state, "FAILED");
  assert.equal(parsed(result).error.code, "dirty-working-tree");
  const receipt = JSON.parse(readFileSync(join(root, active(root).lastReceipt), "utf8"));
  assert.equal(receipt.claims.worktreeCleanAtLastCheck, false);
});

test("status reports locks and rejects corrupt state", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await mkdir(join(root, ".autopilot/controller.lock"));
  const status = operation(root, "status");
  assert.equal(status.status, 0);
  assert.equal(parsed(status).lockPresent, true);
  await rm(join(root, ".autopilot/controller.lock"), { recursive: true });
  const state = active(root);
  state.unexpected = true;
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state)}\n`);
  const corrupt = operation(root, "status");
  assert.equal(corrupt.status, 1);
  assert.equal(parsed(corrupt).error.code, "corrupt-active-state");
});

test("runtime JSON reads reject oversized files, duplicate keys, and symlink substitution", async () => {
  const oversizedFixture = await fixture();
  assert.equal(operation(oversizedFixture.root, "claim").status, 0);
  await writeFile(
    join(oversizedFixture.root, ".autopilot/active.json"),
    Buffer.alloc((256 * 1024) + 1, 0x20),
  );
  let result = operation(oversizedFixture.root, "status");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "corrupt-active-state");

  const duplicateFixture = await fixture();
  assert.equal(operation(duplicateFixture.root, "claim").status, 0);
  const activePath = join(duplicateFixture.root, ".autopilot/active.json");
  const duplicateState = readFileSync(activePath, "utf8").replace(
    '  "state": "RUNNING",',
    '  "state": "RUNNING",\n  "sta\\u0074e": "FAILED",',
  );
  await writeFile(activePath, duplicateState);
  result = operation(duplicateFixture.root, "status");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "corrupt-active-state");

  const symlinkFixture = await fixture();
  assert.equal(operation(symlinkFixture.root, "claim").status, 0);
  const external = await mkdtemp(join(tmpdir(), "sdw-runtime-json-target-"));
  const target = join(external, "large.json");
  await writeFile(target, Buffer.alloc(512 * 1024, 0x20));
  await rm(join(symlinkFixture.root, ".autopilot/active.json"));
  await symlink(target, join(symlinkFixture.root, ".autopilot/active.json"));
  result = operation(symlinkFixture.root, "status");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "corrupt-active-state");
});

test("allowed change verifies to REVIEW_READY and close archives without external claims", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const value = 2;\n");
  const verified = operation(root, "verify");
  assert.equal(verified.status, 0, verified.stdout);
  assert.equal(parsed(verified).state, "REVIEW_READY");
  const state = active(root);
  const acceptanceReceipt = state.lastReceipt;
  const acceptanceReceiptSha256 = state.lastReceiptSha256;
  const reviewSnapshotSha256 = state.reviewSnapshotSha256;
  const receiptText = readFileSync(join(root, state.lastReceipt), "utf8");
  assert.doesNotMatch(receiptText, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(receiptText, /export const value/);
  const closed = operation(root, "close");
  assert.equal(closed.status, 0, closed.stdout);
  const closeEnvelope = parsed(closed);
  assert.equal(closeEnvelope.state, "CLOSED_SNAPSHOT");
  assert.equal(closeEnvelope.closureScope, "frozen-acceptance-artifact");
  assert.equal(closeEnvelope.liveWorktreeFrozen, false);
  assert.equal(closeEnvelope.reviewerAccepted, false);
  assert.equal(closeEnvelope.merged, false);
  const terminalReceipt = JSON.parse(readFileSync(join(root, closeEnvelope.receipt), "utf8"));
  assert.equal(terminalReceipt.previousReceipt, acceptanceReceipt);
  assert.equal(terminalReceipt.previousReceiptSha256, acceptanceReceiptSha256);
  assert.equal(terminalReceipt.reviewSnapshotSha256, reviewSnapshotSha256);
  assert.equal(terminalReceipt.acceptanceArtifact, state.acceptanceArtifact);
  assert.equal(terminalReceipt.acceptanceArtifactSha256, reviewSnapshotSha256);
  assert.equal(terminalReceipt.closureScope, "frozen-acceptance-artifact");
  assert.equal(terminalReceipt.liveWorktreeFrozen, false);
  assert.deepEqual(terminalReceipt.changes, [{ path: "src/work.js", statuses: ["tracked:M"] }]);
  const archive = JSON.parse(readFileSync(join(root, closeEnvelope.archive), "utf8"));
  assert.equal(archive.acceptanceReceipt, acceptanceReceipt);
  assert.equal(archive.acceptanceReceiptSha256, acceptanceReceiptSha256);
  assert.equal(archive.reviewSnapshotSha256, reviewSnapshotSha256);
  assert.equal(archive.terminalState, "CLOSED_SNAPSHOT");
  assert.equal(archive.acceptanceArtifact, state.acceptanceArtifact);
  assert.equal(archive.closureScope, "frozen-acceptance-artifact");
  const artifact = JSON.parse(readFileSync(join(root, state.acceptanceArtifact), "utf8"));
  assert.equal(canonicalSha256(artifact), reviewSnapshotSha256);
  assert.match(Buffer.from(artifact.trackedPatch.base64, "base64").toString("utf8"), /value = 2/);
  assert.equal(existsSync(join(root, ".autopilot/active.json")), false);
  assert.equal(existsSync(join(root, closeEnvelope.archive)), true);
});

test("requiresChanges with no diff reaches NO_DELTA and consumes an attempt", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).state, "NO_DELTA");
  assert.equal(active(root).verificationAttempts, 1);
});

test("requiresChanges=false rejects an unexpected business delta", async () => {
  const { root } = await fixture({ mutateTask(task) { task.requiresChanges = false; } });
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const unexpected = true;\n");
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "unexpected-delta");
  assert.equal(active(root).state, "FAILED");
});

test("runtime root symlinks fail closed", async () => {
  const { root } = await fixture();
  const target = await mkdtemp(join(tmpdir(), "sdw-runtime-external-root-"));
  await symlink(target, join(root, ".autopilot"));
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "runtime-root-invalid");
});

test("tracked runtime artifacts fail closed", async () => {
  const { root } = await fixture();
  await mkdir(join(root, ".autopilot"));
  await writeFile(join(root, ".autopilot/tracked.json"), "{}\n");
  git(root, ["add", "-f", ".autopilot/tracked.json"]);
  git(root, ["-c", "user.name=Runtime Test", "-c", "user.email=runtime@example.invalid", "commit", "-qm", "tracked runtime"]);
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "runtime-root-tracked");
});

for (const ignored of ["ignored/file.js", "ignored"] ) {
  test(`claim rejects ignored allowed scope ${ignored}`, async () => {
    const pattern = ignored.includes(".") ? "ignored/file.js" : "ignored/";
    const { root } = await fixture({
      allowedPaths: [ignored],
      gitignore: `.autopilot/\n${pattern}\n`,
    });
    const result = operation(root, "claim");
    assert.equal(result.status, 1);
    assert.equal(parsed(result).error.code, "allowed-path-ignored");
  });
}

test("claim rejects an existing ignored file nested below an otherwise visible allowed directory", async () => {
  const { root } = await fixture({
    allowedPaths: ["src/work-area"],
    gitignore: ".autopilot/\nsrc/work-area/*.secret\n",
  });
  await mkdir(join(root, "src/work-area"));
  await writeFile(join(root, "src/work-area/hidden.secret"), "not visible to ordinary Git diff\n");
  assert.equal(git(root, ["status", "--porcelain=v1"]), "");
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "allowed-path-ignored");
});

test("claim rejects tracked symlink descendants inside an allowed directory", async () => {
  const external = await mkdtemp(join(tmpdir(), "sdw-runtime-tracked-link-target-"));
  const { root } = await fixture({ allowedPaths: ["src/work-area"] });
  await mkdir(join(root, "src/work-area"));
  await symlink(external, join(root, "src/work-area/external-link"));
  commit(root, "tracked descendant symlink");
  const result = operation(root, "claim");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "allowed-path-tracked-symlink");
});

test("verify rejects a worker-staged symlink below an allowed directory", async () => {
  const external = await mkdtemp(join(tmpdir(), "sdw-runtime-worker-link-target-"));
  const { root } = await fixture({ allowedPaths: ["src/work-area"] });
  assert.equal(operation(root, "claim").status, 0);
  await mkdir(join(root, "src/work-area"));
  await symlink(external, join(root, "src/work-area/external-link"));
  git(root, ["add", "src/work-area/external-link"]);
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "allowed-path-tracked-symlink");
});

test("verify rejects an ignored file created below an allowed directory after claim", async () => {
  const { root } = await fixture({
    allowedPaths: ["src/work-area"],
    gitignore: ".autopilot/\nsrc/work-area/*.secret\n",
  });
  assert.equal(operation(root, "claim").status, 0);
  await mkdir(join(root, "src/work-area"));
  await writeFile(join(root, "src/work-area/hidden.secret"), "not visible to ordinary Git diff\n");
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "allowed-path-ignored");
  assert.equal(active(root).state, "FAILED");
});

test("unknown runtime task input is not reflected", async () => {
  const { root } = await fixture();
  const unknown = join(root, "private-task-id");
  const result = run(["status", unknown, "--root", root]);
  assert.equal(result.status, 2);
  const value = parsed(result);
  assert.equal(value.operation, "unknown");
  assert.doesNotMatch(result.stdout, new RegExp(unknown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

for (const variant of ["unstaged", "staged", "untracked", "delete", "rename", "mode"]) {
  test(`diff audit accepts in-scope ${variant} evidence`, async () => {
    const scopes = {
      untracked: ["src/work.js", "src/new.js"],
      rename: ["src/work.js", "src/moved.js"],
    };
    const { root } = await fixture({ allowedPaths: scopes[variant] ?? ["src/work.js"] });
    assert.equal(operation(root, "claim").status, 0);
    if (variant === "unstaged" || variant === "staged") {
      await writeFile(join(root, "src/work.js"), "export const value = 3;\n");
      if (variant === "staged") git(root, ["add", "src/work.js"]);
    } else if (variant === "untracked") {
      await writeFile(join(root, "src/new.js"), "export const added = true;\n");
    } else if (variant === "delete") {
      await rm(join(root, "src/work.js"));
    } else if (variant === "rename") {
      git(root, ["mv", "src/work.js", "src/moved.js"]);
    } else {
      await chmod(join(root, "src/work.js"), 0o755);
    }
    const result = operation(root, "verify");
    assert.equal(result.status, 0, result.stdout);
    assert.equal(parsed(result).state, "REVIEW_READY");
  });
}

const scopeFailures = [
  ["protected", async (root) => writeFile(join(root, "scripts/check.mjs"), "process.exit(1);\n"), "protected-path-change"],
  ["forbidden", async (root) => writeFile(join(root, "forbidden/secret.js"), "export const secret = 2;\n"), "forbidden-path-change"],
  ["out-of-scope", async (root) => writeFile(join(root, "outside.js"), "export default 1;\n"), "out-of-scope-change"],
];

for (const [name, mutate, code] of scopeFailures) {
  test(`verify fails closed for ${name} changes`, async () => {
    const { root } = await fixture();
    assert.equal(operation(root, "claim").status, 0);
    await mutate(root);
    const result = operation(root, "verify");
    assert.equal(result.status, 1);
    assert.equal(parsed(result).error.code, code);
    assert.equal(active(root).state, "FAILED");
    if (name === "protected") {
      const receipt = JSON.parse(readFileSync(join(root, active(root).lastReceipt), "utf8"));
      assert.equal(receipt.claims.diffAuditExecuted, true);
      assert.equal(receipt.claims.submodulesIncluded, true);
    }
  });
}

test("verify enforces maxChangedFiles after canonical deduplication", async () => {
  const { root } = await fixture({
    allowedPaths: ["src/work.js", "src/a.js", "src/b.js"],
    maxChangedFiles: 1,
  });
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/a.js"), "export const a = 1;\n");
  await writeFile(join(root, "src/b.js"), "export const b = 1;\n");
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "changed-file-budget-exceeded");
});

test("verify rejects submodule changes", async () => {
  const child = await mkdtemp(join(tmpdir(), "sdw-runtime-child-"));
  git(child, ["init", "-q"]);
  await writeFile(join(child, "child.js"), "export const child = 1;\n");
  commit(child, "child");
  const { root } = await fixture({ allowedPaths: ["vendor"] });
  git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "vendor/child"]);
  commit(root, "submodule");
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "vendor/child/child.js"), "export const child = 2;\n");
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "submodule-change");
});

test("verify rejects conflict state before checks", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const base = git(root, ["rev-parse", "HEAD:src/work.js"]);
  const ours = gitWithInput(root, ["hash-object", "-w", "--stdin"], "export const ours = 1;\n");
  const theirs = gitWithInput(root, ["hash-object", "-w", "--stdin"], "export const theirs = 1;\n");
  const zero = "0".repeat(base.length);
  gitWithInput(root, ["update-index", "--index-info"], [
    `0 ${zero}\tsrc/work.js`,
    `100644 ${base} 1\tsrc/work.js`,
    `100644 ${ours} 2\tsrc/work.js`,
    `100644 ${theirs} 3\tsrc/work.js`,
    "",
  ].join("\n"));
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "git-conflict");
});

test("verify re-resolves changed allowed symlinks", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const external = await mkdtemp(join(tmpdir(), "sdw-runtime-symlink-target-"));
  await rm(join(root, "src/work.js"));
  await symlink(join(external, "outside.js"), join(root, "src/work.js"));
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "unsafe-allowed-path");
});

test("verify reapplies forbidden and allowed scope policy to symlink targets", async () => {
  for (const [target, code] of [
    ["../forbidden/secret.js", "resolved-forbidden-path"],
    ["../outside.js", "resolved-out-of-scope-path"],
  ]) {
    const { root } = await fixture();
    await writeFile(join(root, "outside.js"), "export const outside = true;\n");
    commit(root, "unprotected out-of-scope target");
    assert.equal(operation(root, "claim").status, 0);
    await rm(join(root, "src/work.js"));
    await symlink(target, join(root, "src/work.js"));
    const result = operation(root, "verify");
    assert.equal(result.status, 1);
    assert.equal(parsed(result).error.code, code);
    assert.equal(active(root).state, "FAILED");
  }
});

test("verify rechecks legal and protected diff changes made during acceptance", async () => {
  for (const kind of ["legal", "protected"]) {
    const { root } = await fixture({ acceptanceChecks: ["project-check"] });
    const target = kind === "legal" ? "src/work.js" : "scripts/check.mjs";
    const content = kind === "legal"
      ? "export const duringCheck = true;\\n"
      : "process.exit(0);\\n";
    await writeFile(join(root, "scripts/check.mjs"), [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)});`,
    ].join("\n"));
    commit(root, "mutating acceptance check");
    assert.equal(operation(root, "claim").status, 0);
    await writeFile(join(root, "src/work.js"), "export const beforeCheck = true;\n");
    const result = operation(root, "verify");
    assert.equal(result.status, 1);
    assert.equal(
      parsed(result).error.code,
      kind === "legal" ? "verification-snapshot-changed" : "protected-path-change",
    );
    assert.equal(active(root).state, "FAILED");
  }
});

test("acceptance failure authorizes one repair and the second attempt can succeed", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "function {\n");
  const first = operation(root, "verify");
  assert.equal(first.status, 1);
  assert.equal(parsed(first).state, "REPAIR_AUTHORIZED");
  assert.equal(active(root).verificationAttempts, 1);
  await writeFile(join(root, "src/work.js"), "export const repaired = true;\n");
  const second = operation(root, "verify");
  assert.equal(second.status, 0, second.stdout);
  assert.equal(parsed(second).state, "REVIEW_READY");
  assert.equal(active(root).verificationAttempts, 2);
});

test("second acceptance failure exhausts the repair budget", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "function {\n");
  assert.equal(parsed(operation(root, "verify")).state, "REPAIR_AUTHORIZED");
  const second = operation(root, "verify");
  assert.equal(second.status, 1);
  assert.equal(parsed(second).state, "FAILED");
  assert.equal(active(root).verificationAttempts, 2);
});

test("VERIFYING and attempt reservation are visible before a slow acceptance check finishes", async () => {
  const { root } = await fixture({ acceptanceChecks: ["project-check"] });
  await writeFile(join(root, "scripts/check.mjs"), "setTimeout(() => process.exit(0), 700);\n");
  commit(root, "slow check");
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const value = 4;\n");
  const pending = runAsync(["verify", "SDW-AUTO-001", "--root", root]);
  let observed = null;
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    observed = active(root);
    if (observed.state === "VERIFYING") break;
  }
  assert.equal(observed.state, "VERIFYING");
  assert.equal(observed.verificationAttempts, 1);
  assert.equal((await pending).status, 0);
});

test("budget, HEAD, and input drift become FAILED after attempt reservation", async () => {
  const budgetFixture = await fixture();
  assert.equal(operation(budgetFixture.root, "claim").status, 0);
  let state = active(budgetFixture.root);
  state.startedAt = new Date(Date.now() - 120_000).toISOString();
  state.deadlineAt = new Date(Date.now() - 60_000).toISOString();
  await writeFile(join(budgetFixture.root, ".autopilot/active.json"), `${JSON.stringify(state)}\n`);
  let result = operation(budgetFixture.root, "verify");
  assert.equal(parsed(result).error.code, "budget-exhausted");
  assert.equal(active(budgetFixture.root).verificationAttempts, 1);
  let failureReceipt = JSON.parse(readFileSync(join(budgetFixture.root, active(budgetFixture.root).lastReceipt), "utf8"));
  assert.equal(failureReceipt.claims.diffAuditExecuted, false);
  assert.equal(failureReceipt.claims.submodulesIncluded, false);

  const headFixture = await fixture();
  assert.equal(operation(headFixture.root, "claim").status, 0);
  await writeFile(join(headFixture.root, "head.txt"), "new head\n");
  commit(headFixture.root, "advance head");
  result = operation(headFixture.root, "verify");
  assert.equal(parsed(result).error.code, "claimed-head-changed");
  assert.equal(active(headFixture.root).state, "FAILED");
  failureReceipt = JSON.parse(readFileSync(join(headFixture.root, active(headFixture.root).lastReceipt), "utf8"));
  assert.equal(failureReceipt.claims.diffAuditExecuted, false);
  let driftStatus = operation(headFixture.root, "status");
  assert.equal(driftStatus.status, 0);
  assert.equal(parsed(driftStatus).bindingOk, false);
  assert.equal(parsed(driftStatus).bindingErrorCode, "claimed-head-changed");
  const parkedHead = operation(headFixture.root, "park", ["--reason", "task-input-changed"]);
  assert.equal(parkedHead.status, 0, parkedHead.stdout);

  const inputFixture = await fixture();
  assert.equal(operation(inputFixture.root, "claim").status, 0);
  git(inputFixture.root, ["update-index", "--skip-worktree", "autopilot/tasks/SDW-AUTO-001.json"]);
  const task = JSON.parse(await readFile(join(inputFixture.root, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
  task.objective = `${task.objective} drift`;
  await writeFile(join(inputFixture.root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task)}\n`);
  result = operation(inputFixture.root, "verify");
  assert.equal(parsed(result).error.code, "task-input-changed");
  assert.equal(active(inputFixture.root).state, "FAILED");
  driftStatus = operation(inputFixture.root, "status");
  assert.equal(driftStatus.status, 0);
  assert.equal(parsed(driftStatus).bindingErrorCode, "task-input-changed");
  const parkedInput = operation(inputFixture.root, "park", ["--reason", "task-input-changed"]);
  assert.equal(parkedInput.status, 0, parkedInput.stdout);
});

test("committed check recipe drift is source binding drift and never executes the new command", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  git(root, ["update-index", "--skip-worktree", "autopilot/project.json"]);
  const project = JSON.parse(await readFile(join(root, "autopilot/project.json"), "utf8"));
  project.checks[0].timeoutMs = 1;
  project.checks[0].kind = "argv-v1";
  project.checks[0].argv = ["definitely-not-a-real-command"];
  await writeFile(join(root, "autopilot/project.json"), `${JSON.stringify(project)}\n`);
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "task-input-changed");
  assert.equal(active(root).state, "FAILED");
  const receipt = JSON.parse(readFileSync(join(root, active(root).lastReceipt), "utf8"));
  assert.deepEqual(receipt.checks, []);
});

test("claim-bound stop conditions allow parking prior failures after later drift", async () => {
  const budgetFixture = await fixture();
  assert.equal(operation(budgetFixture.root, "claim").status, 0);
  let state = active(budgetFixture.root);
  state.startedAt = new Date(Date.now() - 120_000).toISOString();
  state.deadlineAt = new Date(Date.now() - 60_000).toISOString();
  await writeFile(join(budgetFixture.root, ".autopilot/active.json"), `${JSON.stringify(state)}\n`);
  assert.equal(parsed(operation(budgetFixture.root, "verify")).error.code, "budget-exhausted");
  await writeFile(join(budgetFixture.root, "after-budget.txt"), "advance\n");
  commit(budgetFixture.root, "head drift after budget failure");
  const parkedBudget = operation(budgetFixture.root, "park", ["--reason", "budget-exhausted"]);
  assert.equal(parkedBudget.status, 0, parkedBudget.stdout);

  const acceptanceFixture = await fixture();
  assert.equal(operation(acceptanceFixture.root, "claim").status, 0);
  await writeFile(join(acceptanceFixture.root, "src/work.js"), "function {\n");
  assert.equal(parsed(operation(acceptanceFixture.root, "verify")).state, "REPAIR_AUTHORIZED");
  assert.equal(parsed(operation(acceptanceFixture.root, "verify")).state, "FAILED");
  git(acceptanceFixture.root, ["update-index", "--skip-worktree", "autopilot/tasks/SDW-AUTO-001.json"]);
  const task = JSON.parse(await readFile(join(acceptanceFixture.root, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
  task.objective = `${task.objective} drift`;
  await writeFile(join(acceptanceFixture.root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task)}\n`);
  const parkedAcceptance = operation(
    acceptanceFixture.root,
    "park",
    ["--reason", "verification-attempts-exhausted"],
  );
  assert.equal(parkedAcceptance.status, 0, parkedAcceptance.stdout);
});

test("park requires a declared reason and releases non-review active state", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const invalid = operation(root, "park", ["--reason", "made-up"]);
  assert.equal(invalid.status, 1);
  assert.equal(parsed(invalid).error.code, "undeclared-park-reason");
  const parked = operation(root, "park", ["--reason", "budget-exhausted"]);
  assert.equal(parked.status, 0, parked.stdout);
  assert.equal(parsed(parked).state, "PARKED");
  assert.equal(existsSync(join(root, ".autopilot/active.json")), false);
});

test("close is allowed only from REVIEW_READY", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const blocked = operation(root, "close");
  assert.equal(blocked.status, 1);
  assert.equal(parsed(blocked).error.code, "close-state-invalid");
  assert.equal(existsSync(join(root, ".autopilot/active.json")), true);
});

test("close rechecks the REVIEW_READY content snapshot", async () => {
  const { root } = await reviewReadyFixture();
  const snapshot = active(root).reviewSnapshotSha256;
  assert.match(snapshot, /^[0-9a-f]{64}$/);
  await writeFile(join(root, "src/work.js"), "export const afterReview = true;\n");
  const result = operation(root, "close");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "close-snapshot-changed");
  assert.equal(active(root).state, "FAILED");
  assert.equal(existsSync(join(root, ".autopilot/archive")), false);
});

test("verify rejects a write after artifact installation and preserves the accepted copy", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const accepted = "export const acceptedBeforeCopyRace = true;\n";
  await writeFile(join(root, "src/work.js"), accepted);
  let artifactPath;
  const result = await verifyTask(root, "SDW-AUTO-001", {
    async afterAcceptanceArtifactInstalled(event) {
      artifactPath = event.artifactPath;
      await writeFile(join(root, "src/work.js"), "export const racedAfterCopy = true;\n");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "verification-snapshot-changed");
  assert.equal(active(root).state, "FAILED");
  const artifact = JSON.parse(await readFile(join(root, artifactPath), "utf8"));
  const patch = Buffer.from(artifact.trackedPatch.base64, "base64").toString("utf8");
  assert.match(patch, /acceptedBeforeCopyRace/);
  assert.doesNotMatch(patch, /racedAfterCopy/);
});

test("close freezes the acceptance artifact without claiming the live worktree is frozen", async () => {
  const { root } = await reviewReadyFixture();
  const state = active(root);
  const result = await closeTask(root, "SDW-AUTO-001", {
    async afterFinalLiveValidation() {
      await writeFile(join(root, "src/work.js"), "export const changedAfterFinalCheck = true;\n");
    },
  });
  assert.equal(result.state, "CLOSED_SNAPSHOT");
  assert.equal(result.liveWorktreeFrozen, false);
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const changedAfterFinalCheck = true;\n");
  const artifact = JSON.parse(await readFile(join(root, state.acceptanceArtifact), "utf8"));
  const patch = Buffer.from(artifact.trackedPatch.base64, "base64").toString("utf8");
  assert.match(patch, /reviewed = true/);
  assert.doesNotMatch(patch, /changedAfterFinalCheck/);
});

test("close recovery trusts an installed terminal receipt and retains the frozen artifact", async () => {
  const { root } = await reviewReadyFixture();
  const artifactPath = active(root).acceptanceArtifact;
  await assert.rejects(closeTask(root, "SDW-AUTO-001", {
    async afterTerminalReceiptInstalled() {
      await writeFile(join(root, "src/work.js"), "export const changedAfterReceipt = true;\n");
      throw new Error("simulated receipt crash after concurrent write");
    },
  }), /simulated receipt crash/);
  assert.equal(active(root).state, "CLOSE_PENDING");
  const recovered = operation(root, "close");
  assert.equal(recovered.status, 0, recovered.stdout);
  assert.equal(parsed(recovered).state, "CLOSED_SNAPSHOT");
  const artifact = JSON.parse(await readFile(join(root, artifactPath), "utf8"));
  assert.doesNotMatch(
    Buffer.from(artifact.trackedPatch.base64, "base64").toString("utf8"),
    /changedAfterReceipt/,
  );
});

test("verify fails closed on a content-addressed acceptance artifact collision", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const collision = true;\n");
  const state = active(root);
  const changes = [{ path: "src/work.js", statuses: ["tracked:M"] }];
  const expected = await buildAcceptanceArtifact(root, state, changes);
  const expectedHash = canonicalSha256(expected);
  const collision = structuredClone(expected);
  collision.projectHash = "0".repeat(64);
  await mkdir(join(root, ".autopilot/acceptance"), { recursive: true });
  await writeFile(
    join(root, `.autopilot/acceptance/${expectedHash}.json`),
    `${JSON.stringify(collision, null, 2)}\n`,
  );
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "runtime-artifact-collision");
  assert.equal(active(root).state, "FAILED");
});

test("verify rejects acceptance artifacts larger than 4 MiB", async () => {
  const { root } = await fixture({ allowedPaths: ["src/large.bin"] });
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/large.bin"), Buffer.alloc(3 * 1024 * 1024, 0x41));
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "acceptance-artifact-too-large");
  assert.equal(active(root).state, "FAILED");
});

test("acceptance artifact freezes complete bytes and mode for every untracked regular file", async () => {
  const { root } = await fixture({ allowedPaths: ["src/new.bin"] });
  assert.equal(operation(root, "claim").status, 0);
  const bytes = Buffer.from([0x00, 0xff, 0x0a, 0x41]);
  await writeFile(join(root, "src/new.bin"), bytes);
  await chmod(join(root, "src/new.bin"), 0o750);
  const result = operation(root, "verify");
  assert.equal(result.status, 0, result.stdout);
  const state = active(root);
  const artifact = JSON.parse(await readFile(join(root, state.acceptanceArtifact), "utf8"));
  assert.deepEqual(artifact.untrackedFiles, [{
    path: "src/new.bin",
    mode: 0o750,
    bytes: bytes.length,
    sha256: fileSha256(bytes),
    base64: bytes.toString("base64"),
  }]);
});

test("terminal close recovers idempotently from pending, receipt, and archive crashes", async () => {
  for (const phase of ["pending", "receipt-only", "archive-existing"]) {
    const { root } = await reviewReadyFixture();
    if (phase === "pending") {
      await assert.rejects(closeTask(root, "SDW-AUTO-001", {
        afterClosePending() { throw new Error("simulated pending crash"); },
      }), /simulated pending crash/);
    } else if (phase === "receipt-only") {
      await assert.rejects(closeTask(root, "SDW-AUTO-001", {
        afterTerminalReceiptInstalled() { throw new Error("simulated receipt crash"); },
      }), /simulated receipt crash/);
    } else {
      await assert.rejects(closeTask(root, "SDW-AUTO-001", {
        afterArchiveInstalled() { throw new Error("simulated archive crash"); },
      }), /simulated archive crash/);
    }
    assert.equal(active(root).state, "CLOSE_PENDING");
    const recovered = operation(root, "close");
    assert.equal(recovered.status, 0, recovered.stdout);
    assert.equal(parsed(recovered).state, "CLOSED_SNAPSHOT");
    assert.equal(existsSync(join(root, ".autopilot/active.json")), false);
  }
});

test("terminal park recovers idempotently from a matching receipt", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const state = active(root);
  const receipt = buildTerminalReceipt(state, "park", "budget-exhausted", [], "2026-01-01T00:00:00.000Z");
  const receiptPath = `.autopilot/receipts/${state.runId}/${String(state.generation + 1).padStart(6, "0")}-park.json`;
  await writeFile(join(root, receiptPath), `${JSON.stringify(receipt, null, 2)}\n`);
  const parked = operation(root, "park", ["--reason", "budget-exhausted"]);
  assert.equal(parked.status, 0, parked.stdout);
  assert.equal(existsSync(join(root, ".autopilot/active.json")), false);
});

test("terminal artifact collisions never overwrite evidence", async () => {
  for (const artifact of ["receipt", "archive"]) {
    const { root } = await reviewReadyFixture();
    await assert.rejects(closeTask(root, "SDW-AUTO-001", {
      afterClosePending() { throw new Error("leave pending"); },
    }), /leave pending/);
    const state = active(root);
    const changes = [{ path: "src/work.js", statuses: ["tracked:M"] }];
    const receipt = buildTerminalReceipt(state, "close", null, changes, "2026-01-01T00:00:00.000Z");
    const receiptPath = `.autopilot/receipts/${state.runId}/${String(state.generation + 1).padStart(6, "0")}-close.json`;
    const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
    await writeFile(join(root, receiptPath), receiptText);
    if (artifact === "receipt") {
      receipt.projectHash = "0".repeat(64);
      await writeFile(join(root, receiptPath), `${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      const archive = buildTerminalArchive(
        state,
        "close",
        null,
        changes,
        receiptPath,
        fileSha256(receiptText),
      );
      archive.projectHash = "0".repeat(64);
      await mkdir(join(root, ".autopilot/archive"), { recursive: true });
      await writeFile(
        join(root, `.autopilot/archive/${state.runId}-g${String(state.generation + 1).padStart(6, "0")}-close.json`),
        `${JSON.stringify(archive, null, 2)}\n`,
      );
    }
    const result = operation(root, "close");
    assert.equal(result.status, 1);
    assert.equal(parsed(result).error.code, "runtime-artifact-collision");
    assert.equal(existsSync(join(root, ".autopilot/active.json")), true);
  }
});

test("strict receipt validation rejects shape corruption even with a matching active hash", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  const state = active(root);
  const receiptPath = join(root, state.lastReceipt);
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.claims.extra = true;
  const content = `${JSON.stringify(receipt, null, 2)}\n`;
  await writeFile(receiptPath, content);
  state.lastReceiptSha256 = fileSha256(content);
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
  const status = operation(root, "status");
  assert.equal(status.status, 1);
  assert.equal(parsed(status).error.code, "corrupt-runtime-receipt");
});

test("review rejection preserves frozen evidence and a different repair can reach REVIEW_READY", async () => {
  const { root } = await reviewReadyFixture();
  const reviewed = active(root);
  const acceptedReceipt = reviewed.lastReceipt;
  const acceptedReceiptSha256 = reviewed.lastReceiptSha256;
  const rejectedHash = reviewed.reviewSnapshotSha256;
  const artifactBytes = readFileSync(join(root, reviewed.acceptanceArtifact));

  const rejected = operation(root, "review-reject");
  assert.equal(rejected.status, 0, rejected.stdout);
  const rejectionEnvelope = parsed(rejected);
  assert.equal(rejectionEnvelope.state, "REPAIR_AUTHORIZED");
  assert.equal(rejectionEnvelope.repairAuthorized, true);
  assert.equal(rejectionEnvelope.verificationAttempts, 1);
  assert.equal(rejectionEnvelope.rejectedReviewSnapshotSha256, rejectedHash);
  const state = active(root);
  assert.equal(state.failureCode, "review-rejected");
  assert.equal(state.reviewSnapshotSha256, null);
  assert.equal(state.acceptanceArtifact, null);
  assert.equal(state.acceptanceArtifactSha256, null);
  assert.equal(state.rejectedReviewSnapshotSha256, rejectedHash);
  assert.deepEqual(readFileSync(join(root, `.autopilot/acceptance/${rejectedHash}.json`)), artifactBytes);
  const receipt = JSON.parse(readFileSync(join(root, state.lastReceipt), "utf8"));
  assert.equal(receipt.operation, "review-reject");
  assert.equal(receipt.previousReceipt, acceptedReceipt);
  assert.equal(receipt.previousReceiptSha256, acceptedReceiptSha256);
  assert.equal(receipt.reviewSnapshotSha256, rejectedHash);
  assert.equal(receipt.acceptanceArtifact, `.autopilot/acceptance/${rejectedHash}.json`);
  assert.equal(receipt.acceptanceArtifactSha256, rejectedHash);
  assert.deepEqual(receipt.changes, [{ path: "src/work.js", statuses: ["tracked:M"] }]);
  const status = operation(root, "status");
  assert.equal(status.status, 0, status.stdout);
  assert.equal(parsed(status).rejectedReviewSnapshotSha256, rejectedHash);
  const close = operation(root, "close");
  assert.equal(close.status, 1);
  assert.equal(parsed(close).error.code, "close-state-invalid");

  await writeFile(join(root, "src/work.js"), "export const repairedAfterReview = true;\n");
  const verified = operation(root, "verify");
  assert.equal(verified.status, 0, verified.stdout);
  assert.equal(parsed(verified).state, "REVIEW_READY");
  assert.equal(active(root).verificationAttempts, 2);
  assert.equal(active(root).rejectedReviewSnapshotSha256, null);
  assert.notEqual(active(root).reviewSnapshotSha256, rejectedHash);
});

test("replaying a rejected snapshot consumes the remaining attempt without running checks", async () => {
  const { root } = await reviewReadyFixture();
  const rejectedHash = active(root).reviewSnapshotSha256;
  assert.equal(operation(root, "review-reject").status, 0);
  const replayed = operation(root, "verify");
  assert.equal(replayed.status, 1);
  const envelope = parsed(replayed);
  assert.equal(envelope.state, "FAILED");
  assert.equal(envelope.error.code, "rejected-snapshot-replayed");
  assert.equal(envelope.verificationAttempts, 2);
  const state = active(root);
  assert.equal(state.rejectedReviewSnapshotSha256, rejectedHash);
  const receipt = JSON.parse(readFileSync(join(root, state.lastReceipt), "utf8"));
  assert.equal(receipt.operation, "verify");
  assert.equal(receipt.failureCode, "rejected-snapshot-replayed");
  assert.deepEqual(receipt.checks, []);
  assert.equal(receipt.reviewSnapshotSha256, rejectedHash);
});

test("status reads the reserved second attempt while rejected repair verify is slow", async () => {
  const { root } = await fixture({ acceptanceChecks: ["project-check"] });
  await writeFile(join(root, "scripts/check.mjs"), "setTimeout(() => process.exit(0), 700);\n");
  commit(root, "slow rejection repair check");
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const firstReview = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const rejectedHash = active(root).reviewSnapshotSha256;
  assert.equal(operation(root, "review-reject").status, 0);
  await writeFile(join(root, "src/work.js"), "export const changedRepair = true;\n");

  const pending = runAsync(["verify", "SDW-AUTO-001", "--root", root]);
  let observed = null;
  for (let index = 0; index < 30; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    const status = operation(root, "status");
    if (status.status === 0 && parsed(status).state === "VERIFYING") {
      observed = parsed(status);
      break;
    }
  }
  assert.notEqual(observed, null);
  assert.equal(observed.verificationAttempts, 2);
  assert.equal(observed.rejectedReviewSnapshotSha256, rejectedHash);
  assert.equal(observed.lockPresent, true);

  const completed = await pending;
  assert.equal(completed.status, 0, completed.stdout);
  assert.equal(parsed(completed).state, "REVIEW_READY");
  assert.equal(active(root).rejectedReviewSnapshotSha256, null);
});

test("strict active validation rejects a VERIFYING generation gap", async () => {
  const { root } = await reviewReadyFixture();
  assert.equal(operation(root, "review-reject").status, 0);
  const state = active(root);
  state.state = "VERIFYING";
  state.generation += 2;
  state.verificationAttempts += 1;
  state.failureCode = null;
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
  const status = operation(root, "status");
  assert.equal(status.status, 1);
  assert.equal(parsed(status).error.code, "corrupt-active-state");
});

test("rejecting an attempt-two review exhausts attempts and remains parkable", async () => {
  const { root } = await fixture();
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "function {\n");
  assert.equal(parsed(operation(root, "verify")).state, "REPAIR_AUTHORIZED");
  await writeFile(join(root, "src/work.js"), "export const secondReview = true;\n");
  assert.equal(parsed(operation(root, "verify")).state, "REVIEW_READY");
  const rejected = operation(root, "review-reject");
  assert.equal(rejected.status, 1);
  const envelope = parsed(rejected);
  assert.equal(envelope.state, "FAILED");
  assert.equal(envelope.error.code, "verification-attempts-exhausted");
  assert.equal(envelope.repairAuthorized, false);
  assert.equal(active(root).verificationAttempts, 2);
  const parked = operation(root, "park", ["--reason", "verification-attempts-exhausted"]);
  assert.equal(parked.status, 0, parked.stdout);
});

test("review rejection is invalid outside REVIEW_READY", async () => {
  const running = await fixture();
  assert.equal(operation(running.root, "claim").status, 0);
  let rejected = operation(running.root, "review-reject");
  assert.equal(rejected.status, 1);
  assert.equal(parsed(rejected).error.code, "review-reject-state-invalid");

  const repair = await reviewReadyFixture();
  assert.equal(operation(repair.root, "review-reject").status, 0);
  rejected = operation(repair.root, "review-reject");
  assert.equal(rejected.status, 1);
  assert.equal(parsed(rejected).error.code, "review-reject-state-invalid");

  const pending = await reviewReadyFixture();
  await assert.rejects(closeTask(pending.root, "SDW-AUTO-001", {
    afterClosePending() { throw new Error("leave close pending"); },
  }), /leave close pending/);
  rejected = operation(pending.root, "review-reject");
  assert.equal(rejected.status, 1);
  assert.equal(parsed(rejected).error.code, "review-reject-state-invalid");
});

test("review rejection records frozen evidence despite live diff or HEAD drift", async () => {
  const live = await reviewReadyFixture();
  await writeFile(join(live.root, "forbidden/secret.js"), "export const changed = true;\n");
  assert.equal(operation(live.root, "review-reject").status, 0);
  let verified = operation(live.root, "verify");
  assert.equal(verified.status, 1);
  assert.equal(parsed(verified).error.code, "forbidden-path-change");

  const head = await reviewReadyFixture();
  await writeFile(join(head.root, "head-drift.txt"), "new head\n");
  commit(head.root, "advance after review");
  assert.equal(operation(head.root, "review-reject").status, 0);
  verified = operation(head.root, "verify");
  assert.equal(verified.status, 1);
  assert.equal(parsed(verified).error.code, "claimed-head-changed");
});

test("expired review rejection fails with budget-exhausted", async () => {
  const { root } = await reviewReadyFixture();
  const state = active(root);
  state.deadlineAt = new Date(Date.now() - 1).toISOString();
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
  const rejected = operation(root, "review-reject");
  assert.equal(rejected.status, 1);
  const envelope = parsed(rejected);
  assert.equal(envelope.state, "FAILED");
  assert.equal(envelope.error.code, "budget-exhausted");
  assert.equal(envelope.repairAuthorized, false);
});

test("review rejection receipt recovery uses receipt time across the deadline", async () => {
  const { root } = await reviewReadyFixture();
  const state = active(root);
  const deadline = Date.now() + 1500;
  state.deadlineAt = new Date(deadline).toISOString();
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
  await assert.rejects(reviewRejectTask(root, "SDW-AUTO-001", {
    afterReviewRejectReceiptInstalled() { throw new Error("simulated reject receipt crash"); },
  }), /simulated reject receipt crash/);
  assert.equal(active(root).state, "REVIEW_READY");
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now() + 50)));
  const recovered = await reviewRejectTask(root, "SDW-AUTO-001");
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, "REPAIR_AUTHORIZED");
  assert.equal(recovered.repairAuthorized, true);
});

test("NO_DELTA after a rejected review preserves the rejected snapshot binding", async () => {
  const { root } = await reviewReadyFixture();
  const rejectedHash = active(root).reviewSnapshotSha256;
  assert.equal(operation(root, "review-reject").status, 0);
  const rejectionReceipt = active(root).lastReceipt;
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  const verified = operation(root, "verify");
  assert.equal(verified.status, 1);
  const envelope = parsed(verified);
  assert.equal(envelope.state, "NO_DELTA");
  assert.equal(envelope.verificationAttempts, 2);
  assert.equal(envelope.rejectedReviewSnapshotSha256, rejectedHash);
  const state = active(root);
  assert.equal(state.rejectedReviewSnapshotSha256, rejectedHash);
  const receipt = JSON.parse(readFileSync(join(root, state.lastReceipt), "utf8"));
  assert.equal(receipt.failureCode, "no-delta");
  assert.equal(receipt.previousReceipt, rejectionReceipt);
  const status = operation(root, "status");
  assert.equal(status.status, 0, status.stdout);
  assert.equal(parsed(status).rejectedReviewSnapshotSha256, rejectedHash);
});

test("expired review rejection receipt recovers the same FAILED decision", async () => {
  const { root } = await reviewReadyFixture();
  const state = active(root);
  state.deadlineAt = new Date(Date.now() - 1).toISOString();
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
  await assert.rejects(reviewRejectTask(root, "SDW-AUTO-001", {
    afterReviewRejectReceiptInstalled() { throw new Error("expired rejection receipt crash"); },
  }), /expired rejection receipt crash/);
  assert.equal(active(root).state, "REVIEW_READY");
  const recovered = await reviewRejectTask(root, "SDW-AUTO-001");
  assert.equal(recovered.ok, false);
  assert.equal(recovered.state, "FAILED");
  assert.equal(recovered.error.code, "budget-exhausted");
  assert.equal(recovered.repairAuthorized, false);
});

test("review rejection collisions and rejected-history mismatches fail closed", async () => {
  const collision = await reviewReadyFixture();
  await assert.rejects(reviewRejectTask(collision.root, "SDW-AUTO-001", {
    afterReviewRejectReceiptInstalled() { throw new Error("leave orphan"); },
  }), /leave orphan/);
  const collisionState = active(collision.root);
  const orphanPath = `.autopilot/receipts/${collisionState.runId}/${String(collisionState.generation + 1).padStart(6, "0")}-review-reject.json`;
  const orphan = JSON.parse(readFileSync(join(collision.root, orphanPath), "utf8"));
  orphan.projectHash = "0".repeat(64);
  await writeFile(join(collision.root, orphanPath), `${JSON.stringify(orphan, null, 2)}\n`);
  await assert.rejects(
    reviewRejectTask(collision.root, "SDW-AUTO-001"),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(active(collision.root).state, "REVIEW_READY");

  const mismatch = await reviewReadyFixture();
  assert.equal(operation(mismatch.root, "review-reject").status, 0);
  const mismatchState = active(mismatch.root);
  const receiptPath = join(mismatch.root, mismatchState.lastReceipt);
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  receipt.changes = [{ path: "src/other.js", statuses: ["tracked:M"] }];
  const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
  await writeFile(receiptPath, receiptText);
  mismatchState.lastReceiptSha256 = fileSha256(receiptText);
  await writeFile(
    join(mismatch.root, ".autopilot/active.json"),
    `${JSON.stringify(mismatchState, null, 2)}\n`,
  );
  const status = operation(mismatch.root, "status");
  assert.equal(status.status, 1);
  assert.equal(parsed(status).error.code, "corrupt-runtime-receipt");
});

test("strict active validation requires a valid rejected snapshot field", async () => {
  for (const mutate of [
    (state) => { delete state.rejectedReviewSnapshotSha256; },
    (state) => { state.rejectedReviewSnapshotSha256 = "not-a-hash"; },
  ]) {
    const { root } = await fixture();
    assert.equal(operation(root, "claim").status, 0);
    const state = active(root);
    mutate(state);
    await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
    const status = operation(root, "status");
    assert.equal(status.status, 1);
    assert.equal(parsed(status).error.code, "corrupt-active-state");
  }
});

test("strict rejection receipt validation rejects missing, forged, and wrong-operation fields", async () => {
  for (const mutate of [
    (receipt) => { delete receipt.acceptanceArtifactSha256; },
    (receipt) => { receipt.reviewSnapshotSha256 = "f".repeat(64); },
    (receipt) => { receipt.operation = "verify"; },
  ]) {
    const { root } = await reviewReadyFixture();
    assert.equal(operation(root, "review-reject").status, 0);
    const state = active(root);
    const receiptPath = join(root, state.lastReceipt);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    mutate(receipt);
    const content = `${JSON.stringify(receipt, null, 2)}\n`;
    await writeFile(receiptPath, content);
    state.lastReceiptSha256 = fileSha256(content);
    await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state, null, 2)}\n`);
    const status = operation(root, "status");
    assert.equal(status.status, 1);
    assert.equal(parsed(status).error.code, "corrupt-runtime-receipt");
  }
});

test("fixed check runner bounds timeout and output without retaining raw output", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-runtime-runner-"));
  await mkdir(join(root, "scripts"));
  const task = { allowedPaths: [] };
  await writeFile(join(root, "scripts/check.mjs"), [
    "process.stderr.write('E'.repeat(128));",
    "process.stdout.write('RAW_SECRET'.repeat(10000));",
  ].join("\n"));
  const noisy = runFixedChecks(root, projectTemplate, task, ["project-check"], { maxOutputBytes: 128, timeoutMs: 1000 });
  assert.equal(noisy.passed, false);
  assert.equal(noisy.records[0].outputLimitExceeded, true);
  assert.ok(Object.hasOwn(noisy.records[0].stdout, "capturedSha256"));
  assert.equal(Object.hasOwn(noisy.records[0].stdout, "truncated"), false);
  assert.equal(noisy.records[0].stderr.capturedBytes, 128);
  assert.equal(noisy.records[0].stderr.capturedSha256, fileSha256("E".repeat(128)));
  assert.doesNotMatch(JSON.stringify(noisy), /RAW_SECRET/);
  assert.doesNotMatch(JSON.stringify(noisy), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  await writeFile(join(root, "scripts/check.mjs"), "setInterval(() => {}, 1000);\n");
  const slow = runFixedChecks(root, projectTemplate, task, ["project-check"], { maxOutputBytes: 128, timeoutMs: 50 });
  assert.equal(slow.records[0].timedOut, true);
  assert.equal(slow.passed, false);
  assert.equal(slow.budgetExhausted, false);
});

test("argv-v1 executes the committed non-Node recipe with a fixed process contract", async () => {
  const state = await fixture({
    baselineChecks: ["portable-check"],
    mutateProject(project) {
      project.checks = [{
        id: "portable-check",
        kind: "argv-v1",
        timeoutMs: 777,
        argv: ["uv", "run", "--locked", "make", "check"],
      }];
    },
  });
  const calls = [];
  const result = runFixedChecks(
    state.root,
    state.project,
    state.task,
    ["portable-check"],
    {
      timeoutMs: 1000,
      maxOutputBytes: 128,
      spawnSync(command, args, options) {
        calls.push({ command, args, options });
        return {
          status: 0,
          signal: null,
          stdout: Buffer.from("portable stdout"),
          stderr: Buffer.alloc(0),
        };
      },
    },
  );
  assert.equal(result.passed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "uv");
  assert.deepEqual(calls[0].args, ["run", "--locked", "make", "check"]);
  assert.equal(calls[0].options.cwd, state.root);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(Object.hasOwn(calls[0].options, "input"), false);
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(calls[0].options.timeout, 777);
  assert.equal(calls[0].options.maxBuffer, 128);
  assert.equal(
    result.records[0].argvLabel,
    `portable-check argv-v1 argc=5 sha256=${canonicalSha256(["uv", "run", "--locked", "make", "check"])}`,
  );
  assert.deepEqual(result.records[0].stdout, {
    capturedBytes: 15,
    capturedSha256: fileSha256("portable stdout"),
  });
});

test("argv-v1 maps the portable node token to the controller runtime", async () => {
  const state = await fixture({
    baselineChecks: ["node-recipe"],
    mutateProject(project) {
      project.checks = [{
        id: "node-recipe",
        kind: "argv-v1",
        timeoutMs: 1000,
        argv: ["node", "--version"],
      }];
    },
  });
  const calls = [];
  const result = runFixedChecks(state.root, state.project, state.task, ["node-recipe"], {
    spawnSync(command, args) {
      calls.push({ command, args });
      return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(result.passed, true);
  assert.deepEqual(calls, [{ command: process.execPath, args: ["--version"] }]);
});

test("argv-v1 may explicitly select an interpreter without exposing its script in receipts", async () => {
  const script = "printf '%s' '--token=secret-value /Users/alice/private'";
  const argv = ["sh", "-c", script];
  const state = await fixture({
    baselineChecks: ["interpreter-check"],
    mutateProject(project) {
      project.checks = [{
        id: "interpreter-check",
        kind: "argv-v1",
        timeoutMs: 1000,
        argv,
      }];
    },
  });
  const calls = [];
  const result = runFixedChecks(state.root, state.project, state.task, ["interpreter-check"], {
    spawnSync(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(result.passed, true);
  assert.equal(calls[0].command, "sh");
  assert.deepEqual(calls[0].args, ["-c", script]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(
    result.records[0].argvLabel,
    `interpreter-check argv-v1 argc=3 sha256=${canonicalSha256(argv)}`,
  );
  assert.doesNotMatch(JSON.stringify(result.records), /secret-value|Users\/alice/);
});

test("committed check recipes own timeout policy and task fields cannot inject execution", async () => {
  assert.deepEqual(
    Object.fromEntries(projectTemplate.checks.map((recipe) => [recipe.id, recipe.timeoutMs])),
    {
      "syntax-check": 15_000,
      "transform-cli-test": 60_000,
      "node-test": 180_000,
      "project-check": 300_000,
    },
  );

  for (const [field, value] of [
    ["timeoutMs", 1],
    ["argv", ["node", "malicious.js"]],
    ["command", "node"],
    ["shell", true],
    ["env", { INJECTED: "1" }],
    ["cwd", "src"],
    ["stdin", "payload"],
  ]) {
    const { root } = await fixture({ mutateTask(task) { task[field] = value; } });
    const result = operation(root, "claim");
    assert.equal(result.status, 1);
    assert.equal(parsed(result).error.code, "invalid-task-spec");
  }
});

test("fixed checks stop spawning when an absolute deadline is exhausted", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-runtime-deadline-"));
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "scripts/check.mjs"), "setTimeout(() => process.exit(0), 500);\n");
  const result = runFixedChecks(root, projectTemplate, { allowedPaths: [] }, ["project-check", "project-check"], {
    timeoutMs: 1000,
    deadlineMs: Date.now() + 80,
  });
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].timedOut, true);
});

test("verify skips post-check audit once fixed-check execution budget is exhausted", async () => {
  const { root } = await fixture({
    allowedPaths: ["src/work-area"],
    acceptanceChecks: ["project-check"],
    gitignore: ".autopilot/\nsrc/work-area/*.secret\n",
  });
  await writeFile(join(root, "scripts/check.mjs"), [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "mkdirSync('src/work-area', { recursive: true });",
    "writeFileSync('src/work-area/hidden.secret', 'ignored after check start');",
    "setTimeout(() => process.exit(0), 500);",
  ].join("\n"));
  commit(root, "budgeted check");
  assert.equal(operation(root, "claim").status, 0);
  await mkdir(join(root, "src/work-area"), { recursive: true });
  await writeFile(join(root, "src/work-area/visible.js"), "export const visible = true;\n");
  const state = active(root);
  state.deadlineAt = new Date(Date.now() + 100).toISOString();
  await writeFile(join(root, ".autopilot/active.json"), `${JSON.stringify(state)}\n`);
  const result = operation(root, "verify");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "budget-exhausted");
});

test("closed evidence export is deterministic, no-clobber, target-stable, and verifies without the target", async () => {
  const { root, runId } = await closedFixture();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-export-")));
  const firstPath = join(directory, "first.json");
  const secondPath = join(directory, "second.json");
  const before = targetSnapshot(root);
  const runtimeBefore = await runtimeTreeDigest(root);

  const first = exportOperation(root, runId, firstPath);
  assert.equal(first.status, 0, first.stdout);
  const firstResult = parsed(first);
  assert.equal(firstResult.state, "CLOSED_SNAPSHOT_EXPORTED");
  assert.equal(Object.values(firstResult.boundaries).every((value) => value === false), true);
  assert.deepEqual(targetSnapshot(root), before);
  assert.equal(await runtimeTreeDigest(root), runtimeBefore);

  const collision = exportOperation(root, runId, firstPath);
  assert.equal(collision.status, 1);
  assert.equal(parsed(collision).error.code, "evidence-output-exists");
  const second = exportOperation(root, runId, secondPath);
  assert.equal(second.status, 0, second.stdout);
  assert.deepEqual(await readFile(secondPath), await readFile(firstPath));

  const bundle = JSON.parse(await readFile(firstPath, "utf8"));
  assert.equal(bundle.schemaVersion, "system-design-workbench.autopilot-evidence-bundle.v1");
  assert.equal(bundle.terminalState, "CLOSED_SNAPSHOT");
  assert.equal(bundle.receipts[0].path.endsWith("-claim.json"), true);
  assert.equal(bundle.receipts.at(-1).path.endsWith("-close.json"), true);
  assert.equal(bundle.acceptanceArtifacts.length, 1);
  assert.equal(bundle.gitBlobs.length, 2);
  assert.equal(Object.values(bundle.boundaries).every((value) => value === false), true);

  await rm(root, { recursive: true, force: true });
  const verified = verifyExportOperation(firstPath, "SDW-AUTO-001", directory);
  assert.equal(verified.status, 0, verified.stdout);
  assert.equal(parsed(verified).bundleSha256, firstResult.bundleSha256);
  const withoutExternalTools = spawnSync(
    process.execPath,
    [cli, "verify-export", "SDW-AUTO-001", "--input", firstPath],
    { cwd: directory, encoding: "utf8", env: { ...process.env, PATH: "" } },
  );
  assert.equal(withoutExternalTools.status, 0, withoutExternalTools.stdout);
});

test("prepared bound-patch evidence closes patch, candidate, and change lineage", async () => {
  const {
    root,
    runId,
    canonicalPatchBytes,
    patchBytes,
    prepared,
  } = await preparedClosedFixture();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-prepared-")));
  const validPath = join(directory, "valid.json");
  assert.equal(exportOperation(root, runId, validPath).status, 0);
  assert.equal(verifyExportOperation(validPath).status, 0);

  const bundle = JSON.parse(await readFile(validPath, "utf8"));
  const archive = evidenceRecordJson(bundle.archive);
  const task = evidenceRecordJson(bundle.gitBlobs.find(
    (record) => record.role === "task" && record.commit === bundle.claimedHead,
  ));
  const apply = evidenceRecordJson(bundle.receipts.find(
    (record) => record.path.endsWith("-apply-patch.json"),
  ));
  const artifact = evidenceRecordJson(bundle.acceptanceArtifacts.find(
    (record) => record.path === archive.acceptanceArtifact,
  ));
  const trackedPatchBytes = Buffer.from(artifact.trackedPatch.base64, "base64");
  const candidateSnapshotSha256 = fileSha256(Buffer.concat([
    trackedPatchBytes,
    Buffer.from(JSON.stringify(artifact.changes)),
  ]));

  assert.equal(bundle.gitBlobs.length, 4);
  assert.equal(task.execution.kind, "prepared-bound-patch-v1");
  assert.equal(task.execution.patchSha256, fileSha256(patchBytes));
  assert.equal(task.execution.patchBytes, patchBytes.length);
  assert.deepEqual(trackedPatchBytes, canonicalPatchBytes);
  assert.notDeepEqual(trackedPatchBytes, patchBytes);
  assert.doesNotMatch(patchBytes.toString("utf8"), /^index /mu);
  assert.match(trackedPatchBytes.toString("utf8"), /^index /mu);
  assert.equal(candidateSnapshotSha256, prepared.hashes.candidateSnapshotSha256);
  assert.equal(candidateSnapshotSha256, task.execution.preparation.candidateSnapshotSha256);
  assert.equal(candidateSnapshotSha256, apply.candidateSnapshotSha256);
  assert.equal(candidateSnapshotSha256, archive.candidateSnapshotSha256);
  assert.deepEqual(apply.changes, artifact.changes);
  assert.deepEqual(archive.changes, artifact.changes);

  const candidateTamper = structuredClone(bundle);
  const forgedCandidate = "0".repeat(64);
  const applyIndex = candidateTamper.receipts.findIndex(
    (record) => record.path.endsWith("-apply-patch.json"),
  );
  rewriteReceiptChain(candidateTamper, applyIndex, (receipt) => {
    receipt.candidateSnapshotSha256 = forgedCandidate;
  });
  const candidateArchive = evidenceRecordJson(candidateTamper.archive);
  candidateArchive.candidateSnapshotSha256 = forgedCandidate;
  candidateTamper.archive = replaceEvidenceRecord(candidateTamper.archive, candidateArchive);
  const candidatePath = await writeBundle(directory, "candidate-tamper.json", candidateTamper);
  assert.equal(parsed(verifyExportOperation(candidatePath)).error.code, "evidence-bundle-invalid");

  const changeTamper = structuredClone(bundle);
  const changeApplyIndex = changeTamper.receipts.findIndex(
    (record) => record.path.endsWith("-apply-patch.json"),
  );
  relinkReceiptChain(changeTamper, changeApplyIndex, (receipt) => {
    receipt.changes = [{ path: "src/work.js", statuses: ["tracked:A"] }];
  });
  const changePath = await writeBundle(directory, "change-tamper.json", changeTamper);
  assert.equal(parsed(verifyExportOperation(changePath)).error.code, "evidence-bundle-invalid");
});

test("v2 prepared bound-patch closes and verifies as self-contained offline evidence", async () => {
  const { root, runId } = await preparedClosedFixture({ v2: true });
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-v2-evidence-prepared-")));
  const evidencePath = join(directory, "valid.json");
  const exported = exportOperation(root, runId, evidencePath);
  assert.equal(exported.status, 0, exported.stdout);
  const bundle = JSON.parse(await readFile(evidencePath, "utf8"));
  assert.equal(bundle.schemaVersion, "system-design-workbench.autopilot-evidence-bundle.v2");
  assert.equal(bundle.receipts.some((record) => record.path.endsWith("-apply-patch.json")), true);
  assert.equal(bundle.receipts.some((record) => record.path.endsWith("-review-record.json")), true);
  assert.equal(bundle.gitBlobs.length, 4);
  await rm(root, { recursive: true, force: true });
  const verified = spawnSync(
    process.execPath,
    [cli, "verify-export", "SDW-AUTO-001", "--input", evidencePath],
    { cwd: directory, encoding: "utf8", env: { ...process.env, PATH: "" } },
  );
  assert.equal(verified.status, 0, verified.stdout);
});

test("offline evidence verification rejects raw, closure, artifact, blob, and boundary tampering", async () => {
  const { root, runId } = await closedFixture();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-tamper-")));
  const validPath = join(directory, "valid.json");
  assert.equal(exportOperation(root, runId, validPath).status, 0);
  const valid = JSON.parse(await readFile(validPath, "utf8"));
  const variants = [];

  const archive = structuredClone(valid);
  const archiveRaw = JSON.parse(Buffer.from(archive.archive.base64, "base64"));
  archiveRaw.taskHash = "0".repeat(64);
  archive.archive = replaceEvidenceRecord(archive.archive, archiveRaw);
  variants.push(["archive", archive]);

  const receipt = structuredClone(valid);
  const receiptRaw = JSON.parse(Buffer.from(receipt.receipts[1].base64, "base64"));
  receiptRaw.projectHash = "0".repeat(64);
  receipt.receipts[1] = replaceEvidenceRecord(receipt.receipts[1], receiptRaw);
  variants.push(["receipt", receipt]);

  const link = structuredClone(valid);
  const terminalIndex = link.receipts.length - 1;
  const terminalRaw = JSON.parse(Buffer.from(link.receipts[terminalIndex].base64, "base64"));
  terminalRaw.previousReceipt = link.receipts[0].path;
  terminalRaw.previousReceiptSha256 = link.receipts[0].sha256;
  link.receipts[terminalIndex] = replaceEvidenceRecord(link.receipts[terminalIndex], terminalRaw);
  const linkArchive = JSON.parse(Buffer.from(link.archive.base64, "base64"));
  linkArchive.terminalReceiptSha256 = link.receipts[terminalIndex].sha256;
  link.archive = replaceEvidenceRecord(link.archive, linkArchive);
  variants.push(["link", link]);

  const artifact = structuredClone(valid);
  const artifactRaw = JSON.parse(Buffer.from(artifact.acceptanceArtifacts[0].base64, "base64"));
  artifactRaw.projectHash = "0".repeat(64);
  artifact.acceptanceArtifacts[0] = replaceEvidenceRecord(artifact.acceptanceArtifacts[0], artifactRaw);
  variants.push(["artifact", artifact]);

  const blob = structuredClone(valid);
  blob.gitBlobs[0].base64 = Buffer.from("{}\n").toString("base64");
  variants.push(["blob", blob]);

  const missingReceipt = structuredClone(valid);
  missingReceipt.receipts.splice(1, 1);
  variants.push(["missing-receipt", missingReceipt]);

  const extraArtifact = structuredClone(valid);
  extraArtifact.acceptanceArtifacts.push(structuredClone(extraArtifact.acceptanceArtifacts[0]));
  variants.push(["extra-artifact", extraArtifact]);

  const boundary = structuredClone(valid);
  boundary.boundaries.reviewerAccepted = true;
  variants.push(["boundary", boundary]);

  const invalidOidLength = structuredClone(valid);
  invalidOidLength.claimedHead = "a".repeat(41);
  variants.push(["invalid-oid-length", invalidOidLength]);

  const mixedObjectFormat = structuredClone(valid);
  const mixedHead = "a".repeat(64);
  mixedObjectFormat.claimedHead = mixedHead;
  const mixedArchive = evidenceRecordJson(mixedObjectFormat.archive);
  mixedArchive.claimedHead = mixedHead;
  mixedObjectFormat.archive = replaceEvidenceRecord(mixedObjectFormat.archive, mixedArchive);
  for (const record of mixedObjectFormat.gitBlobs) record.commit = mixedHead;
  variants.push(["mixed-object-format", mixedObjectFormat]);

  const protectedArtifactChange = structuredClone(valid);
  replaceFinalArtifactChanges(protectedArtifactChange, [{
    path: "autopilot/project.json",
    statuses: ["tracked:M"],
  }]);
  variants.push(["protected-artifact-change", protectedArtifactChange]);

  for (const [name, variant] of variants) {
    const path = await writeBundle(directory, `${name}.json`, variant);
    const result = verifyExportOperation(path);
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.equal(parsed(result).error.code, "evidence-bundle-invalid");
  }

  const duplicateKey = structuredClone(valid);
  const raw = Buffer.from(duplicateKey.archive.base64, "base64").toString("utf8");
  const duplicateBytes = Buffer.from(raw.replace("{", `{"schemaVersion":"duplicate",`));
  duplicateKey.archive = {
    ...duplicateKey.archive,
    bytes: duplicateBytes.length,
    sha256: fileSha256(duplicateBytes),
    base64: duplicateBytes.toString("base64"),
  };
  const duplicatePath = await writeBundle(directory, "duplicate-key.json", duplicateKey);
  assert.equal(parsed(verifyExportOperation(duplicatePath)).error.code, "evidence-bundle-invalid");

  const oversizedPath = join(directory, "oversized.json");
  await writeFile(oversizedPath, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  const oversized = verifyExportOperation(oversizedPath);
  assert.equal(oversized.status, 1);
  assert.equal(parsed(oversized).error.code, "evidence-bundle-invalid");

  const symlinkInput = join(directory, "symlink-input.json");
  await symlink(validPath, symlinkInput);
  const linked = verifyExportOperation(symlinkInput);
  assert.equal(linked.status, 1);
  assert.equal(parsed(linked).error.code, "evidence-bundle-invalid");
});

test("closed evidence includes every rejected artifact and export fails if history is missing or replaced", async () => {
  const { root } = await reviewReadyFixture();
  const runId = active(root).runId;
  const rejectedArtifact = active(root).acceptanceArtifact;
  const rejectedBytes = await readFile(join(root, rejectedArtifact));
  assert.equal(operation(root, "review-reject").status, 0);
  await writeFile(join(root, "src/work.js"), "export const repairedAfterReview = true;\n");
  const verified = operation(root, "verify");
  assert.equal(verified.status, 0, verified.stdout);
  const finalArtifact = active(root).acceptanceArtifact;
  assert.notEqual(finalArtifact, rejectedArtifact);
  assert.equal(operation(root, "close").status, 0);

  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-history-")));
  const validPath = join(directory, "valid.json");
  assert.equal(exportOperation(root, runId, validPath).status, 0);
  const bundle = JSON.parse(await readFile(validPath, "utf8"));
  assert.deepEqual(
    bundle.acceptanceArtifacts.map((record) => record.path),
    [rejectedArtifact, finalArtifact].sort(),
  );
  assert.equal(verifyExportOperation(validPath).status, 0);

  await rm(join(root, rejectedArtifact));
  const missing = exportOperation(root, runId, join(directory, "missing.json"));
  assert.equal(missing.status, 1);
  assert.equal(parsed(missing).error.code, "acceptance-artifact-invalid");

  const replaced = JSON.parse(rejectedBytes.toString("utf8"));
  replaced.projectHash = "0".repeat(64);
  await writeFile(join(root, rejectedArtifact), `${JSON.stringify(replaced, null, 2)}\n`);
  const replacement = exportOperation(root, runId, join(directory, "replaced.json"));
  assert.equal(replacement.status, 1);
  assert.equal(parsed(replacement).error.code, "acceptance-artifact-invalid");
});

test("offline replay evidence binds the latest rejection and exact transition generations", async () => {
  const { root } = await fixture({
    mutateProject(project) {
      project.hardLimits.maxVerificationAttempts = 4;
    },
    mutateTask(task) {
      task.budget.maxVerificationAttempts = 4;
    },
  });
  assert.equal(operation(root, "claim").status, 0);

  await writeFile(join(root, "src/work.js"), "export const reviewA = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const artifactA = active(root).acceptanceArtifact;
  assert.equal(operation(root, "review-reject").status, 0);

  await writeFile(join(root, "src/work.js"), "export const reviewB = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const artifactB = active(root).acceptanceArtifact;
  assert.equal(operation(root, "review-reject").status, 0);

  const replay = operation(root, "verify");
  assert.equal(replay.status, 1);
  assert.equal(parsed(replay).error.code, "rejected-snapshot-replayed");
  assert.equal(parsed(replay).state, "REPAIR_AUTHORIZED");

  await writeFile(join(root, "src/work.js"), "export const reviewC = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const runId = active(root).runId;
  assert.equal(operation(root, "close").status, 0);

  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-replay-")));
  const validPath = join(directory, "valid.json");
  assert.equal(exportOperation(root, runId, validPath).status, 0);
  assert.equal(verifyExportOperation(validPath).status, 0);
  const valid = JSON.parse(await readFile(validPath, "utf8"));
  const receiptJson = valid.receipts.map(evidenceRecordJson);
  assert.deepEqual(receiptJson.map((receipt) => receipt.generation), [2, 4, 5, 7, 8, 10, 12, 14]);
  assert.deepEqual(receiptJson.map((receipt) => receipt.verificationAttempt), [0, 1, 1, 2, 2, 3, 4, 4]);
  const replayIndex = receiptJson.findIndex(
    (receipt) => receipt.failureCode === "rejected-snapshot-replayed",
  );
  assert.notEqual(replayIndex, -1);
  assert.equal(receiptJson[replayIndex].acceptanceArtifact, artifactB);

  const forged = structuredClone(valid);
  const artifactARaw = evidenceRecordJson(forged.acceptanceArtifacts.find(
    (record) => record.path === artifactA,
  ));
  relinkReceiptChain(forged, replayIndex, (receipt) => {
    receipt.reviewSnapshotSha256 = canonicalSha256(artifactARaw);
    receipt.acceptanceArtifact = artifactA;
    receipt.acceptanceArtifactSha256 = canonicalSha256(artifactARaw);
    receipt.changes = artifactARaw.changes;
  });
  const forgedPath = await writeBundle(directory, "forged-prior-replay.json", forged);
  assert.equal(parsed(verifyExportOperation(forgedPath)).error.code, "evidence-bundle-invalid");

  const wrongGeneration = structuredClone(valid);
  const closeIndex = wrongGeneration.receipts.length - 1;
  const close = evidenceRecordJson(wrongGeneration.receipts[closeIndex]);
  close.generation += 1;
  const oldCloseRecord = wrongGeneration.receipts[closeIndex];
  const newCloseRecordPath = oldCloseRecord.path.replace(
    /[0-9]+-close\.json$/u,
    `${String(close.generation).padStart(6, "0")}-close.json`,
  );
  wrongGeneration.receipts[closeIndex] = replaceEvidenceRecord(
    { ...oldCloseRecord, path: newCloseRecordPath },
    close,
  );
  const wrongArchive = evidenceRecordJson(wrongGeneration.archive);
  wrongArchive.generation = close.generation;
  wrongArchive.terminalReceipt = newCloseRecordPath;
  wrongArchive.terminalReceiptSha256 = wrongGeneration.receipts[closeIndex].sha256;
  wrongGeneration.archive = replaceEvidenceRecord(
    {
      ...wrongGeneration.archive,
      path: wrongGeneration.archive.path.replace(
        /g[0-9]+-close\.json$/u,
        `g${String(close.generation).padStart(6, "0")}-close.json`,
      ),
    },
    wrongArchive,
  );
  assert.notEqual(oldCloseRecord.path, newCloseRecordPath);
  const wrongGenerationPath = await writeBundle(
    directory,
    "wrong-generation.json",
    wrongGeneration,
  );
  assert.equal(
    parsed(verifyExportOperation(wrongGenerationPath)).error.code,
    "evidence-bundle-invalid",
  );
});

test("export-closed rejects non-closed state, wrong identity, and unsafe destinations", async () => {
  const review = await reviewReadyFixture();
  const reviewRun = active(review.root).runId;
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-state-")));
  let result = exportOperation(review.root, reviewRun, join(directory, "review.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "closed-archive-not-found");

  const parked = await fixture();
  assert.equal(operation(parked.root, "claim").status, 0);
  const parkedRun = active(parked.root).runId;
  assert.equal(operation(parked.root, "park", ["--reason", "budget-exhausted"]).status, 0);
  result = exportOperation(parked.root, parkedRun, join(directory, "parked.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "closed-archive-not-found");

  const closed = await closedFixture();
  result = exportOperation(closed.root, closed.runId, join(directory, "wrong-task.json"), "SDW-AUTO-999");
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "closed-archive-mismatch");
  result = exportOperation(closed.root, "00000000-0000-4000-8000-000000000000", join(directory, "wrong-run.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "closed-archive-not-found");
  result = exportOperation(closed.root, closed.runId, join(closed.root, "bundle.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "unsafe-export-output");

  const realParent = await realpath(await mkdtemp(join(tmpdir(), "sdw-evidence-real-parent-")));
  const linkedParent = join(directory, "linked-parent");
  await symlink(realParent, linkedParent);
  result = exportOperation(closed.root, closed.runId, join(linkedParent, "bundle.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "unsafe-export-output");

  await mkdir(join(realParent, "nested"));
  result = exportOperation(closed.root, closed.runId, join(linkedParent, "nested", "bundle.json"));
  assert.equal(result.status, 1);
  assert.equal(parsed(result).error.code, "unsafe-export-output");
});

test("v2 external review record gates close with frozen controller source", async () => {
  const { root } = await fixture({ v2: true });
  assert.equal(existsSync(join(root, "autopilot/controller-source.json")), false);
  assert.equal(existsSync(join(root, "src/autopilot-runtime.js")), false);
  const claimed = operation(root, "claim");
  assert.equal(claimed.status, 0, claimed.stdout);
  assert.equal(active(root).schemaVersion, "system-design-workbench.autopilot-active.v2");
  await writeFile(join(root, "src/work.js"), "export const v2Reviewed = true;\n");
  assert.equal(operation(root, "verify").status, 0);

  const reviewReadyPark = operation(root, "park", ["--reason", "budget-exhausted"]);
  assert.equal(reviewReadyPark.status, 1);
  assert.equal(parsed(reviewReadyPark).error.code, "park-state-invalid");

  const directClose = operation(root, "close");
  assert.equal(directClose.status, 1);
  assert.equal(parsed(directClose).error.code, "structured-review-required");

  const review = active(root);
  const inputDirectory = await realpath(await mkdtemp(join(tmpdir(), "sdw-review-input-")));
  const inputPath = join(inputDirectory, "review.json");
  await writeFile(inputPath, `${JSON.stringify({
    schemaVersion: "system-design-workbench.autopilot-review-input.v1",
    runId: review.runId,
    taskId: review.taskId,
    reviewSnapshotSha256: review.reviewSnapshotSha256,
    disposition: "proceed-to-close",
    reasonCodes: [],
  }, null, 2)}\n`);
  const recorded = operation(root, "review-record", ["--input", inputPath]);
  assert.equal(recorded.status, 0, recorded.stdout);
  assert.equal(parsed(recorded).state, "REVIEW_RECORDED");
  const recordedActive = active(root);
  assert.equal(recordedActive.pendingOperation, null);
  assert.match(recordedActive.reviewDecisionArtifact, /^\.autopilot\/review-decisions\//u);
  assert.match(recordedActive.controllerSourceArtifact, /^\.autopilot\/controller-sources\//u);
  assert.match(recordedActive.reviewIntentArtifact, /^\.autopilot\/intents\//u);
  const reviewIntent = JSON.parse(await readFile(join(root, recordedActive.reviewIntentArtifact), "utf8"));
  const recordedPark = operation(root, "park", ["--reason", "budget-exhausted"]);
  assert.equal(recordedPark.status, 1);
  assert.equal(parsed(recordedPark).error.code, "park-state-invalid");

  const closed = operation(root, "close");
  assert.equal(closed.status, 0, closed.stdout);
  const closedResult = parsed(closed);
  assert.equal(closedResult.state, "CLOSED_SNAPSHOT");
  assert.equal(closedResult.reviewDecisionRecorded, true);
  assert.equal(closedResult.reviewerAccepted, false);
  const archive = JSON.parse(await readFile(join(root, closedResult.archive), "utf8"));
  assert.equal(archive.schemaVersion, "system-design-workbench.autopilot-archive.v2");
  assert.equal(archive.reviewDisposition, "proceed-to-close");
  assert.equal(archive.acceptanceReceipt, reviewIntent.previousReceipt);
  assert.equal(archive.acceptanceReceiptSha256, reviewIntent.previousReceiptSha256);
  assert.equal(archive.reviewReceipt, recordedActive.lastReceipt);
  assert.equal(archive.reviewReceiptSha256, recordedActive.lastReceiptSha256);
  assert.notEqual(archive.acceptanceReceipt, archive.reviewReceipt);
  assert.match(archive.closeIntentArtifact, /^\.autopilot\/intents\//u);

  const evidenceDirectory = await realpath(await mkdtemp(join(tmpdir(), "sdw-v2-evidence-")));
  const evidencePath = join(evidenceDirectory, "v2.json");
  const exported = exportOperation(root, review.runId, evidencePath);
  assert.equal(exported.status, 0, exported.stdout);
  const exportedResult = parsed(exported);
  assert.deepEqual(exportedResult.boundaries, {
    activeStatePreimageIncluded: false,
    gitCommitGraphIncluded: false,
    claimedTreeMembershipProven: false,
    checksActuallyExecutedProven: false,
    reviewDecisionRecorded: true,
    reviewGateControllerSourceManifestBound: true,
    lineageControllerSourceManifestBound: false,
    controllerExecutionProven: false,
    controllerGitMembershipProven: false,
    reviewerAccepted: false,
    humanPresenceProven: false,
    reviewerIdentityRecorded: false,
    reviewAuthorizationProven: false,
    externalOutcomeAchieved: false,
    signed: false,
    attested: false,
    merged: false,
    pushed: false,
    released: false,
  });
  const bundle = JSON.parse(await readFile(evidencePath, "utf8"));
  assert.equal(bundle.schemaVersion, "system-design-workbench.autopilot-evidence-bundle.v2");
  assert.equal(bundle.receipts.every((record) => (
    evidenceRecordJson(record).schemaVersion === "system-design-workbench.autopilot-runtime-receipt.v2"
  )), true);
  assert.equal(bundle.reviewDecisions.length, 1);
  assert.equal(bundle.controllerSources.length, 1);
  assert.equal(bundle.reviewIntents.length, 1);
  assert.equal(bundle.closeIntents.length, 1);
  assert.equal(verifyExportOperation(evidencePath, "SDW-AUTO-001", evidenceDirectory).status, 0);

  const mixed = structuredClone(bundle);
  relinkReceiptChain(mixed, 0, (receipt) => {
    receipt.schemaVersion = "system-design-workbench.autopilot-runtime-receipt.v1";
    for (const field of [
      "reviewDecisionRecorded",
      "reviewDisposition",
      "reviewDecisionArtifact",
      "reviewDecisionArtifactSha256",
      "controllerSourceArtifact",
      "controllerSourceArtifactSha256",
      "reviewIntentArtifact",
      "reviewIntentArtifactSha256",
      "closeIntentArtifact",
      "closeIntentArtifactSha256",
    ]) delete receipt[field];
  });
  const mixedPath = join(evidenceDirectory, "mixed.json");
  await writeFile(mixedPath, `${JSON.stringify(mixed, null, 2)}\n`);
  const mixedVerification = verifyExportOperation(mixedPath, "SDW-AUTO-001", evidenceDirectory);
  assert.equal(mixedVerification.status, 1);
  assert.equal(parsed(mixedVerification).error.code, "evidence-bundle-invalid");

  const truncatedSource = structuredClone(bundle);
  const frozenSource = evidenceRecordJson(truncatedSource.controllerSources[0]);
  frozenSource.sources.pop();
  truncatedSource.controllerSources[0] = replaceEvidenceRecord(
    truncatedSource.controllerSources[0],
    frozenSource,
  );
  const truncatedSourcePath = join(evidenceDirectory, "truncated-source.json");
  await writeFile(truncatedSourcePath, `${JSON.stringify(truncatedSource, null, 2)}\n`);
  const truncatedVerification = verifyExportOperation(
    truncatedSourcePath,
    "SDW-AUTO-001",
    evidenceDirectory,
  );
  assert.equal(truncatedVerification.status, 1);
  assert.equal(parsed(truncatedVerification).error.code, "evidence-bundle-invalid");

  await rm(root, { recursive: true, force: true });
  const withoutTargetOrExternalTools = spawnSync(
    process.execPath,
    [cli, "verify-export", "SDW-AUTO-001", "--input", evidencePath],
    { cwd: evidenceDirectory, encoding: "utf8", env: { ...process.env, PATH: "" } },
  );
  assert.equal(withoutTargetOrExternalTools.status, 0, withoutTargetOrExternalTools.stdout);
});

test("v2 review freezes the loaded controller source instead of conflicting target copies", async () => {
  const { root } = await fixture({ v2: true, controllerSourceDecoys: true });
  assert.equal(operation(root, "claim").status, 0);
  await writeFile(join(root, "src/work.js"), "export const crossRootReviewed = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const review = active(root);
  const inputDirectory = await realpath(await mkdtemp(join(tmpdir(), "sdw-cross-root-review-")));
  const inputPath = join(inputDirectory, "review.json");
  await writeFile(inputPath, `${JSON.stringify({
    schemaVersion: "system-design-workbench.autopilot-review-input.v1",
    runId: review.runId,
    taskId: review.taskId,
    reviewSnapshotSha256: review.reviewSnapshotSha256,
    disposition: "proceed-to-close",
    reasonCodes: [],
  }, null, 2)}\n`);
  assert.equal(operation(root, "review-record", ["--input", inputPath]).status, 0);

  const recorded = active(root);
  const sourceArtifact = JSON.parse(await readFile(join(root, recorded.controllerSourceArtifact), "utf8"));
  assert.deepEqual(
    Buffer.from(sourceArtifact.manifest.base64, "base64"),
    await readFile(join(sourceRoot, "autopilot/controller-source.json")),
  );
  const frozenRuntime = sourceArtifact.sources.find(
    (source) => source.path === "src/autopilot-runtime.js",
  );
  assert.ok(frozenRuntime);
  assert.deepEqual(
    Buffer.from(frozenRuntime.base64, "base64"),
    await readFile(join(sourceRoot, "src/autopilot-runtime.js")),
  );
  assert.notDeepEqual(
    Buffer.from(frozenRuntime.base64, "base64"),
    await readFile(join(root, "src/autopilot-runtime.js")),
  );
  const closed = operation(root, "close");
  assert.equal(closed.status, 0, closed.stdout);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-cross-root-evidence-")));
  const evidencePath = join(directory, "v2.json");
  assert.equal(exportOperation(root, review.runId, evidencePath).status, 0);
  assert.equal(verifyExportOperation(evidencePath, "SDW-AUTO-001", directory).status, 0);
});

test("v2 rejected decision stays historical while repaired review can close", async () => {
  const { root } = await fixture({ v2: true });
  const claimed = operation(root, "claim");
  assert.equal(claimed.status, 0, claimed.stdout);
  await writeFile(join(root, "src/work.js"), "export const firstCandidate = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const firstReview = active(root);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-review-repair-")));
  const rejectPath = join(directory, "reject.json");
  await writeFile(rejectPath, `${JSON.stringify({
    schemaVersion: "system-design-workbench.autopilot-review-input.v1",
    runId: firstReview.runId,
    taskId: firstReview.taskId,
    reviewSnapshotSha256: firstReview.reviewSnapshotSha256,
    disposition: "reject-candidate",
    reasonCodes: ["needs-revision"],
  }, null, 2)}\n`);
  const rejected = operation(root, "review-record", ["--input", rejectPath]);
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.equal(parsed(rejected).state, "REPAIR_AUTHORIZED");
  const repairedState = active(root);
  assert.equal(repairedState.reviewDecisionArtifact, null);
  assert.equal(repairedState.rejectedReviewSnapshotSha256, firstReview.reviewSnapshotSha256);

  await writeFile(join(root, "src/work.js"), "export const repairedCandidate = true;\n");
  assert.equal(operation(root, "verify").status, 0);
  const secondReview = active(root);
  assert.notEqual(secondReview.reviewSnapshotSha256, firstReview.reviewSnapshotSha256);
  const proceedPath = join(directory, "proceed.json");
  await writeFile(proceedPath, `${JSON.stringify({
    schemaVersion: "system-design-workbench.autopilot-review-input.v1",
    runId: secondReview.runId,
    taskId: secondReview.taskId,
    reviewSnapshotSha256: secondReview.reviewSnapshotSha256,
    disposition: "proceed-to-close",
    reasonCodes: [],
  }, null, 2)}\n`);
  const proceeded = operation(root, "review-record", ["--input", proceedPath]);
  assert.equal(proceeded.status, 0, proceeded.stdout);
  const closed = operation(root, "close");
  assert.equal(closed.status, 0, closed.stdout);
});

test("v2 review-record recovers exact latch, artifact, and receipt crash windows", async () => {
  for (const phase of ["latch", "artifact", "receipt"]) {
    const { root } = await fixture({ v2: true });
    const claimed = operation(root, "claim");
    assert.equal(claimed.status, 0, claimed.stdout);
    await writeFile(join(root, "src/work.js"), `export const ${phase}Candidate = true;\n`);
    assert.equal(operation(root, "verify").status, 0);
    const review = active(root);
    const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-review-crash-")));
    const inputPath = join(directory, "review.json");
    await writeFile(inputPath, `${JSON.stringify({
      schemaVersion: "system-design-workbench.autopilot-review-input.v1",
      runId: review.runId,
      taskId: review.taskId,
      reviewSnapshotSha256: review.reviewSnapshotSha256,
      disposition: "proceed-to-close",
      reasonCodes: [],
    }, null, 2)}\n`);
    const hooks = phase === "latch"
      ? { afterReviewRecordingPersisted() { throw new Error("review latch crash"); } }
      : phase === "artifact"
        ? { afterControllerSourceArtifactInstalled() { throw new Error("review artifact crash"); } }
        : { afterReviewReceiptInstalled() { throw new Error("review receipt crash"); } };
    await assert.rejects(
      reviewRecordTask(root, "SDW-AUTO-001", inputPath, hooks),
      /review .* crash/u,
    );
    assert.equal(active(root).state, "REVIEW_RECORDING");
    const parked = operation(root, "park", ["--reason", "budget-exhausted"]);
    assert.equal(parked.status, 1);
    assert.equal(parsed(parked).error.code, "park-state-invalid");
    const recovered = await reviewRecordTask(root, "SDW-AUTO-001", inputPath);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.state, "REVIEW_RECORDED");
  }
});

test("v2 close recovers pending, intent, receipt, and archive crash windows", async () => {
  for (const phase of ["pending", "intent", "receipt", "archive"]) {
    const { root } = await fixture({ v2: true });
    const claimed = operation(root, "claim");
    assert.equal(claimed.status, 0, claimed.stdout);
    await writeFile(join(root, "src/work.js"), `export const close${phase} = true;\n`);
    assert.equal(operation(root, "verify").status, 0);
    const review = active(root);
    const directory = await realpath(await mkdtemp(join(tmpdir(), "sdw-close-crash-")));
    const inputPath = join(directory, "review.json");
    await writeFile(inputPath, `${JSON.stringify({
      schemaVersion: "system-design-workbench.autopilot-review-input.v1",
      runId: review.runId,
      taskId: review.taskId,
      reviewSnapshotSha256: review.reviewSnapshotSha256,
      disposition: "proceed-to-close",
      reasonCodes: [],
    }, null, 2)}\n`);
    assert.equal((await reviewRecordTask(root, "SDW-AUTO-001", inputPath)).ok, true);
    const hooks = phase === "pending"
      ? { afterClosePending() { throw new Error("close pending crash"); } }
      : phase === "intent"
        ? { afterCloseIntentInstalled() { throw new Error("close intent crash"); } }
        : phase === "receipt"
          ? { afterTerminalReceiptInstalled() { throw new Error("close receipt crash"); } }
          : { afterArchiveInstalled() { throw new Error("close archive crash"); } };
    await assert.rejects(closeTask(root, "SDW-AUTO-001", hooks), /close .* crash/u);
    assert.equal(active(root).state, "CLOSE_PENDING");
    const parked = operation(root, "park", ["--reason", "budget-exhausted"]);
    assert.equal(parked.status, 1);
    assert.equal(parsed(parked).error.code, "park-state-invalid");
    const recovered = await closeTask(root, "SDW-AUTO-001");
    assert.equal(recovered.ok, true);
    assert.equal(recovered.state, "CLOSED_SNAPSHOT");
  }
});
