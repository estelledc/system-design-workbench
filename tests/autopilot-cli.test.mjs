import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalSha256 } from "../src/autopilot-spec.js";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const cli = join(sourceRoot, "scripts/autopilot.mjs");
const projectTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/project.json"), "utf8"));
const taskTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
const taskSchema = JSON.parse(await readFile(join(sourceRoot, "autopilot/task.schema.json"), "utf8"));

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

async function fixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "sdw-autopilot-repo-"));
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  const project = structuredClone(projectTemplate);
  if (options.v2 !== true) {
    project.schemaVersion = "system-design-workbench.autopilot-project.v1";
    delete project.reviewPolicy;
    delete project.controllerSourceManifest;
  }
  const task = structuredClone(taskTemplate);
  task.execution = { kind: "external-worker-v1", patchSha256: null, patchBytes: null };
  task.authority.applyPatch = false;
  task.budget.maxVerificationAttempts = 2;
  task.status = options.ready ? "READY" : "DRAFT";
  options.mutateProject?.(project);
  options.mutateTask?.(task);
  await writeFile(join(root, ".gitignore"), options.gitignore ?? ".autopilot/\n");
  await writeFile(join(root, "tracked.txt"), "baseline\n");
  await writeFile(join(root, "autopilot/project.json"), `${JSON.stringify(project, null, 2)}\n`);
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task, null, 2)}\n`);
  if (options.git !== false) {
    git(root, ["init", "-q"]);
    if (options.head !== false) {
      git(root, ["add", ".gitignore", "tracked.txt", "autopilot/project.json", "autopilot/tasks/SDW-AUTO-001.json"]);
      git(root, ["-c", "user.name=Autopilot Test", "-c", "user.email=autopilot@example.invalid", "commit", "-qm", "fixture"]);
    }
  }
  return { root, project, task };
}

function envelope(result) {
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.schemaVersion, "system-design-workbench.autopilot-result.v1");
  return parsed;
}

test("inspect accepts DRAFT and returns stable canonical hashes", async () => {
  const { root } = await fixture({ git: false });
  const first = run(["inspect", "SDW-AUTO-001", "--root", root]);
  const second = run(["inspect", "SDW-AUTO-001", "--root", root]);
  assert.equal(first.status, 0, first.stdout);
  assert.equal(second.status, 0, second.stdout);
  const inspected = envelope(first);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.task.status, "DRAFT");
  assert.equal(inspected.hashes.taskSha256, envelope(second).hashes.taskSha256);
  assert.doesNotMatch(first.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("inspect summarizes committed argv recipes without disclosing their arguments", async () => {
  const sensitiveArgv = [
    "runner",
    "/Users/alice/private/config.json",
    "https://internal.example.invalid/job",
    "--token=secret-value",
  ];
  const { root } = await fixture({
    git: false,
    mutateProject(project) {
      project.checks = [{
        id: "sensitive-check",
        kind: "argv-v1",
        timeoutMs: 12_345,
        argv: sensitiveArgv,
      }];
    },
    mutateTask(task) {
      task.baselineChecks = ["sensitive-check"];
      task.acceptanceChecks = ["sensitive-check"];
    },
  });
  const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
  assert.equal(result.status, 0, result.stdout);
  const inspected = envelope(result);
  assert.deepEqual(inspected.project.checks, [{
    id: "sensitive-check",
    kind: "argv-v1",
    timeoutMs: 12_345,
    argvCount: sensitiveArgv.length,
    argvSha256: canonicalSha256(sensitiveArgv),
  }]);
  assert.doesNotMatch(result.stdout, /Users\/alice|internal\.example\.invalid|secret-value/);
});

test("runtime and public schema allow bounded multiline text but reject unsafe controls", async () => {
  assert.equal(taskSchema.$defs.nonEmptyString.maxLength, 2000);
  assert.equal(taskSchema.$defs.nonEmptyUniqueStrings.maxItems, 100);
  assert.equal(taskSchema.$defs.portablePaths.items.maxLength, 240);
  assert.equal(taskSchema.allOf.length, 5);
  assert.deepEqual(
    taskSchema.properties.execution.oneOf.map((entry) => entry.properties.kind.const),
    [
      "external-worker-v1",
      "bound-patch-intent-v1",
      "codex-patch-intent-v1",
      "bound-patch-v1",
      "prepared-bound-patch-v1",
    ],
  );
  const authorityRule = (kind) => taskSchema.allOf.find((rule) => (
    rule.if.properties.execution.properties.kind.const === kind
    && rule.then.properties.authority
  ));
  const boundRule = taskSchema.allOf.find((rule) => (
    rule.if.properties.execution.properties.kind.enum
  ));
  const preparedStatusRule = taskSchema.allOf.find((rule) => (
    rule.if.properties.execution.properties.kind.const === "prepared-bound-patch-v1"
  ));
  assert.equal(
    authorityRule("external-worker-v1").then.properties.authority.properties.applyPatch.const,
    false,
  );
  assert.equal(
    authorityRule("bound-patch-intent-v1").then.properties.authority.properties.applyPatch.const,
    false,
  );
  assert.equal(
    authorityRule("codex-patch-intent-v1").then.properties.authority.properties.invokeAgent.const,
    true,
  );
  assert.equal(
    authorityRule("codex-patch-intent-v1").then.properties.authority.properties.network.const,
    true,
  );
  assert.deepEqual(
    boundRule.if.properties.execution.properties.kind.enum,
    ["bound-patch-v1", "prepared-bound-patch-v1"],
  );
  assert.equal(
    boundRule.then.properties.authority.properties.applyPatch.const,
    true,
  );
  assert.equal(
    boundRule.then.properties.budget.properties.maxVerificationAttempts.const,
    1,
  );
  assert.equal(preparedStatusRule.then.properties.status.const, "READY");
  assert.equal(taskSchema.$defs.patchPreparation.required.includes("producer"), true);
  assert.equal(
    taskSchema.$defs.codexProducerReceipt.required.includes("sourceBindingSha256"),
    true,
  );
  const multiline = await fixture({
    git: false,
    mutateTask(task) { task.objective = "First line\nSecond line"; },
  });
  assert.equal(run(["inspect", "SDW-AUTO-001", "--root", multiline.root]).status, 0);

  const codexIntent = await fixture({
    git: false,
    mutateTask(task) {
      task.execution = { kind: "codex-patch-intent-v1", patchSha256: null, patchBytes: null };
      task.authority.invokeAgent = true;
      task.authority.applyPatch = false;
      task.authority.network = true;
      task.budget.maxVerificationAttempts = 1;
    },
  });
  assert.equal(run(["inspect", "SDW-AUTO-001", "--root", codexIntent.root]).status, 0);

  const controlled = await fixture({
    git: false,
    mutateTask(task) { task.objective = "unsafe\u0001control"; },
  });
  const rejected = run(["inspect", "SDW-AUTO-001", "--root", controlled.root]);
  assert.equal(rejected.status, 1);
  assert.equal(
    envelope(rejected).error.details.some((item) => item.code === "string-out-of-range"),
    true,
  );

  const astralWithinLimit = await fixture({
    git: false,
    mutateTask(task) { task.objective = "\u{20bb7}".repeat(1001); },
  });
  assert.equal(run(["inspect", "SDW-AUTO-001", "--root", astralWithinLimit.root]).status, 0);

  const astralOverLimit = await fixture({
    git: false,
    mutateTask(task) { task.objective = "\u{20bb7}".repeat(2001); },
  });
  const astralRejected = run(["inspect", "SDW-AUTO-001", "--root", astralOverLimit.root]);
  assert.equal(astralRejected.status, 1);
  assert.equal(
    envelope(astralRejected).error.details.some((item) => item.code === "string-out-of-range"),
    true,
  );
});

test("inspect rejects duplicate JSON keys before TaskSpec validation", async () => {
  const { root, task } = await fixture({ git: false });
  const duplicate = `${JSON.stringify(task, null, 2).replace(
    '  "status": "DRAFT",',
    '  "status": "DRAFT",\n  "sta\\u0074us": "READY",',
  )}\n`;
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), duplicate);
  const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
  assert.equal(result.status, 1);
  assert.equal(envelope(result).error.code, "invalid-json");
});

test("DRAFT preflight fails closed without writing a receipt", async () => {
  const { root } = await fixture();
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-draft-"));
  const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.equal(envelope(result).error.code, "task-not-ready");
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("READY clean repository writes a portable preflight-only receipt", async () => {
  const { root } = await fixture({ ready: true });
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-ready-"));
  const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(result.status, 0, result.stdout);
  const parsed = envelope(result);
  assert.equal(parsed.state, "preflight-passed");
  assert.equal(parsed.execution, "not-attempted");
  assert.equal(parsed.outputScope, "external");
  const receipt = JSON.parse(readFileSync(join(output, "receipt.json"), "utf8"));
  assert.equal(receipt.schemaVersion, "system-design-workbench.autopilot-preflight-receipt.v1");
  assert.equal(receipt.state, "preflight-passed");
  assert.equal(receipt.execution, "not-attempted");
  assert.equal(receipt.claims.taskCompleted, false);
  assert.equal(receipt.claims.taskChecksExecuted, false);
  assert.equal(receipt.claims.taskChangesApplied, false);
  assert.equal(receipt.claims.gitPreflightExecuted, true);
  assert.equal(receipt.claims.taskNetworkAccessed, false);
  assert.equal(receipt.claims.worktreeCleanAtLastCheck, true);
  assert.equal(receipt.claims.submodulesIncluded, true);
  assert.equal(receipt.inputs.length, 2);
  assert.deepEqual(receipt.inputs.map((item) => item.path), [
    "autopilot/project.json",
    "autopilot/tasks/SDW-AUTO-001.json",
  ]);
  for (const input of receipt.inputs) {
    assert.match(input.fileSha256, /^[0-9a-f]{64}$/);
    assert.match(input.gitBlobOid, /^[0-9a-f]{40,64}$/);
  }
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(output.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

for (const dirtyCase of [
  ["tracked", async (root) => writeFile(join(root, "tracked.txt"), "changed\n")],
  ["untracked", async (root) => writeFile(join(root, "untracked.txt"), "new\n")],
]) {
  test(`preflight rejects ${dirtyCase[0]} dirt and writes no receipt`, async () => {
    const { root } = await fixture({ ready: true });
    await dirtyCase[1](root);
    const output = await mkdtemp(join(tmpdir(), `sdw-autopilot-${dirtyCase[0]}-`));
    const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
    assert.equal(result.status, 1);
    const parsed = envelope(result);
    assert.equal(parsed.state, "blocked");
    assert.equal(parsed.error.code, "dirty-working-tree");
    assert.equal(existsSync(join(output, "receipt.json")), false);
  });
}

test("preflight rejects a dirty submodule", async () => {
  const child = await mkdtemp(join(tmpdir(), "sdw-autopilot-child-"));
  git(child, ["init", "-q"]);
  await writeFile(join(child, "child.txt"), "baseline\n");
  git(child, ["add", "child.txt"]);
  git(child, ["-c", "user.name=Autopilot Test", "-c", "user.email=autopilot@example.invalid", "commit", "-qm", "child"]);

  const { root } = await fixture({ ready: true });
  git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "vendor/child"]);
  git(root, ["-c", "user.name=Autopilot Test", "-c", "user.email=autopilot@example.invalid", "commit", "-qam", "submodule"]);
  await writeFile(join(root, "vendor/child/child.txt"), "changed\n");
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-submodule-"));
  const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.equal(envelope(result).error.code, "dirty-working-tree");
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("preflight rejects non-Git and no-HEAD roots without receipts", async () => {
  for (const options of [{ git: false }, { head: false }]) {
    const { root } = await fixture({ ...options, ready: true });
    const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-invalid-git-"));
    const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
    assert.equal(result.status, 1);
    assert.equal(envelope(result).ok, false);
    assert.equal(existsSync(join(output, "receipt.json")), false);
  }
});

const invalidSpecs = [
  ["unknown field", (task) => { task.extra = true; }, "unknown-field"],
  ["path traversal", (task) => { task.allowedPaths[0] = "../README.md"; }, "invalid-path"],
  ["unknown check", (task) => { task.acceptanceChecks[0] = "arbitrary-command"; }, "unknown-check"],
  ["budget overflow", (task) => { task.budget.maxMinutes = 46; }, "integer-out-of-range"],
  ["authority expansion", (task) => { task.authority.network = true; }, "invalid-authority"],
  ["external worker agent authority", (task) => { task.authority.invokeAgent = true; }, "invalid-authority"],
  ["external worker patch authority", (task) => { task.authority.applyPatch = true; }, "invalid-authority"],
  ["bound patch missing authority", (task) => {
    task.execution = {
      kind: "bound-patch-v1",
      patchSha256: "0".repeat(64),
      patchBytes: 1,
    };
    task.budget.maxVerificationAttempts = 1;
    task.authority.applyPatch = false;
  }, "invalid-authority"],
  ["free-form stop condition", (task) => { task.stopConditions[0] = "manual review"; }, "invalid-stop-condition"],
  ["protected path", (task) => { task.allowedPaths[0] = "autopilot/project.json"; }, "protected-path-conflict"],
  ["case-folded protected path", (task) => { task.allowedPaths[0] = "AUTOPILOT/project.json"; }, "protected-path-conflict"],
  ["bound patch retry budget", (task) => {
    task.execution = {
      kind: "bound-patch-v1",
      patchSha256: "0".repeat(64),
      patchBytes: 1,
    };
    task.authority.applyPatch = true;
    task.budget.maxVerificationAttempts = 2;
  }, "invalid-bound-patch-budget"],
  ["READY bound patch intent", (task) => {
    task.status = "READY";
    task.execution = {
      kind: "bound-patch-intent-v1",
      patchSha256: null,
      patchBytes: null,
    };
    task.authority.applyPatch = false;
    task.budget.maxVerificationAttempts = 1;
  }, "invalid-bound-patch-intent-status"],
  ["bound patch intent retry budget", (task) => {
    task.execution = {
      kind: "bound-patch-intent-v1",
      patchSha256: null,
      patchBytes: null,
    };
    task.authority.applyPatch = false;
    task.budget.maxVerificationAttempts = 2;
  }, "invalid-bound-patch-intent-budget"],
  ["Codex intent without agent authority", (task) => {
    task.execution = {
      kind: "codex-patch-intent-v1",
      patchSha256: null,
      patchBytes: null,
    };
    task.authority.applyPatch = false;
    task.authority.invokeAgent = false;
    task.authority.network = true;
    task.budget.maxVerificationAttempts = 1;
  }, "invalid-authority"],
  ["prepared patch missing provenance", (task) => {
    task.status = "READY";
    task.execution = {
      kind: "prepared-bound-patch-v1",
      patchSha256: "0".repeat(64),
      patchBytes: 1,
    };
    task.authority.applyPatch = true;
    task.budget.maxVerificationAttempts = 1;
  }, "missing-field"],
];

for (const [name, mutateTask, issueCode] of invalidSpecs) {
  test(`inspect strictly rejects ${name}`, async () => {
    const { root } = await fixture({ git: false, mutateTask });
    const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
    assert.equal(result.status, 1);
    const parsed = envelope(result);
    assert.equal(parsed.error.code, "invalid-task-spec");
    assert.equal(parsed.error.details.some((item) => item.code === issueCode), true, result.stdout);
  });
}

test("inspect requires a source-owned Codex executable pin", async () => {
  const { root } = await fixture({
    git: false,
    mutateProject(project) { project.producer.executableSha256 = "not-a-sha256"; },
  });
  const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
  assert.equal(result.status, 1);
  const parsed = envelope(result);
  assert.equal(parsed.error.code, "invalid-project-config");
  assert.equal(
    parsed.error.details.some((item) => item.code === "invalid-producer-executable"),
    true,
  );
});

for (const [name, mutateProject, issueCode] of [
  ["unknown check recipe kind", (project) => { project.checks[0].kind = "shell-v1"; }, "invalid-check-kind"],
  ["unknown check recipe field", (project) => { project.checks[0].command = "node"; }, "unknown-field"],
  ["duplicate check recipe ID", (project) => { project.checks.push(structuredClone(project.checks[0])); }, "duplicate-check-id"],
  ["empty check argv", (project) => { project.checks[1].argv = []; }, "invalid-check-argv"],
  ["overlong check argv", (project) => { project.checks[1].argv[1] = "x".repeat(257); }, "invalid-check-argv"],
  ["control character check argv", (project) => { project.checks[1].argv[1] = "--test\nmalicious"; }, "invalid-check-argv"],
  ["invalid check timeout", (project) => { project.checks[1].timeoutMs = 0; }, "integer-out-of-range"],
  ["path-like check command", (project) => { project.checks[1].argv[0] = "../node"; }, "invalid-check-command"],
]) {
  test(`inspect strictly rejects ${name}`, async () => {
    const { root } = await fixture({ git: false, mutateProject });
    const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
    assert.equal(result.status, 1);
    const parsed = envelope(result);
    assert.equal(parsed.error.code, "invalid-project-config");
    assert.equal(parsed.error.details.some((item) => item.code === issueCode), true, result.stdout);
  });
}

test("generic project policy requires only the four portable protected roots", async () => {
  const { root } = await fixture({
    git: false,
    mutateProject(project) {
      project.protectedPaths = [".git", ".autopilot", ".gitignore", "autopilot"];
    },
  });
  assert.equal(run(["inspect", "SDW-AUTO-001", "--root", root]).status, 0);
});

test("preflight permits only external or ignored runtime output", async () => {
  const { root } = await fixture({ ready: true });
  const unsafe = join(root, "artifacts");
  const blocked = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", unsafe]);
  assert.equal(blocked.status, 1);
  assert.equal(envelope(blocked).error.code, "unsafe-output-directory");
  assert.equal(existsSync(join(unsafe, "receipt.json")), false);

  const runtime = join(root, ".autopilot", "SDW-AUTO-001");
  const allowed = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", runtime]);
  assert.equal(allowed.status, 0, allowed.stdout);
  assert.equal(envelope(allowed).outputScope, "runtime");
});

for (const [name, allowedPath, pattern] of [
  ["file", "ignored/file.js", "ignored/file.js"],
  ["directory", "ignored", "ignored/"],
]) {
  test(`preflight rejects ${name}-ignored allowed scope`, async () => {
    const { root } = await fixture({
      ready: true,
      gitignore: `.autopilot/\n${pattern}\n`,
      mutateTask(task) { task.allowedPaths[0] = allowedPath; },
    });
    const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-ignored-scope-"));
    const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
    assert.equal(result.status, 1);
    assert.equal(envelope(result).error.code, "allowed-path-ignored");
    assert.equal(existsSync(join(output, "receipt.json")), false);
  });
}

test("inspect detects NFC-equivalent protected path aliases", async () => {
  const { root } = await fixture({
    git: false,
    mutateProject(project) { project.protectedPaths.push("docs/caf\u00e9"); },
    mutateTask(task) { task.allowedPaths[0] = "docs/cafe\u0301/plan.md"; },
  });
  const result = run(["inspect", "SDW-AUTO-001", "--root", root]);
  assert.equal(result.status, 1);
  const parsed = envelope(result);
  assert.equal(parsed.error.details.some((item) => item.code === "protected-path-conflict"), true);
});

test("preflight binds loaded inputs to regular HEAD blobs", async () => {
  const { root } = await fixture({ ready: true });
  git(root, ["update-index", "--skip-worktree", "autopilot/tasks/SDW-AUTO-001.json"]);
  const task = JSON.parse(await readFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), "utf8"));
  task.objective = `${task.objective} changed`;
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-001.json"), `${JSON.stringify(task, null, 2)}\n`);
  assert.equal(git(root, ["status", "--porcelain=v1"]), "");
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-head-mismatch-"));
  const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.equal(envelope(result).error.code, "input-head-mismatch");
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("preflight rejects ignored untracked project inputs even when status is clean", async () => {
  const { root } = await fixture({ ready: true });
  git(root, ["rm", "--cached", "-q", "autopilot/project.json", "autopilot/tasks/SDW-AUTO-001.json"]);
  await writeFile(join(root, ".gitignore"), ".autopilot/\nautopilot/\n");
  git(root, ["add", ".gitignore"]);
  git(root, ["-c", "user.name=Autopilot Test", "-c", "user.email=autopilot@example.invalid", "commit", "-qm", "ignore inputs"]);
  assert.equal(git(root, ["status", "--porcelain=v1"]), "");
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-untracked-input-"));
  const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.equal(envelope(result).error.code, "input-not-head-blob");
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("preflight rejects allowed symlinks that escape or resolve to protected paths", async () => {
  for (const targetKind of ["escape", "protected", "root"]) {
    const external = await mkdtemp(join(tmpdir(), "sdw-autopilot-link-target-"));
    const { root } = await fixture({
      ready: true,
      mutateTask(task) { task.allowedPaths[0] = "linked-plan"; },
    });
    const target = targetKind === "escape"
      ? external
      : targetKind === "protected" ? "autopilot/project.json" : ".";
    await symlink(target, join(root, "linked-plan"));
    git(root, ["add", "linked-plan"]);
    git(root, ["-c", "user.name=Autopilot Test", "-c", "user.email=autopilot@example.invalid", "commit", "-qm", "allowed symlink"]);
    const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-link-output-"));
    const result = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
    assert.equal(result.status, 1);
    assert.equal(
      envelope(result).error.code,
      targetKind === "escape" ? "unsafe-allowed-path" : "resolved-protected-path",
    );
    assert.equal(existsSync(join(output, "receipt.json")), false);
  }
});

test("existing receipt requires force and force atomically replaces it", async () => {
  const { root } = await fixture({ ready: true });
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-force-"));
  assert.equal(run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]).status, 0);
  const blocked = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output]);
  assert.equal(blocked.status, 1);
  assert.equal(envelope(blocked).error.code, "receipt-exists");
  const forced = run(["preflight", "SDW-AUTO-001", "--root", root, "--output", output, "--force"]);
  assert.equal(forced.status, 0, forced.stdout);
  assert.equal(JSON.parse(readFileSync(join(output, "receipt.json"), "utf8")).state, "preflight-passed");
});

test("concurrent non-force preflights install exactly one receipt", async () => {
  const { root } = await fixture({ ready: true });
  const output = await mkdtemp(join(tmpdir(), "sdw-autopilot-race-"));
  const args = ["preflight", "SDW-AUTO-001", "--root", root, "--output", output];
  const results = await Promise.all([runAsync(args), runAsync(args)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
  const failed = results.find((result) => result.status === 1);
  assert.equal(envelope(failed).error.code, "receipt-exists");
  assert.equal(JSON.parse(readFileSync(join(output, "receipt.json"), "utf8")).state, "preflight-passed");
});

test("usage failures are JSON envelopes with exit code 2", () => {
  for (const args of [
    [],
    ["inspect"],
    ["inspect", "SDW-AUTO-001", "--unknown"],
    ["inspect", "SDW-AUTO-001", "--root"],
    ["preflight", "SDW-AUTO-001"],
    ["review-reject", "SDW-AUTO-001", "--reason", "free-form"],
    ["review-reject", "SDW-AUTO-001", "--unknown"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}`);
    assert.equal(envelope(result).ok, false);
  }
});

test("evidence commands accept only their exact required option sets", () => {
  for (const [args, operation] of [
    [["export-closed", "SDW-AUTO-001"], "export-closed"],
    [["export-closed", "SDW-AUTO-001", "--root", ".", "--run", "00000000-0000-4000-8000-000000000000"], "export-closed"],
    [["export-closed", "SDW-AUTO-001", "--root", ".", "--run", "00000000-0000-4000-8000-000000000000", "--output", "bundle.json", "--force"], "export-closed"],
    [["verify-export", "SDW-AUTO-001"], "verify-export"],
    [["verify-export", "SDW-AUTO-001", "--root", "."], "verify-export"],
    [["verify-export", "SDW-AUTO-001", "--input", "bundle.json", "--output", "other.json"], "verify-export"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}`);
    const parsed = envelope(result);
    assert.equal(parsed.operation, operation);
    assert.equal(parsed.ok, false);
  }
});

test("unknown operation never reflects an absolute path", () => {
  const absoluteOperation = join(sourceRoot, "private-operation");
  const result = run([absoluteOperation]);
  assert.equal(result.status, 2);
  const parsed = envelope(result);
  assert.equal(parsed.operation, "unknown");
  assert.equal(parsed.state, "blocked");
  assert.doesNotMatch(result.stdout, new RegExp(absoluteOperation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
