import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import {
  access,
  chmod,
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCodexCandidateProducerForTesting,
  produceCodexCandidate,
} from "../src/autopilot-codex-producer.js";
import {
  canonicalSha256,
  codexProducerPrompt,
  CODEX_PRODUCER_PROMPT_CONTRACT_V1,
  CODEX_PRODUCER_PROMPT_CONTRACT_V2,
  validateProjectConfig,
} from "../src/autopilot-spec.js";
import { VERSION } from "../src/version.js";

const CLI_VERSION = "9.9.9";
const CLI_VERSION_OUTPUT = `codex-cli ${CLI_VERSION}`;
const originalPath = process.env.PATH;
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const workerCli = join(sourceRoot, "scripts/autopilot-worker.mjs");
const projectTemplate = JSON.parse(await readFile(join(sourceRoot, "autopilot/project.json"), "utf8"));
const autopilotDocs = await readFile(join(sourceRoot, "docs/autopilot.md"), "utf8");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function git(root, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: options.bytes ? null : "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "maintenance.auto",
      GIT_CONFIG_VALUE_1: "false",
    },
  });
  assert.equal(result.status, 0, result.stderr?.toString() || result.stdout?.toString());
  return result.stdout;
}

async function treeSnapshot(root, relative = "") {
  const records = [];
  for (const entry of (await readdir(join(root, relative), { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) records.push(...await treeSnapshot(root, child));
    else if (entry.isFile()) {
      const bytes = await readFile(join(root, child));
      records.push({ path: child, bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  return records;
}

function fakeCodexSource(behavior) {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const behavior = ${JSON.stringify(behavior)};
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  process.stdout.write((behavior.kind === "bad-version" ? "codex-cli 0.0.0" : ${JSON.stringify(CLI_VERSION_OUTPUT)}) + "\\n");
  process.exit(0);
}
const expected = ["-a", "never", "exec", "--ephemeral", "--ignore-user-config", "--strict-config", "--sandbox", "workspace-write", "--json", "-c", "sandbox_workspace_write.network_access=false", "-C"];
if (expected.some((value, index) => args[index] !== value) || args.at(-1) !== "-") process.exit(42);
if (process.env.OPENAI_API_KEY || process.env.GITHUB_TOKEN || process.env.GIT_DIR) process.exit(43);
const root = args[expected.length];
if (!process.env.TMPDIR || process.env.TMP !== process.env.TMPDIR || process.env.TEMP !== process.env.TMPDIR
  || path.dirname(process.env.TMPDIR) !== path.dirname(root)) process.exit(45);
fs.writeFileSync(path.join(process.env.TMPDIR, "agent-temp-sentinel"), "private-temp-write");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  if (!prompt.includes("secret-objective-only-for-prompt")) process.exit(44);
  if (behavior.kind === "nonzero") process.exit(7);
  if (behavior.kind === "timeout") { setInterval(() => {}, 1000); return; }
  if (behavior.kind === "overflow") { process.stdout.write("x".repeat(8192)); return; }
  if (behavior.kind === "bad-jsonl") { process.stdout.write("{bad json\\n"); return; }
  if (behavior.kind === "symlink") {
    fs.rmSync(path.join(root, "src/work.js"), { force: true });
    fs.symlinkSync("../outside.js", path.join(root, "src/work.js"));
  } else if (behavior.kind === "out-of-scope") {
    fs.writeFileSync(path.join(root, "outside.js"), "export const outside = true;\\n");
  } else if (behavior.kind === "ignored") {
    fs.writeFileSync(path.join(root, "src/ignored.js"), "export const ignored = true;\\n");
  } else if (behavior.kind === "ancestor-symlink") {
    const external = path.join(root, "..", "ancestor-sensitive");
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, "work.js"), "ancestor-sensitive-secret\\n");
    const ancestor = path.join(root, behavior.ancestorPath || "src");
    fs.rmSync(ancestor, { recursive: true, force: true });
    fs.symlinkSync(external, ancestor, "dir");
  } else if (behavior.kind === "hardlink") {
    const sensitive = path.join(root, "..", "hardlink-sensitive.txt");
    fs.writeFileSync(sensitive, "hardlink-sensitive-secret\\n");
    fs.rmSync(path.join(root, "src/work.js"), { force: true });
    fs.linkSync(sensitive, path.join(root, "src/work.js"));
  } else if (behavior.kind === "new-file") {
    fs.mkdirSync(path.join(root, "src/new"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/new/nested.js"), "export const nested = true;\\n");
  } else {
    fs.writeFileSync(path.join(root, "src/work.js"), "export const value = 2;\\n");
  }
  if (behavior.kind === "background-writer") {
    const code = "setTimeout(() => require('fs').writeFileSync(" + JSON.stringify(behavior.sentinel) + ", 'late-background-write'), 400)";
    childProcess.spawn(process.execPath, ["-e", code], { stdio: "ignore" }).unref();
  }
  if (behavior.tamperGit) {
    fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), "malicious-untrusted-config\\n");
    fs.writeFileSync(path.join(root, ".git", "hooks", "post-index-change"), "malicious-hook\\n");
  }
  process.stderr.write("raw-stderr-secret\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", secret: "raw-event-secret" }) + "\\n");
});
`;
}

async function fixture(behavior = { kind: "happy", tamperGit: true }, policy = {}) {
  const parent = await mkdtemp(join(tmpdir(), "sdw-codex-producer-test-"));
  const root = join(parent, "source");
  const bin = join(parent, "bin");
  const workPath = policy.workPath ?? "src/work.js";
  await mkdir(join(root, "autopilot/tasks"), { recursive: true });
  await mkdir(join(root, workPath, ".."), { recursive: true });
  await mkdir(bin);
  const project = structuredClone(projectTemplate);
  project.hardLimits = {
    maxMinutes: 10,
    maxChangedFiles: 4,
    maxVerificationAttempts: 1,
    maxPatchBytes: 64 * 1024,
  };
  project.requiredStopConditions = ["budget-exhausted"];
  project.checks = [{
    id: "syntax-check",
    kind: "allowed-js-syntax-v1",
    timeoutMs: 15000,
  }];
  project.producer = {
    id: "codex-exec-v1",
    cliVersion: CLI_VERSION,
    executableSha256: "0".repeat(64),
    maxSeconds: policy.maxSeconds ?? 5,
    maxOutputBytes: policy.maxOutputBytes ?? 4096,
    promptContract: CODEX_PRODUCER_PROMPT_CONTRACT_V2,
  };
  const task = {
    schemaVersion: "system-design-workbench.autopilot-task.v1",
    id: "SDW-AUTO-900",
    status: "DRAFT",
    execution: { kind: "codex-patch-intent-v1", patchSha256: null, patchBytes: null },
    objective: "secret-objective-only-for-prompt",
    problemEvidence: ["committed evidence"],
    allowedPaths: policy.allowedPaths ?? [workPath],
    forbiddenPaths: ["forbidden"],
    baselineChecks: ["syntax-check"],
    acceptanceChecks: ["syntax-check"],
    budget: {
      maxMinutes: 10,
      maxChangedFiles: policy.maxChangedFiles ?? 1,
      maxVerificationAttempts: 1,
    },
    authority: {
      write: true,
      invokeAgent: true,
      applyPatch: false,
      commit: false,
      push: false,
      release: false,
      network: true,
    },
    externalOutcome: "reviewed candidate",
    stopConditions: ["budget-exhausted"],
    requiresChanges: true,
  };
  const effectiveBehavior = {
    ...behavior,
    ...(behavior.kind === "background-writer"
      ? { sentinel: join(parent, "background-sentinel") }
      : {}),
    ...(behavior.kind === "ancestor-symlink"
      ? { ancestorPath: workPath.split("/").slice(0, -1).join("/") }
      : {}),
  };
  const codexSource = fakeCodexSource(effectiveBehavior);
  project.producer.executableSha256 = policy.executableSha256 ?? sha256(codexSource);
  await writeFile(join(root, ".gitignore"), ".autopilot/\nsrc/ignored.js\n");
  await writeFile(join(root, workPath), "export const value = 1;\n");
  const projectBytes = Buffer.from(`${JSON.stringify(project, null, 2)}\n`);
  const taskBytes = Buffer.from(`${JSON.stringify(task, null, 2)}\n`);
  await writeFile(join(root, "autopilot/project.json"), projectBytes);
  await writeFile(join(root, "autopilot/tasks/SDW-AUTO-900.json"), taskBytes);
  const codexPath = join(bin, "codex");
  await writeFile(codexPath, codexSource, { mode: 0o700 });
  await chmod(codexPath, 0o700);
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, [
    "-c", "user.name=Codex Producer Test",
    "-c", "user.email=producer@example.invalid",
    "commit", "-qm", "base",
  ]);
  const loaded = {
    root: await realpath(root),
    project,
    projectHash: canonicalSha256(project),
    task,
    taskHash: canonicalSha256(task),
    inputs: {
      project: { path: "autopilot/project.json", fileSha256: sha256(projectBytes) },
      task: { path: "autopilot/tasks/SDW-AUTO-900.json", fileSha256: sha256(taskBytes) },
    },
  };
  return { parent, root, bin, loaded, task, project, codexPath };
}

async function withFakePath(state, action) {
  const priorPath = process.env.PATH;
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.PATH = `${state.bin}:${originalPath}`;
  process.env.OPENAI_API_KEY = "must-not-reach-codex";
  try {
    return await action();
  } finally {
    process.env.PATH = priorPath;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
  }
}

function injectedProducer() {
  return createCodexCandidateProducerForTesting({
    spawn: (command, args, options) => nodeSpawn(command, args, options),
  });
}

function prepareRecorder(state, capture, options = {}) {
  return async ({ root, taskId, patchPath, producerEvidence }) => {
    capture.root = root;
    capture.taskId = taskId;
    capture.patchPath = patchPath;
    capture.evidence = producerEvidence;
    capture.patch = await readFile(patchPath);
    const checked = spawnSync("git", ["apply", "--check", patchPath], { cwd: state.root, encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
    if (options.runtimeDrift) {
      await mkdir(join(state.root, ".autopilot"), { recursive: true });
      await writeFile(join(state.root, ".autopilot/drift"), "unexpected runtime write\n");
    }
    return {
      readyTask: {
        ...structuredClone(state.task),
        status: "READY",
        execution: {
          kind: "prepared-bound-patch-v1",
          patchSha256: producerEvidence.patchSha256,
          patchBytes: producerEvidence.patchBytes,
        },
      },
      receipt: { ok: true },
    };
  };
}

test("documented worker examples keep manual and Codex intents distinct", () => {
  assert.match(autopilotDocs, /prepare <manual-intent-id> --root/);
  assert.match(autopilotDocs, /produce-codex <codex-intent-id> --root/);
  assert.doesNotMatch(autopilotDocs, /prepare <codex-intent-id> --root/);
  assert.doesNotMatch(autopilotDocs, /produce-codex SDW-AUTO-\d{3} --root/);
  assert.doesNotMatch(autopilotDocs, /控制面文件当前尚未提交/);
});

test("legacy producer configs retain the byte-identical v1 prompt contract", () => {
  const project = { producer: { id: "codex-exec-v1" }, checks: [] };
  const task = { id: "SDW-AUTO-900", baselineChecks: [], acceptanceChecks: [] };
  const prompt = codexProducerPrompt(project, task, "0".repeat(64));
  assert.equal(
    sha256(prompt),
    "cc2cf29e760e4fec789821f9aaf62c7141f25a77ff7b20041c674a4106ccf228",
  );
  const decoded = JSON.parse(prompt);
  assert.equal(decoded.contractVersion, CODEX_PRODUCER_PROMPT_CONTRACT_V1);
  assert.equal(
    decoded.instruction,
    "Modify only the declared allowed paths. Produce the requested candidate in this worktree. Do not commit, push, access network resources, or modify Git metadata.",
  );

  const legacyConfig = structuredClone(projectTemplate);
  delete legacyConfig.producer.promptContract;
  const validated = validateProjectConfig(legacyConfig);
  assert.equal(validated.valid, true, JSON.stringify(validated.errors));
  assert.equal(Object.hasOwn(validated.project.producer, "promptContract"), false);
});

test("v2 producer prompt requires declared final gates and candidate cleanup", () => {
  const decoded = JSON.parse(codexProducerPrompt(
    projectTemplate,
    {
      id: "SDW-AUTO-900",
      baselineChecks: ["syntax-check"],
      acceptanceChecks: ["project-check"],
    },
    "1".repeat(64),
  ));
  assert.equal(decoded.contractVersion, CODEX_PRODUCER_PROMPT_CONTRACT_V2);
  assert.match(decoded.instruction, /Before editing, run every unique check recipe referenced by task\.baselineChecks/);
  assert.match(decoded.instruction, /Before finishing, run every unique check recipe referenced by task\.baselineChecks or task\.acceptanceChecks/);
  assert.match(decoded.instruction, /Remove ignored, cache, coverage, build, and temporary artifacts/);

  const invalidConfig = structuredClone(projectTemplate);
  invalidConfig.producer.promptContract = "system-design-workbench.codex-producer-prompt.v999";
  const invalid = validateProjectConfig(invalidConfig);
  assert.equal(invalid.valid, false);
  assert.equal(
    invalid.errors.some((item) => item.code === "invalid-producer-prompt-contract"),
    true,
  );
  assert.throws(
    () => codexProducerPrompt(invalidConfig, decoded.task, "2".repeat(64)),
    /unsupported Codex producer prompt contract/,
  );
});

test("happy fake Codex yields a sanitized stdout-only candidate without source writes", async () => {
  const state = await fixture();
  const objectBefore = await treeSnapshot(join(state.root, ".git/objects"));
  const sourceBefore = await readFile(join(state.root, "src/work.js"));
  const statusBefore = git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const capture = {};
  try {
    const result = await withFakePath(state, () => injectedProducer()(
      state.root,
      state.loaded,
      state.task.id,
      prepareRecorder(state, capture),
    ));
    assert.equal(result.state, "CANDIDATE_PRODUCED_NOT_AUTHORIZED");
    assert.equal(result.operation, "produce-codex");
    assert.equal(result.toolVersion, VERSION);
    assert.equal(result.readyTask.status, "READY");
    assert.equal(Buffer.from(result.patchBase64, "base64").equals(capture.patch), true);
    assert.deepEqual(result.claims, {
      repositoryWrites: false,
      runtimeWrites: false,
      taskInstalled: false,
      patchApplied: false,
      committed: false,
      pushed: false,
    });
    assert.deepEqual(Object.keys(result.producerReceipt), [
      "schemaVersion", "id", "cliVersion", "executableSha256", "argvLabel", "sourceBindingSha256", "promptSha256",
      "exitCode", "signal", "timedOut", "outputLimitExceeded", "durationMs", "stdout", "stderr",
      "events", "patchSha256", "patchBytes", "candidateSnapshotSha256",
    ]);
    assert.deepEqual(result.producerReceipt.events, {
      lineCount: 1,
      turnCompletedCount: 1,
      errorCount: 0,
    });
    assert.equal(result.producerReceipt.argvLabel, "codex exec fixed-contract-v1");
    assert.equal(result.producerReceipt.executableSha256, sha256(await readFile(state.codexPath)));
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(JSON.stringify(result.producerReceipt), /secret-objective-only-for-prompt|raw-event-secret|raw-stderr-secret/);
    assert.doesNotMatch(serialized, /raw-event-secret|raw-stderr-secret/);
    assert.doesNotMatch(serialized, new RegExp(state.parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    await assert.rejects(access(capture.patchPath), { code: "ENOENT" });
    assert.equal((await readFile(join(state.root, "src/work.js"))).equals(sourceBefore), true);
    assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), statusBefore);
    assert.deepEqual(await treeSnapshot(join(state.root, ".git/objects")), objectBefore);
    await assert.rejects(access(join(state.root, ".autopilot")), { code: "ENOENT" });
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("worker CLI reloads committed authority and returns the real prepared TaskSpec", async () => {
  const state = await fixture();
  const sourceHead = git(state.root, ["rev-parse", "HEAD"]).trim();
  const sourceBefore = await readFile(join(state.root, "src/work.js"));
  try {
    const result = spawnSync(process.execPath, [
      workerCli,
      "produce-codex",
      state.task.id,
      "--root",
      state.root,
    ], {
      cwd: sourceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${state.bin}:${originalPath}`,
        OPENAI_API_KEY: "must-not-reach-codex",
      },
    });
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assert.equal(result.stderr, "");
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.operation, "produce-codex");
    assert.equal(envelope.state, "CANDIDATE_PRODUCED_NOT_AUTHORIZED");
    assert.equal(envelope.readyTask.status, "READY");
    assert.equal(envelope.readyTask.execution.kind, "prepared-bound-patch-v1");
    assert.equal(envelope.readyTask.execution.preparation.sourceHead, sourceHead);
    assert.deepEqual(
      envelope.readyTask.execution.preparation.producer,
      envelope.producerReceipt,
    );
    assert.equal(envelope.readyTask.authority.invokeAgent, false);
    assert.equal(envelope.readyTask.authority.applyPatch, true);
    assert.equal(envelope.readyTask.authority.network, false);
    assert.match(
      Buffer.from(envelope.patchBase64, "base64").toString("utf8"),
      /export const value = 2/,
    );
    assert.equal((await readFile(join(state.root, "src/work.js"))).equals(sourceBefore), true);
    assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    await assert.rejects(access(join(state.root, ".autopilot")), { code: "ENOENT" });
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("producer rejects the wrong intent kind or authority before spawning", async () => {
  for (const mutate of [
    (task) => { task.execution.kind = "external-worker-v1"; },
    (task) => { task.authority.invokeAgent = false; },
    (task) => { task.authority.network = false; },
    (task) => { task.authority.applyPatch = true; },
  ]) {
    const state = await fixture();
    mutate(state.loaded.task);
    let spawns = 0;
    const producer = createCodexCandidateProducerForTesting({
      spawn() { spawns += 1; throw new Error("must not spawn"); },
    });
    try {
      await assert.rejects(
        producer(state.root, state.loaded, state.task.id, async () => ({})),
        (error) => error.code === "codex-patch-intent-required",
      );
      assert.equal(spawns, 0);
    } finally {
      await rm(state.parent, { recursive: true, force: true });
    }
  }
});

test("nonzero, timeout, overflow, and malformed JSONL fail closed", async () => {
  for (const item of [
    { behavior: { kind: "bad-version" }, expected: "codex-version-mismatch" },
    {
      behavior: { kind: "happy" },
      policy: { executableSha256: "0".repeat(64) },
      expected: "codex-executable-mismatch",
    },
    { behavior: { kind: "nonzero" }, expected: "codex-exec-failed" },
    { behavior: { kind: "timeout" }, policy: { maxSeconds: 1 }, expected: "codex-exec-failed" },
    { behavior: { kind: "overflow" }, policy: { maxOutputBytes: 128 }, expected: "codex-exec-failed" },
    { behavior: { kind: "bad-jsonl" }, expected: "codex-jsonl-invalid" },
  ]) {
    const state = await fixture(item.behavior, item.policy);
    try {
      await assert.rejects(
        withFakePath(state, () => injectedProducer()(
          state.root,
          state.loaded,
          state.task.id,
          async () => { throw new Error("prepare must not run"); },
        )),
        (error) => error.code === item.expected,
      );
      assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    } finally {
      await rm(state.parent, { recursive: true, force: true });
    }
  }
});

test("trusted audit rejects symlink and out-of-scope candidates", async () => {
  for (const item of [
    { kind: "symlink", expected: "candidate-mode-invalid" },
    { kind: "out-of-scope", expected: "out-of-scope-change" },
    { kind: "ignored", expected: "candidate-ignored-path" },
  ]) {
    const state = await fixture({ kind: item.kind });
    try {
      await assert.rejects(
        withFakePath(state, () => injectedProducer()(
          state.root,
          state.loaded,
          state.task.id,
          async () => { throw new Error("prepare must not run"); },
        )),
        (error) => error.code === item.expected,
      );
      assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    } finally {
      await rm(state.parent, { recursive: true, force: true });
    }
  }
});

test("post-prepare source runtime drift is detected and temp artifacts are removed", async () => {
  const state = await fixture();
  const capture = {};
  try {
    await assert.rejects(
      withFakePath(state, () => injectedProducer()(
        state.root,
        state.loaded,
        state.task.id,
        prepareRecorder(state, capture, { runtimeDrift: true }),
      )),
      (error) => error.code === "source-drift",
    );
    await assert.rejects(access(capture.patchPath), { code: "ENOENT" });
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("ancestor symlink and hardlink candidates cannot feed external bytes to trusted Git", async (t) => {
  const ancestorState = await fixture(
    { kind: "ancestor-symlink" },
    { workPath: "product/work.js", allowedPaths: ["product"], maxChangedFiles: 3 },
  );
  const cases = [{ kind: "ancestor-symlink", expected: "candidate-mode-invalid", state: ancestorState }];
  const hardlinkState = await fixture({ kind: "hardlink" });
  const probeSource = join(hardlinkState.parent, "hardlink-probe-source");
  const probeTarget = join(hardlinkState.parent, "hardlink-probe-target");
  await writeFile(probeSource, "probe\n");
  try {
    await link(probeSource, probeTarget);
    cases.push({ kind: "hardlink", expected: "candidate-hardlink", state: hardlinkState });
  } catch {
    await rm(hardlinkState.parent, { recursive: true, force: true });
    t.diagnostic("hardlink case skipped because the fixture filesystem does not support hard links");
  }
  for (const item of cases) {
    const state = item.state ?? await fixture({ kind: item.kind });
    let prepareCalls = 0;
    try {
      let capturedError;
      await assert.rejects(
        withFakePath(state, () => injectedProducer()(
          state.root,
          state.loaded,
          state.task.id,
          async () => { prepareCalls += 1; },
        )),
        (error) => {
          capturedError = error;
          return error.code === item.expected;
        },
      );
      assert.equal(prepareCalls, 0);
      assert.doesNotMatch(JSON.stringify({
        code: capturedError.code,
        message: capturedError.message,
      }), /ancestor-sensitive-secret|hardlink-sensitive-secret/);
      assert.equal(git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    } finally {
      await rm(state.parent, { recursive: true, force: true });
    }
  }
});

test("a safely missing allowed child can be created inside the isolated clone", async () => {
  const state = await fixture(
    { kind: "new-file" },
    { allowedPaths: ["src/new/nested.js"] },
  );
  const capture = {};
  try {
    const result = await withFakePath(state, () => injectedProducer()(
      state.root,
      state.loaded,
      state.task.id,
      prepareRecorder(state, capture),
    ));
    assert.equal(result.state, "CANDIDATE_PRODUCED_NOT_AUTHORIZED");
    assert.match(Buffer.from(result.patchBase64, "base64").toString("utf8"), /src\/new\/nested\.js/);
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("TMPDIR inside the source repository is rejected before producer temp writes", async () => {
  const state = await fixture();
  const before = (await readdir(state.root)).sort();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = state.root;
  let spawns = 0;
  const producer = createCodexCandidateProducerForTesting({
    spawn(command, args, options) {
      spawns += 1;
      return nodeSpawn(command, args, options);
    },
  });
  try {
    await assert.rejects(
      producer(state.root, state.loaded, state.task.id, async () => ({})),
      (error) => error.code === "unsafe-producer-temp-root",
    );
    assert.equal(spawns, 0);
    assert.deepEqual((await readdir(state.root)).sort(), before);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("Codex temp writes stay in the private producer root and are cleaned", async () => {
  const state = await fixture();
  const capture = {};
  let observedTemp = null;
  const callerTemp = process.env.TMPDIR ?? null;
  const producer = createCodexCandidateProducerForTesting({
    spawn(command, args, options) {
      if (args.includes("exec")) observedTemp = options.env.TMPDIR;
      return nodeSpawn(command, args, options);
    },
  });
  try {
    const result = await withFakePath(state, () => producer(
      state.root,
      state.loaded,
      state.task.id,
      prepareRecorder(state, capture),
    ));
    assert.equal(result.state, "CANDIDATE_PRODUCED_NOT_AUTHORIZED");
    assert.equal(typeof observedTemp, "string");
    assert.notEqual(observedTemp, callerTemp);
    await assert.rejects(access(observedTemp), { code: "ENOENT" });
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("successful Codex exit kills same-group delayed background writers", async () => {
  const state = await fixture({ kind: "background-writer" });
  const capture = {};
  const sentinel = join(state.parent, "background-sentinel");
  try {
    const result = await withFakePath(state, () => injectedProducer()(
      state.root,
      state.loaded,
      state.task.id,
      prepareRecorder(state, capture),
    ));
    assert.equal(result.state, "CANDIDATE_PRODUCED_NOT_AUTHORIZED");
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));
    await assert.rejects(access(sentinel), { code: "ENOENT" });
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("in-memory authority escalation is rejected before any injected spawn", async () => {
  const state = await fixture();
  const external = structuredClone(state.loaded.task);
  external.execution.kind = "external-worker-v1";
  external.authority.invokeAgent = false;
  external.authority.network = false;
  state.loaded.task = external;
  state.loaded.taskHash = canonicalSha256(external);
  state.loaded.task.execution.kind = "codex-patch-intent-v1";
  state.loaded.task.authority.invokeAgent = true;
  state.loaded.task.authority.network = true;
  let spawns = 0;
  const producer = createCodexCandidateProducerForTesting({
    spawn() { spawns += 1; throw new Error("must not spawn"); },
  });
  try {
    await assert.rejects(
      producer(state.root, state.loaded, state.task.id, async () => ({})),
      (error) => error.code === "loaded-binding-invalid",
    );
    assert.equal(spawns, 0);
  } finally {
    await rm(state.parent, { recursive: true, force: true });
  }
});

test("production facade loads current authority and has no loaded-object or dependency parameter", () => {
  assert.equal(produceCodexCandidate.length, 3);
});
