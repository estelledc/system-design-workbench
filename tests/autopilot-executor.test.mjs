import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  advanceBoundPatch,
  applyBoundPatch,
  AUTOPILOT_EXECUTOR_ID,
  prepareBoundPatch,
} from "../src/autopilot-executor.js";
import {
  claimTask,
  executeBoundPatchTask,
  prepareBoundPatchTask,
  prepareCodexPatchTask,
  verifyTask,
} from "../src/autopilot-runtime.js";
import { bindInputsToHead, loadAutopilotTask } from "../src/autopilot.js";
import {
  codexProducerPrompt,
  codexProducerSourceBindingSha256,
} from "../src/autopilot-spec.js";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const projectTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/project.json"), "utf8"));
const taskTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
const autopilotCli = join(sourceRoot, "scripts/autopilot.mjs");
const workerCli = join(sourceRoot, "scripts/autopilot-worker.mjs");

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function command(root, args) {
  return spawnSync(process.execPath, [autopilotCli, ...args], { cwd: root, encoding: "utf8" });
}

async function fixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "sdw-executor-"));
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  await mkdir(join(root, "src"));
  const project = structuredClone(projectTemplate);
  if (options.v2 !== true) {
    project.schemaVersion = "system-design-workbench.autopilot-project.v1";
    delete project.reviewPolicy;
    delete project.controllerSourceManifest;
  }
  const task = structuredClone(taskTemplate);
  task.allowedPaths = ["src/work.js"];
  task.forbiddenPaths = ["forbidden"];
  task.baselineChecks = ["syntax-check"];
  task.acceptanceChecks = ["syntax-check"];
  task.budget.maxChangedFiles = 1;
  task.budget.maxVerificationAttempts = 1;
  await writeFile(join(root, ".gitignore"), ".autopilot/\n");
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  await writeFile(join(root, "autopilot/project.json"), `${JSON.stringify(project, null, 2)}\n`);
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task, null, 2)}\n`);
  git(root, ["init", "-q"]);
  git(root, ["config", "maintenance.auto", "false"]);
  git(root, ["config", "gc.auto", "0"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=Executor Test", "-c", "user.email=executor@example.invalid", "commit", "-qm", "base"]);
  await writeFile(join(root, "src/work.js"), "export const value = 2;\n");
  const patch = Buffer.from(git(root, ["diff", "--binary", "--full-index", "HEAD", "--", "src/work.js"]));
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  task.execution.patchBytes = patch.length;
  task.execution.patchSha256 = createHash("sha256").update(patch).digest("hex");
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task, null, 2)}\n`);
  git(root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(root, ["-c", "user.name=Executor Test", "-c", "user.email=executor@example.invalid", "commit", "-qm", "bind patch"]);
  const patchPath = join(root, "..", `${root.split("/").at(-1)}.patch`);
  await writeFile(patchPath, patch);
  return { root, patchPath, task, patch };
}

async function replaceBoundPatch(state, patch, mutateTask = () => {}) {
  mutateTask(state.task);
  state.task.execution.patchBytes = patch.length;
  state.task.execution.patchSha256 = createHash("sha256").update(patch).digest("hex");
  await writeFile(
    join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(state.task, null, 2)}\n`,
  );
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "replace bound patch",
  ]);
  await writeFile(state.patchPath, patch);
}

async function switchToBoundPatchIntent(state) {
  state.task.status = "DRAFT";
  state.task.execution = {
    kind: "bound-patch-intent-v1",
    patchSha256: null,
    patchBytes: null,
  };
  state.task.authority.applyPatch = false;
  state.task.budget.maxVerificationAttempts = 1;
  await writeFile(
    join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(state.task, null, 2)}\n`,
  );
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "declare bound patch intent",
  ]);
  return git(state.root, ["rev-parse", "HEAD"]).trim();
}

async function switchToCodexPatchIntent(state) {
  state.task.status = "DRAFT";
  state.task.execution = {
    kind: "codex-patch-intent-v1",
    patchSha256: null,
    patchBytes: null,
  };
  state.task.authority.invokeAgent = true;
  state.task.authority.applyPatch = false;
  state.task.authority.network = true;
  state.task.budget.maxVerificationAttempts = 1;
  await writeFile(
    join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(state.task, null, 2)}\n`,
  );
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "declare Codex patch intent",
  ]);
  return git(state.root, ["rev-parse", "HEAD"]).trim();
}

async function objectStoreSnapshot(root, relative = "") {
  const directory = join(root, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  const snapshot = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) snapshot.push(...await objectStoreSnapshot(root, child));
    else if (entry.isFile()) {
      const bytes = await readFile(join(root, child));
      snapshot.push({
        path: child,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }
  return snapshot;
}

async function addSecondAllowedSyntaxFile(state) {
  await writeFile(join(state.root, "src/other.js"), "export const other = true;\n");
  state.task.allowedPaths = ["src/work.js", "src/other.js"];
  state.task.budget.maxChangedFiles = 2;
  await writeFile(
    join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(state.task, null, 2)}\n`,
  );
  git(state.root, ["add", "src/other.js", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "add second syntax target",
  ]);
}

test("prepare compiles an explicit intent without repository or runtime writes", async () => {
  const state = await fixture();
  const sourceHead = await switchToBoundPatchIntent(state);
  const taskPath = join(state.root, "autopilot/tasks/SDW-AUTO-001.json");
  const sourceTask = JSON.parse(await readFile(taskPath, "utf8"));
  const statusBefore = git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]);

  const result = spawnSync(process.execPath, [
    workerCli,
    "prepare",
    "SDW-AUTO-001",
    "--root",
    state.root,
    "--patch",
    state.patchPath,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, new RegExp(state.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(result.stdout, new RegExp(state.patchPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const prepared = JSON.parse(result.stdout);
  assert.equal(prepared.operation, "prepare");
  assert.equal(prepared.state, "PREPARED_NOT_AUTHORIZED");
  assert.equal(prepared.execution, "not-attempted");
  assert.equal(prepared.gitHead, sourceHead);
  assert.equal(prepared.claims.executionAuthorizedByPreparation, false);
  assert.equal(prepared.claims.repositoryWrites, false);
  assert.equal(prepared.claims.runtimeWrites, false);
  assert.equal(prepared.claims.taskInstalled, false);
  assert.equal(prepared.claims.taskExecuted, false);
  assert.equal(prepared.readyTask.status, "READY");
  assert.equal(prepared.readyTask.execution.kind, "prepared-bound-patch-v1");
  assert.equal(prepared.readyTask.execution.preparation.sourceHead, sourceHead);
  assert.equal(prepared.readyTask.execution.preparation.producer, null);
  assert.equal(
    prepared.readyTask.execution.preparation.candidateSnapshotSha256,
    prepared.hashes.candidateSnapshotSha256,
  );
  assert.deepEqual(prepared.changes, [{ path: "src/work.js", statuses: ["tracked:M"] }]);
  for (const field of [
    "schemaVersion",
    "id",
    "objective",
    "problemEvidence",
    "allowedPaths",
    "forbiddenPaths",
    "baselineChecks",
    "acceptanceChecks",
    "budget",
    "externalOutcome",
    "stopConditions",
    "requiresChanges",
  ]) {
    assert.deepEqual(prepared.readyTask[field], sourceTask[field], field);
  }
  for (const field of ["write", "invokeAgent", "commit", "push", "release", "network"]) {
    assert.equal(prepared.readyTask.authority[field], sourceTask.authority[field], field);
  }
  assert.equal(git(state.root, ["rev-parse", "HEAD"]).trim(), sourceHead);
  assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), statusBefore);
  assert.deepEqual(JSON.parse(await readFile(taskPath, "utf8")), sourceTask);
  assert.equal(await readFile(join(state.root, "src/work.js"), "utf8"), "export const value = 1;\n");
  await assert.rejects(access(join(state.root, ".autopilot")), (error) => error.code === "ENOENT");

  await writeFile(taskPath, `${JSON.stringify(prepared.readyTask, null, 2)}\n`);
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "install prepared task",
  ]);
  const advanced = await advanceBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  assert.equal(advanced.state, "REVIEW_READY");
  assert.equal(advanced.stopReason, "review-required");
  assert.equal(await readFile(join(state.root, "src/work.js"), "utf8"), "export const value = 2;\n");
});

test("Codex preparation requires and persists a candidate-bound producer receipt", async () => {
  const state = await fixture();
  await switchToBoundPatchIntent(state);
  const preview = await prepareBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  const sourceHead = await switchToCodexPatchIntent(state);
  const loaded = await loadAutopilotTask(state.root, "SDW-AUTO-001");
  const bindings = bindInputsToHead(loaded, sourceHead);
  const sourceBindingSha256 = codexProducerSourceBindingSha256(
    sourceHead,
    { ...bindings[0], canonicalSha256: loaded.projectHash },
    { ...bindings[1], canonicalSha256: loaded.taskHash },
  );
  const emptySha256 = createHash("sha256").update("").digest("hex");
  const receipt = {
    schemaVersion: "system-design-workbench.codex-producer-receipt.v1",
    id: "codex-exec-v1",
    cliVersion: projectTemplate.producer.cliVersion,
    executableSha256: projectTemplate.producer.executableSha256,
    argvLabel: "codex exec fixed-contract-v1",
    sourceBindingSha256,
    promptSha256: createHash("sha256").update(codexProducerPrompt(
      loaded.project,
      loaded.task,
      sourceBindingSha256,
    )).digest("hex"),
    exitCode: 0,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    durationMs: 1,
    stdout: { bytes: 0, sha256: emptySha256 },
    stderr: { bytes: 0, sha256: emptySha256 },
    events: { lineCount: 1, turnCompletedCount: 1, errorCount: 0 },
    patchSha256: preview.hashes.patchSha256,
    patchBytes: preview.patchBytes,
    candidateSnapshotSha256: preview.hashes.candidateSnapshotSha256,
  };

  await assert.rejects(
    prepareBoundPatch(state.root, "SDW-AUTO-001", state.patchPath),
    (error) => error.code === "bound-patch-intent-required",
  );
  const prepared = await prepareCodexPatchTask(
    state.root,
    "SDW-AUTO-001",
    state.patchPath,
    receipt,
  );
  assert.equal(prepared.gitHead, sourceHead);
  assert.equal(prepared.claims.producerReceiptValidated, true);
  assert.deepEqual(prepared.readyTask.execution.preparation.producer, receipt);
  assert.equal(prepared.readyTask.authority.invokeAgent, false);
  assert.equal(prepared.readyTask.authority.applyPatch, true);
  assert.equal(prepared.readyTask.authority.network, false);

  for (const field of [
    "executableSha256",
    "sourceBindingSha256",
    "promptSha256",
    "patchSha256",
    "candidateSnapshotSha256",
  ]) {
    await assert.rejects(
      prepareCodexPatchTask(
        state.root,
        "SDW-AUTO-001",
        state.patchPath,
        { ...receipt, [field]: "f".repeat(64) },
      ),
      (error) => error.code === "producer-receipt-invalid",
      field,
    );
  }

  const tamperParent = await mkdtemp(join(tmpdir(), "sdw-codex-lineage-"));
  const tamperRoot = join(tamperParent, "repo");
  try {
    git(tamperParent, ["clone", "--no-local", "-q", state.root, tamperRoot]);
    git(tamperRoot, ["config", "maintenance.auto", "false"]);
    git(tamperRoot, ["config", "gc.auto", "0"]);
    const tamperedReadyTask = structuredClone(prepared.readyTask);
    tamperedReadyTask.execution.preparation.producer.promptSha256 = "f".repeat(64);
    await writeFile(
      join(tamperRoot, "autopilot/tasks/SDW-AUTO-001.json"),
      `${JSON.stringify(tamperedReadyTask, null, 2)}\n`,
    );
    git(tamperRoot, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
    git(tamperRoot, [
      "-c", "user.name=Executor Test",
      "-c", "user.email=executor@example.invalid",
      "commit", "-qm", "install prompt-tampered prepared task",
    ]);
    await assert.rejects(
      advanceBoundPatch(tamperRoot, "SDW-AUTO-001", state.patchPath),
      (error) => error.code === "prepared-task-lineage-invalid",
    );
    await assert.rejects(access(join(tamperRoot, ".autopilot")), (error) => error.code === "ENOENT");
  } finally {
    await rm(tamperParent, { recursive: true, force: true });
  }

  const taskPath = join(state.root, "autopilot/tasks/SDW-AUTO-001.json");
  await writeFile(taskPath, `${JSON.stringify(prepared.readyTask, null, 2)}\n`);
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "install Codex prepared task",
  ]);
  const advanced = await advanceBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  assert.equal(advanced.state, "REVIEW_READY");
});

test("prepare rejects non-intent tasks and source drift without creating runtime state", async () => {
  const wrongKind = await fixture();
  await assert.rejects(
    prepareBoundPatch(wrongKind.root, "SDW-AUTO-001", wrongKind.patchPath),
    (error) => error.code === "bound-patch-intent-required",
  );
  await assert.rejects(access(join(wrongKind.root, ".autopilot")), (error) => error.code === "ENOENT");

  const drift = await fixture();
  await switchToBoundPatchIntent(drift);
  await assert.rejects(
    prepareBoundPatchTask(drift.root, "SDW-AUTO-001", drift.patchPath, {
      afterPreview() {
        return writeFile(join(drift.root, "src/work.js"), "export const value = 9;\n");
      },
    }),
    (error) => error.code === "dirty-working-tree",
  );
  await assert.rejects(access(join(drift.root, ".autopilot")), (error) => error.code === "ENOENT");
});

test("prepare disables promisor lazy fetch and leaves the real object store unchanged", async (t) => {
  const state = await fixture();
  await switchToBoundPatchIntent(state);
  const taskOid = git(state.root, ["rev-parse", "HEAD:autopilot/tasks/SDW-AUTO-001.json"]).trim();
  const objectPath = join(state.root, ".git/objects", taskOid.slice(0, 2), taskOid.slice(2));
  try {
    await access(objectPath);
  } catch {
    t.skip("fixture task blob is not a loose object");
    return;
  }

  const marker = join(state.root, "..", `${state.root.split("/").at(-1)}-lazy-fetch-invoked`);
  const remote = `${marker}.sh`;
  await writeFile(remote, `#!/bin/sh\nprintf invoked > '${marker}'\nexit 1\n`);
  await chmod(remote, 0o755);
  git(state.root, ["config", "core.repositoryformatversion", "1"]);
  git(state.root, ["config", "extensions.partialclone", "origin"]);
  git(state.root, ["config", "remote.origin.promisor", "true"]);
  git(state.root, ["config", "remote.origin.partialclonefilter", "blob:none"]);
  git(state.root, ["config", "remote.origin.url", `ext::${remote}`]);
  git(state.root, ["config", "protocol.ext.allow", "always"]);
  await rm(objectPath);
  const objectsRoot = join(state.root, ".git/objects");
  const before = await objectStoreSnapshot(objectsRoot);

  await assert.rejects(
    prepareBoundPatch(state.root, "SDW-AUTO-001", state.patchPath),
    (error) => new Set(["git-status-failed", "head-blob-unreadable"]).has(error.code),
  );
  assert.deepEqual(await objectStoreSnapshot(objectsRoot), before);
  await assert.rejects(access(marker), (error) => error.code === "ENOENT");
  await assert.rejects(access(join(state.root, ".autopilot")), (error) => error.code === "ENOENT");

  const controlEnvironment = { ...process.env };
  delete controlEnvironment.GIT_NO_LAZY_FETCH;
  const control = spawnSync("git", ["cat-file", "blob", taskOid], {
    cwd: state.root,
    encoding: "utf8",
    env: controlEnvironment,
  });
  assert.notEqual(control.status, 0);
  assert.equal(await readFile(marker, "utf8"), "invoked");
});

for (const tamper of ["preserved-field", "extra-tree-change", "second-commit"]) {
  test(`prepared task lineage rejects ${tamper}`, async () => {
    const state = await fixture();
    await switchToBoundPatchIntent(state);
    const prepared = await prepareBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
    if (tamper === "preserved-field") prepared.readyTask.budget.maxMinutes -= 1;
    await writeFile(
      join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
      `${JSON.stringify(prepared.readyTask, null, 2)}\n`,
    );
    if (tamper === "extra-tree-change") {
      await writeFile(join(state.root, ".gitignore"), ".autopilot/\n# unrelated install change\n");
    }
    git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
    if (tamper === "extra-tree-change") git(state.root, ["add", ".gitignore"]);
    git(state.root, [
      "-c", "user.name=Executor Test",
      "-c", "user.email=executor@example.invalid",
      "commit", "-qm", "install tampered prepared task",
    ]);
    if (tamper === "second-commit") {
      git(state.root, [
        "-c", "user.name=Executor Test",
        "-c", "user.email=executor@example.invalid",
        "commit", "--allow-empty", "-qm", "unrelated successor",
      ]);
    }
    const result = spawnSync(process.execPath, [
      workerCli,
      "advance",
      "SDW-AUTO-001",
      "--root",
      state.root,
      "--patch",
      state.patchPath,
    ], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.equal(JSON.parse(result.stdout).error.code, "prepared-task-lineage-invalid");
    await assert.rejects(access(join(state.root, ".autopilot")), (error) => error.code === "ENOENT");
  });
}

test("prepared task re-preview rejects a forged candidate snapshot", async () => {
  const state = await fixture();
  await switchToBoundPatchIntent(state);
  const prepared = await prepareBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  prepared.readyTask.execution.preparation.candidateSnapshotSha256 = "f".repeat(64);
  await writeFile(
    join(state.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(prepared.readyTask, null, 2)}\n`,
  );
  git(state.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "install forged snapshot",
  ]);
  const result = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    state.root,
    "--patch",
    state.patchPath,
  ], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, "prepared-candidate-snapshot-mismatch");
  await assert.rejects(access(join(state.root, ".autopilot")), (error) => error.code === "ENOENT");
});

test("digest-bound patch executes once and verifies to REVIEW_READY", async () => {
  const { root, patchPath, task } = await fixture();
  const claimed = command(root, ["claim", "SDW-AUTO-001", "--root", root]);
  assert.equal(claimed.status, 0, claimed.stdout);
  const executed = await applyBoundPatch(root, "SDW-AUTO-001", patchPath);
  assert.equal(executed.state, "EXECUTED");
  assert.equal(executed.executorId, AUTOPILOT_EXECUTOR_ID);
  assert.equal(executed.patchSha256, task.execution.patchSha256);
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 2;\n");
  const verified = command(root, ["verify", "SDW-AUTO-001", "--root", root]);
  assert.equal(verified.status, 0, verified.stdout);
  assert.equal(JSON.parse(verified.stdout).state, "REVIEW_READY");
  const closed = command(root, ["close", "SDW-AUTO-001", "--root", root]);
  assert.equal(closed.status, 0, closed.stdout);
  assert.equal(JSON.parse(closed.stdout).state, "CLOSED_SNAPSHOT");
});

test("advance performs one bounded epoch and stops at the human review gate", async () => {
  const { root, patchPath } = await fixture();
  const result = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    root,
    "--patch",
    patchPath,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.operation, "advance");
  assert.equal(payload.state, "REVIEW_READY");
  assert.equal(payload.stopReason, "review-required");
  assert.deepEqual(payload.transitions.map((item) => [item.operation, item.state]), [
    ["preflight-patch", "PATCH_READY"],
    ["claim", "RUNNING"],
    ["apply-patch", "EXECUTED"],
    ["verify", "REVIEW_READY"],
  ]);
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 2;\n");
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(active.state, "REVIEW_READY");
  assert.equal(active.verificationAttempts, 1);
  await assert.rejects(access(join(root, ".autopilot/archive")), (error) => error.code === "ENOENT");

  const repeated = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    root,
  ], { encoding: "utf8" });
  assert.equal(repeated.status, 0, repeated.stdout || repeated.stderr);
  const noOp = JSON.parse(repeated.stdout);
  assert.equal(noOp.state, "REVIEW_READY");
  assert.equal(noOp.stopReason, "review-required");
  assert.deepEqual(noOp.transitions, []);
});

test("advance preflights a patch before creating runtime state", async () => {
  const { root, patchPath, patch } = await fixture();
  await writeFile(patchPath, Buffer.concat([patch, Buffer.from("\n")]));
  const result = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    root,
    "--patch",
    patchPath,
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).error.code, "patch-size-mismatch");
  assert.equal(JSON.parse(command(root, ["status", "SDW-AUTO-001", "--root", root]).stdout).state, "IDLE");
  await assert.rejects(access(join(root, ".autopilot")), (error) => error.code === "ENOENT");
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 1;\n");
});

test("advance rejects missing patch and external-worker tasks before claim", async () => {
  const missing = await fixture();
  let result = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    missing.root,
  ], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).error.code, "missing-patch");
  await assert.rejects(access(join(missing.root, ".autopilot")), (error) => error.code === "ENOENT");

  const external = await fixture();
  external.task.execution = { kind: "external-worker-v1", patchSha256: null, patchBytes: null };
  external.task.authority.applyPatch = false;
  external.task.budget.maxVerificationAttempts = 2;
  await writeFile(
    join(external.root, "autopilot/tasks/SDW-AUTO-001.json"),
    `${JSON.stringify(external.task, null, 2)}\n`,
  );
  git(external.root, ["add", "autopilot/tasks/SDW-AUTO-001.json"]);
  git(external.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "switch to external worker",
  ]);
  result = spawnSync(process.execPath, [
    workerCli,
    "advance",
    "SDW-AUTO-001",
    "--root",
    external.root,
    "--patch",
    external.patchPath,
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).error.code, "apply-patch-not-authorized");
  await assert.rejects(access(join(external.root, ".autopilot")), (error) => error.code === "ENOENT");
});

test("advance resumes CLAIMING after the latch is persisted", async () => {
  const { root, patchPath } = await fixture();
  await assert.rejects(claimTask(root, "SDW-AUTO-001", {
    afterClaimingPersisted() { throw new Error("claim latch crash"); },
  }), /claim latch crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(latched.state, "CLAIMING");
  assert.equal(latched.generation, 1);

  const resumed = await advanceBoundPatch(root, "SDW-AUTO-001", patchPath);
  assert.equal(resumed.state, "REVIEW_READY");
  assert.deepEqual(resumed.transitions.map((item) => item.operation), [
    "preflight-patch",
    "claim",
    "apply-patch",
    "verify",
  ]);
  assert.equal(JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8")).verificationAttempts, 1);
});

test("advance adopts an installed claim receipt after a crash", async () => {
  const { root, patchPath } = await fixture();
  await assert.rejects(claimTask(root, "SDW-AUTO-001", {
    afterClaimReceiptInstalled() { throw new Error("claim receipt crash"); },
  }), /claim receipt crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(latched.state, "CLAIMING");
  const receiptPath = join(
    root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-claim.json`,
  );
  const receiptBefore = await readFile(receiptPath);

  const resumed = await advanceBoundPatch(root, "SDW-AUTO-001", patchPath);
  assert.equal(resumed.state, "REVIEW_READY");
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  assert.equal(resumed.transitions.filter((item) => item.operation === "claim").length, 1);
});

test("claim recovery rejects an identity-valid receipt with a self-inconsistent successful check", async () => {
  const { root, patchPath } = await fixture();
  await assert.rejects(claimTask(root, "SDW-AUTO-001", {
    afterClaimReceiptInstalled() { throw new Error("claim receipt crash"); },
  }), /claim receipt crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  const receiptPath = join(
    root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-claim.json`,
  );
  const forged = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(forged.checks[0].passed, true);
  forged.checks[0].exitCode = 1;
  await writeFile(receiptPath, `${JSON.stringify(forged, null, 2)}\n`);

  await assert.rejects(
    advanceBoundPatch(root, "SDW-AUTO-001", patchPath),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8")).state, "CLAIMING");
});

test("claim recovery rejects all-pass checks truncated from the bound baseline plan", async () => {
  const state = await fixture();
  await addSecondAllowedSyntaxFile(state);
  await assert.rejects(claimTask(state.root, "SDW-AUTO-001", {
    afterClaimReceiptInstalled() { throw new Error("claim receipt crash"); },
  }), /claim receipt crash/);
  const latched = JSON.parse(await readFile(join(state.root, ".autopilot/active.json"), "utf8"));
  const receiptPath = join(
    state.root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-claim.json`,
  );
  const forged = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.deepEqual(forged.checks.map((check) => check.id), ["syntax-check", "syntax-check"]);
  forged.checks.splice(1, 1);
  assert.equal(forged.checks.every((check) => check.passed), true);
  await writeFile(receiptPath, `${JSON.stringify(forged, null, 2)}\n`);

  await assert.rejects(
    advanceBoundPatch(state.root, "SDW-AUTO-001", state.patchPath),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(join(state.root, ".autopilot/active.json"), "utf8")).state, "CLAIMING");
});

test("advance resumes VERIFYING without consuming a second attempt", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  await assert.rejects(verifyTask(root, "SDW-AUTO-001", {
    afterVerifyingPersisted() { throw new Error("verify latch crash"); },
  }), /verify latch crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(latched.state, "VERIFYING");
  assert.equal(latched.verificationAttempts, 1);

  const resumed = await advanceBoundPatch(root, "SDW-AUTO-001");
  assert.equal(resumed.state, "REVIEW_READY");
  assert.deepEqual(resumed.transitions.map((item) => item.operation), ["verify"]);
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(active.verificationAttempts, 1);
});

test("advance adopts an installed verify receipt after a crash without rerunning checks", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  await assert.rejects(verifyTask(root, "SDW-AUTO-001", {
    afterVerifyReceiptInstalled() { throw new Error("verify receipt crash"); },
  }), /verify receipt crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(latched.state, "VERIFYING");
  const receiptPath = join(
    root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-verify.json`,
  );
  const receiptBefore = await readFile(receiptPath);

  const resumed = await advanceBoundPatch(root, "SDW-AUTO-001");
  assert.equal(resumed.state, "REVIEW_READY");
  assert.deepEqual(resumed.transitions.map((item) => item.operation), ["verify"]);
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  assert.equal(active.verificationAttempts, 1);
  assert.equal(active.lastReceipt, receiptPath.slice(root.length + 1));
});

test("advance fails closed on a colliding installed verify receipt", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  await assert.rejects(verifyTask(root, "SDW-AUTO-001", {
    afterVerifyReceiptInstalled() { throw new Error("verify receipt crash"); },
  }), /verify receipt crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  const receiptPath = join(
    root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-verify.json`,
  );
  await writeFile(receiptPath, "{}\n");
  await assert.rejects(
    advanceBoundPatch(root, "SDW-AUTO-001"),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8")).state, "VERIFYING");
});

test("verify recovery rejects an identity-valid receipt with a self-inconsistent successful check", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  await assert.rejects(verifyTask(root, "SDW-AUTO-001", {
    afterVerifyReceiptInstalled() { throw new Error("verify receipt crash"); },
  }), /verify receipt crash/);
  const latched = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  const receiptPath = join(
    root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-verify.json`,
  );
  const forged = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(forged.checks[0].passed, true);
  forged.checks[0].exitCode = 1;
  await writeFile(receiptPath, `${JSON.stringify(forged, null, 2)}\n`);

  await assert.rejects(
    advanceBoundPatch(root, "SDW-AUTO-001"),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8")).state, "VERIFYING");
});

test("verify recovery rejects all-pass checks truncated from the bound acceptance plan", async () => {
  const state = await fixture();
  await addSecondAllowedSyntaxFile(state);
  assert.equal(command(state.root, ["claim", "SDW-AUTO-001", "--root", state.root]).status, 0);
  assert.equal((await applyBoundPatch(state.root, "SDW-AUTO-001", state.patchPath)).state, "EXECUTED");
  await assert.rejects(verifyTask(state.root, "SDW-AUTO-001", {
    afterVerifyReceiptInstalled() { throw new Error("verify receipt crash"); },
  }), /verify receipt crash/);
  const latched = JSON.parse(await readFile(join(state.root, ".autopilot/active.json"), "utf8"));
  const receiptPath = join(
    state.root,
    `.autopilot/receipts/${latched.runId}/${String(latched.generation + 1).padStart(6, "0")}-verify.json`,
  );
  const forged = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.deepEqual(forged.checks.map((check) => check.id), ["syntax-check", "syntax-check"]);
  forged.checks.splice(1, 1);
  assert.equal(forged.checks.every((check) => check.passed), true);
  await writeFile(receiptPath, `${JSON.stringify(forged, null, 2)}\n`);

  await assert.rejects(
    advanceBoundPatch(state.root, "SDW-AUTO-001"),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(join(state.root, ".autopilot/active.json"), "utf8")).state, "VERIFYING");
});

test("worker CLI rejects free-form execution options without reflecting patch paths", async () => {
  const secret = "/private/example.patch";
  for (const operation of ["apply-patch", "advance", "prepare", "produce-codex"]) {
    for (const extra of [["--command", "echo"], ["--model", "x"], ["--patch", "https://example.invalid/p"]]) {
      const result = spawnSync(process.execPath, [workerCli, operation, "SDW-AUTO-001", ...extra], { encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stdout, new RegExp(secret));
    }
  }
});

test("bound patch rejects digest and byte mismatches before product writes", async () => {
  for (const kind of ["digest", "bytes"]) {
    const { root, patchPath, patch } = await fixture();
    assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
    await writeFile(
      patchPath,
      kind === "digest" ? Buffer.concat([patch.subarray(0, -1), Buffer.from("x")]) : Buffer.concat([patch, Buffer.from("\n")]),
    );
    await assert.rejects(
      applyBoundPatch(root, "SDW-AUTO-001", patchPath),
      (error) => error.code === (kind === "digest" ? "patch-digest-mismatch" : "patch-size-mismatch"),
    );
    assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 1;\n");
  }
});

test("EXECUTING clean and fully-applied crash windows recover with the same patch", async () => {
  const clean = await fixture();
  assert.equal(command(clean.root, ["claim", "SDW-AUTO-001", "--root", clean.root]).status, 0);
  await assert.rejects(executeBoundPatchTask(clean.root, "SDW-AUTO-001", clean.patchPath, {
    afterExecutingPersisted() { throw new Error("clean execution crash"); },
  }), /clean execution crash/);
  assert.equal((await applyBoundPatch(clean.root, "SDW-AUTO-001", clean.patchPath)).state, "EXECUTED");

  const applied = await fixture();
  assert.equal(command(applied.root, ["claim", "SDW-AUTO-001", "--root", applied.root]).status, 0);
  await assert.rejects(executeBoundPatchTask(applied.root, "SDW-AUTO-001", applied.patchPath, {
    afterApplyReceiptInstalled() { throw new Error("receipt-only crash"); },
  }), /receipt-only crash/);
  const recovered = await applyBoundPatch(applied.root, "SDW-AUTO-001", applied.patchPath);
  assert.equal(recovered.state, "EXECUTED");
  assert.equal(await readFile(join(applied.root, "src/work.js"), "utf8"), "export const value = 2;\n");
});

test("actual apply failures persist bounded command evidence and never roll back partial writes", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  const result = await executeBoundPatchTask(root, "SDW-AUTO-001", patchPath, {
    async runApply() {
      await writeFile(join(root, "src/work.js"), "export const value = 9;\n");
      return {
        status: null,
        signal: "SIGTERM",
        stdout: Buffer.from("bounded stdout"),
        stderr: Buffer.from("sensitive git diagnostic"),
        error: { code: "ETIMEDOUT" },
      };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.state, "FAILED");
  assert.equal(result.error.code, "patch-apply-failed");
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 9;\n");
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  const receiptText = await readFile(join(root, active.lastReceipt), "utf8");
  const receipt = JSON.parse(receiptText);
  assert.equal(receipt.state, "FAILED");
  assert.equal(receipt.checks[0].timedOut, true);
  assert.equal(receipt.checks[0].durationMs >= 0, true);
  assert.equal(receipt.claims.controllerAppliedTaskChanges, true);
  assert.doesNotMatch(receiptText, /sensitive git diagnostic|bounded stdout/);
});

test("a failed apply with no resulting diff does not claim product changes", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  const result = await executeBoundPatchTask(root, "SDW-AUTO-001", patchPath, {
    runApply() {
      return {
        status: null,
        signal: "SIGTERM",
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        error: { code: "ETIMEDOUT" },
      };
    },
  });
  assert.equal(result.state, "FAILED");
  const active = JSON.parse(await readFile(join(root, ".autopilot/active.json"), "utf8"));
  const receipt = JSON.parse(await readFile(join(root, active.lastReceipt), "utf8"));
  assert.equal(receipt.claims.controllerAppliedTaskChanges, false);
  assert.deepEqual(receipt.changes, []);
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 1;\n");
});

test("executor ignores inherited Git repository and config injection", async () => {
  const { root, patchPath } = await fixture();
  const hook = `${patchPath}.fsmonitor.sh`;
  const marker = `${patchPath}.fsmonitor-invoked`;
  await writeFile(hook, `#!/bin/sh\n: > '${marker}'\nexit 0\n`);
  await chmod(hook, 0o755);
  const names = [
    "GIT_INDEX_FILE",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.GIT_INDEX_FILE = join(root, "missing-inherited-index");
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
    process.env.GIT_CONFIG_VALUE_0 = hook;
    assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
    const result = await applyBoundPatch(root, "SDW-AUTO-001", patchPath);
    assert.equal(result.state, "EXECUTED");
    await assert.rejects(access(marker), (error) => error.code === "ENOENT");
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("preview rejects a regular-file to symlink mode change before product writes", async () => {
  const fixtureState = await fixture();
  const { root, patchPath } = fixtureState;
  const symlinkTarget = `../outside-${root.split("/").at(-1)}.js`;
  await rm(join(root, "src/work.js"));
  await symlink(symlinkTarget, join(root, "src/work.js"));
  const patch = Buffer.from(git(root, ["diff", "--binary", "--full-index", "HEAD", "--", "src/work.js"]));
  await rm(join(root, "src/work.js"));
  await writeFile(join(root, "src/work.js"), "export const value = 1;\n");
  await replaceBoundPatch(fixtureState, patch);
  const candidateObject = spawnSync("git", ["hash-object", "--stdin"], {
    cwd: root,
    encoding: "utf8",
    input: symlinkTarget,
  });
  assert.equal(candidateObject.status, 0, candidateObject.stderr);
  const candidateOid = candidateObject.stdout.trim();
  assert.notEqual(spawnSync("git", ["cat-file", "-e", `${candidateOid}^{blob}`], { cwd: root }).status, 0);
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  await assert.rejects(
    applyBoundPatch(root, "SDW-AUTO-001", patchPath),
    (error) => error.code === "patch-mode-invalid",
  );
  assert.equal(await readFile(join(root, "src/work.js"), "utf8"), "export const value = 1;\n");
  assert.notEqual(spawnSync("git", ["cat-file", "-e", `${candidateOid}^{blob}`], { cwd: root }).status, 0);
});

test("one-shot bound review rejection cannot authorize an impossible repair", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  assert.equal(command(root, ["verify", "SDW-AUTO-001", "--root", root]).status, 0);
  const rejected = command(root, ["review-reject", "SDW-AUTO-001", "--root", root]);
  assert.equal(rejected.status, 1);
  const payload = JSON.parse(rejected.stdout);
  assert.equal(payload.state, "FAILED");
  assert.equal(payload.repairAuthorized, false);
  assert.equal(payload.error.code, "verification-attempts-exhausted");
});

test("preview rejects out-of-scope and protected paths before product writes", async () => {
  for (const kind of ["out-of-scope", "protected"]) {
    const state = await fixture();
    const target = kind === "protected"
      ? join(state.root, "autopilot/project.json")
      : join(state.root, "outside.js");
    if (kind === "out-of-scope") {
      await writeFile(target, "export const outside = 1;\n");
      git(state.root, ["add", "outside.js"]);
      git(state.root, [
        "-c", "user.name=Executor Test",
        "-c", "user.email=executor@example.invalid",
        "commit", "-qm", "add outside baseline",
      ]);
    }
    const baseline = await readFile(target);
    const candidateBytes = kind === "protected"
      ? Buffer.from(`${JSON.stringify({
        ...JSON.parse(baseline.toString("utf8")),
        hardLimits: {
          ...JSON.parse(baseline.toString("utf8")).hardLimits,
          maxMinutes: 44,
        },
      }, null, 2)}\n`)
      : Buffer.from("export const outside = 2;\n");
    await writeFile(target, candidateBytes);
    const portable = kind === "protected" ? "autopilot/project.json" : "outside.js";
    const candidate = Buffer.from(git(state.root, [
      "diff", "--binary", "--full-index", "HEAD", "--", portable,
    ]));
    await writeFile(target, baseline);
    await replaceBoundPatch(state, candidate);
    assert.equal(command(state.root, ["claim", "SDW-AUTO-001", "--root", state.root]).status, 0);
    await assert.rejects(
      applyBoundPatch(state.root, "SDW-AUTO-001", state.patchPath),
      (error) => error.code === (kind === "protected" ? "protected-path-change" : "out-of-scope-change"),
    );
    assert.deepEqual(await readFile(target), baseline);
  }
});

test("preview rejects an ignored child and a gitlink before product writes", async () => {
  const ignored = await fixture();
  await writeFile(join(ignored.root, ".gitignore"), ".autopilot/\nwork/generated.js\n");
  git(ignored.root, ["add", ".gitignore"]);
  git(ignored.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "ignore generated candidate",
  ]);
  await mkdir(join(ignored.root, "work"));
  const generatedPath = join(ignored.root, "work/generated.js");
  await writeFile(generatedPath, "export const generated = true;\n");
  const blob = git(ignored.root, ["hash-object", "-w", "work/generated.js"]).trim();
  git(ignored.root, ["update-index", "--add", "--cacheinfo", `100644,${blob},work/generated.js`]);
  const ignoredPatch = Buffer.from(git(ignored.root, [
    "diff", "--cached", "--binary", "--full-index", "HEAD", "--", "work/generated.js",
  ]));
  git(ignored.root, ["reset", "-q", "HEAD", "--", "work/generated.js"]);
  await rm(generatedPath);
  await replaceBoundPatch(ignored, ignoredPatch, (task) => { task.allowedPaths = ["work"]; });
  assert.equal(command(ignored.root, ["claim", "SDW-AUTO-001", "--root", ignored.root]).status, 0);
  await assert.rejects(
    applyBoundPatch(ignored.root, "SDW-AUTO-001", ignored.patchPath),
    (error) => error.code === "allowed-path-ignored",
  );

  const gitlink = await fixture();
  const commit = git(gitlink.root, ["rev-parse", "HEAD"]).trim();
  git(gitlink.root, ["update-index", "--add", "--cacheinfo", `160000,${commit},work/vendor`]);
  const gitlinkPatch = Buffer.from(git(gitlink.root, [
    "diff", "--cached", "--binary", "--full-index", "HEAD", "--", "work/vendor",
  ]));
  git(gitlink.root, ["reset", "-q", "HEAD", "--", "work/vendor"]);
  await replaceBoundPatch(gitlink, gitlinkPatch, (task) => { task.allowedPaths = ["work"]; });
  assert.equal(command(gitlink.root, ["claim", "SDW-AUTO-001", "--root", gitlink.root]).status, 0);
  await assert.rejects(
    applyBoundPatch(gitlink.root, "SDW-AUTO-001", gitlink.patchPath),
    (error) => error.code === "patch-mode-invalid",
  );
});

test("EXECUTING partial state becomes FAILED and receipt collision preserves the latch", async () => {
  const partial = await fixture();
  assert.equal(command(partial.root, ["claim", "SDW-AUTO-001", "--root", partial.root]).status, 0);
  await assert.rejects(executeBoundPatchTask(partial.root, "SDW-AUTO-001", partial.patchPath, {
    afterExecutingPersisted() { throw new Error("latch crash"); },
  }), /latch crash/);
  await writeFile(join(partial.root, "src/work.js"), "export const value = 9;\n");
  const failed = await executeBoundPatchTask(partial.root, "SDW-AUTO-001", partial.patchPath);
  assert.equal(failed.state, "FAILED");
  assert.equal(failed.error.code, "partial-patch-state");
  assert.equal(await readFile(join(partial.root, "src/work.js"), "utf8"), "export const value = 9;\n");

  const collision = await fixture();
  assert.equal(command(collision.root, ["claim", "SDW-AUTO-001", "--root", collision.root]).status, 0);
  await assert.rejects(executeBoundPatchTask(collision.root, "SDW-AUTO-001", collision.patchPath, {
    afterExecutingPersisted() { throw new Error("latch crash"); },
  }), /latch crash/);
  const activePath = join(collision.root, ".autopilot/active.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  const receipt = join(
    collision.root,
    ".autopilot/receipts",
    active.runId,
    `${String(active.generation + 1).padStart(6, "0")}-apply-patch.json`,
  );
  await writeFile(receipt, "{}\n");
  await assert.rejects(
    executeBoundPatchTask(collision.root, "SDW-AUTO-001", collision.patchPath),
    (error) => error.code === "runtime-artifact-collision",
  );
  assert.equal(JSON.parse(await readFile(activePath, "utf8")).state, "EXECUTING");
  assert.equal(await readFile(join(collision.root, "src/work.js"), "utf8"), "export const value = 1;\n");
});

test("fully applied candidate without a receipt recovers without a second apply", async () => {
  const state = await fixture();
  assert.equal(command(state.root, ["claim", "SDW-AUTO-001", "--root", state.root]).status, 0);
  await assert.rejects(executeBoundPatchTask(state.root, "SDW-AUTO-001", state.patchPath, {
    afterExecutingPersisted() { throw new Error("latch crash"); },
  }), /latch crash/);
  git(state.root, ["apply", "--index", "--whitespace=error-all", state.patchPath]);
  const recovered = await applyBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  assert.equal(recovered.state, "EXECUTED");
  assert.equal(await readFile(join(state.root, "src/work.js"), "utf8"), "export const value = 2;\n");
});

test("multi-file preview canonicalizes Git path order before binding the live snapshot", async () => {
  const state = await fixture();
  await writeFile(join(state.root, "README.md"), "before readme\n");
  await writeFile(join(state.root, "bin.js"), "export const bin = 1;\n");
  git(state.root, ["add", "README.md", "bin.js"]);
  git(state.root, [
    "-c", "user.name=Executor Test",
    "-c", "user.email=executor@example.invalid",
    "commit", "-qm", "add mixed-case path baseline",
  ]);
  await writeFile(join(state.root, "README.md"), "after readme\n");
  await writeFile(join(state.root, "bin.js"), "export const bin = 2;\n");
  const patch = Buffer.from(git(state.root, [
    "diff", "--binary", "--full-index", "HEAD", "--", "README.md", "bin.js",
  ]));
  await writeFile(join(state.root, "README.md"), "before readme\n");
  await writeFile(join(state.root, "bin.js"), "export const bin = 1;\n");
  await replaceBoundPatch(state, patch, (task) => {
    task.allowedPaths = ["README.md", "bin.js"];
    task.budget.maxChangedFiles = 2;
  });
  assert.equal(command(state.root, ["claim", "SDW-AUTO-001", "--root", state.root]).status, 0);
  const executed = await applyBoundPatch(state.root, "SDW-AUTO-001", state.patchPath);
  assert.equal(executed.state, "EXECUTED");
  assert.equal(await readFile(join(state.root, "README.md"), "utf8"), "after readme\n");
  assert.equal(await readFile(join(state.root, "bin.js"), "utf8"), "export const bin = 2;\n");
});

test("oversized, malformed, and non-regular patch inputs fail before product writes", { timeout: 20_000 }, async (t) => {
  const oversized = await fixture();
  assert.equal(command(oversized.root, ["claim", "SDW-AUTO-001", "--root", oversized.root]).status, 0);
  await writeFile(oversized.patchPath, Buffer.alloc(projectTemplate.hardLimits.maxPatchBytes + 1, 0x61));
  await assert.rejects(
    applyBoundPatch(oversized.root, "SDW-AUTO-001", oversized.patchPath),
    (error) => error.code === "patch-too-large",
  );

  const malformed = await fixture();
  const malformedPatch = Buffer.from("not a git patch\n");
  await replaceBoundPatch(malformed, malformedPatch);
  assert.equal(command(malformed.root, ["claim", "SDW-AUTO-001", "--root", malformed.root]).status, 0);
  await assert.rejects(
    applyBoundPatch(malformed.root, "SDW-AUTO-001", malformed.patchPath),
    (error) => error.code === "patch-invalid",
  );

  const fifo = await fixture();
  assert.equal(command(fifo.root, ["claim", "SDW-AUTO-001", "--root", fifo.root]).status, 0);
  await rm(fifo.patchPath);
  const made = spawnSync("mkfifo", [fifo.patchPath], { encoding: "utf8" });
  if (made.status !== 0) {
    t.diagnostic("mkfifo is unavailable; FIFO nonblocking guard was not exercised");
  } else {
    await assert.rejects(
      applyBoundPatch(fifo.root, "SDW-AUTO-001", fifo.patchPath),
      (error) => error.code === "patch-size-mismatch",
    );
  }
});

test("receipt-chain validation rejects a later receipt that drops executor provenance", async () => {
  const { root, patchPath } = await fixture();
  assert.equal(command(root, ["claim", "SDW-AUTO-001", "--root", root]).status, 0);
  assert.equal((await applyBoundPatch(root, "SDW-AUTO-001", patchPath)).state, "EXECUTED");
  assert.equal(command(root, ["verify", "SDW-AUTO-001", "--root", root]).status, 0);
  const activePath = join(root, ".autopilot/active.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  const receiptPath = join(root, active.lastReceipt);
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  receipt.executorId = null;
  receipt.patchSha256 = null;
  receipt.patchBytes = null;
  receipt.candidateSnapshotSha256 = null;
  const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
  await writeFile(receiptPath, receiptText);
  active.lastReceiptSha256 = createHash("sha256").update(receiptText).digest("hex");
  await writeFile(activePath, `${JSON.stringify(active, null, 2)}\n`);
  const status = command(root, ["status", "SDW-AUTO-001", "--root", root]);
  assert.equal(status.status, 1);
  assert.equal(JSON.parse(status.stdout).error.code, "corrupt-runtime-receipt");
});
