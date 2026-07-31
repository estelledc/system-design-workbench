import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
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
  FIXED_CHECK_TIMEOUT_MS,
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
  const task = structuredClone(taskTemplate);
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

test("runtime JSON reads reject oversized files and symlink substitution", async () => {
  const oversizedFixture = await fixture();
  assert.equal(operation(oversizedFixture.root, "claim").status, 0);
  await writeFile(
    join(oversizedFixture.root, ".autopilot/active.json"),
    Buffer.alloc((256 * 1024) + 1, 0x20),
  );
  let result = operation(oversizedFixture.root, "status");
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

test("fixed check runner bounds timeout and output without retaining raw output", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-runtime-runner-"));
  await mkdir(join(root, "scripts"));
  const task = { allowedPaths: [] };
  await writeFile(join(root, "scripts/check.mjs"), [
    "process.stderr.write('E'.repeat(128));",
    "process.stdout.write('RAW_SECRET'.repeat(10000));",
  ].join("\n"));
  const noisy = runFixedChecks(root, task, ["project-check"], { maxOutputBytes: 128, timeoutMs: 1000 });
  assert.equal(noisy.passed, false);
  assert.equal(noisy.records[0].outputLimitExceeded, true);
  assert.ok(Object.hasOwn(noisy.records[0].stdout, "capturedSha256"));
  assert.equal(Object.hasOwn(noisy.records[0].stdout, "truncated"), false);
  assert.equal(noisy.records[0].stderr.capturedBytes, 128);
  assert.equal(noisy.records[0].stderr.capturedSha256, fileSha256("E".repeat(128)));
  assert.doesNotMatch(JSON.stringify(noisy), /RAW_SECRET/);
  assert.doesNotMatch(JSON.stringify(noisy), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  await writeFile(join(root, "scripts/check.mjs"), "setInterval(() => {}, 1000);\n");
  const slow = runFixedChecks(root, task, ["project-check"], { maxOutputBytes: 128, timeoutMs: 50 });
  assert.equal(slow.records[0].timedOut, true);
  assert.equal(slow.passed, false);
  assert.equal(slow.budgetExhausted, false);
});

test("fixed check timeout policy is source-owned and test overrides remain a global cap", async () => {
  assert.equal(Object.isFrozen(FIXED_CHECK_TIMEOUT_MS), true);
  assert.deepEqual(FIXED_CHECK_TIMEOUT_MS, {
    "syntax-check": 15_000,
    "transform-cli-test": 60_000,
    "node-test": 180_000,
    "project-check": 300_000,
  });
  assert.throws(() => {
    FIXED_CHECK_TIMEOUT_MS["project-check"] = 1;
  }, TypeError);

  for (const [field, value] of [
    ["timeoutMs", 1],
    ["argv", ["node", "malicious.js"]],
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
  const result = runFixedChecks(root, { allowedPaths: [] }, ["project-check", "project-check"], {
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
