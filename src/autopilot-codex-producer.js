import { createHash } from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertCleanGitRepository,
  AutopilotError,
  bindInputsToHead,
  loadAutopilotTask,
  safeGitEnvironment,
  validateAllowedPathResolutions,
} from "./autopilot.js";
import {
  AUTOPILOT_RESULT_SCHEMA,
  canonicalSha256,
  CODEX_PRODUCER_ARGV_LABEL,
  CODEX_PRODUCER_ID,
  CODEX_PRODUCER_PROMPT_CONTRACT_V1,
  CODEX_PRODUCER_PROMPT_CONTRACT_V2,
  CODEX_PRODUCER_RECEIPT_SCHEMA,
  codexProducerPrompt,
  codexProducerSourceBindingSha256,
  isPortableRepositoryPath,
  parseJsonWithUniqueKeys,
  policyPathKey,
  policyPathsOverlap,
  validateCodexProducerReceipt,
} from "./autopilot-spec.js";
import { VERSION } from "./version.js";

const EXECUTABLE_MAX_BYTES = 128 * 1024 * 1024;
const SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;
const GIT_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const ABSOLUTE_MAX_SECONDS = 3_600;
const ABSOLUTE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function fail(code, message) {
  throw new AutopilotError(code, message);
}

function exactProducerPolicy(project) {
  const producer = project?.producer;
  const hasPromptContract = producer !== null && typeof producer === "object"
    && !Array.isArray(producer) && Object.hasOwn(producer, "promptContract");
  const expectedFields = hasPromptContract
    ? "cliVersion,executableSha256,id,maxOutputBytes,maxSeconds,promptContract"
    : "cliVersion,executableSha256,id,maxOutputBytes,maxSeconds";
  if (producer === null || typeof producer !== "object" || Array.isArray(producer)
    || Object.keys(producer).sort().join(",") !== expectedFields
    || producer.id !== CODEX_PRODUCER_ID
    || typeof producer.cliVersion !== "string" || producer.cliVersion.trim() !== producer.cliVersion
    || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(producer.cliVersion)
    || !/^[0-9a-f]{64}$/.test(producer.executableSha256 ?? "")
    || !Number.isInteger(producer.maxSeconds) || producer.maxSeconds < 1
    || producer.maxSeconds > ABSOLUTE_MAX_SECONDS
    || !Number.isInteger(producer.maxOutputBytes) || producer.maxOutputBytes < 1
    || producer.maxOutputBytes > ABSOLUTE_MAX_OUTPUT_BYTES
    || (hasPromptContract
      && !new Set([
        CODEX_PRODUCER_PROMPT_CONTRACT_V1,
        CODEX_PRODUCER_PROMPT_CONTRACT_V2,
      ]).has(producer.promptContract))) {
    fail("producer-policy-invalid", "project producer policy is invalid");
  }
  return producer;
}

function assertCodexIntent(loaded, taskId) {
  const task = loaded?.task;
  if (loaded === null || typeof loaded !== "object"
    || task?.id !== taskId
    || task?.status !== "DRAFT"
    || task?.execution?.kind !== "codex-patch-intent-v1"
    || task?.authority?.invokeAgent !== true
    || task?.authority?.network !== true
    || task?.authority?.applyPatch !== false
    || task?.authority?.commit !== false
    || task?.authority?.push !== false
    || task?.authority?.release !== false) {
    fail("codex-patch-intent-required", "producer requires an authorized DRAFT codex patch intent");
  }
  exactProducerPolicy(loaded.project);
}

function codexEnvironment(privateTemp) {
  const environment = {};
  for (const name of [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "HOME",
    "CODEX_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return {
    ...environment,
    TMPDIR: privateTemp,
    TMP: privateTemp,
    TEMP: privateTemp,
    LC_ALL: "C",
    NO_COLOR: "1",
  };
}

function producerGitEnvironment() {
  return {
    ...safeGitEnvironment(),
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: NULL_DEVICE,
    GIT_CONFIG_KEY_2: "gc.auto",
    GIT_CONFIG_VALUE_2: "0",
    GIT_CONFIG_KEY_3: "maintenance.auto",
    GIT_CONFIG_VALUE_3: "false",
  };
}

function terminateProcessGroup(child, signal) {
  try {
    if (Number.isInteger(child.pid) && child.pid > 0) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* process already exited */ }
  }
}

function createCommandRunner(dependencies) {
  return function runCommand(executable, args, options = {}) {
    return new Promise((resolveCommand, rejectCommand) => {
      let child;
      try {
        child = dependencies.spawn(executable, args, {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          detached: true,
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
      } catch {
        rejectCommand(new AutopilotError("process-spawn-failed", "fixed subprocess could not be started"));
        return;
      }
      const started = dependencies.now();
      const maximum = options.maxOutputBytes;
      const stdout = [];
      const stderr = [];
      let captured = 0;
      let timedOut = false;
      let outputLimitExceeded = false;
      let settled = false;
      let hardKillTimer = null;

      function stop(signal = "SIGTERM") {
        terminateProcessGroup(child, signal);
        if (signal === "SIGTERM" && hardKillTimer === null) {
          hardKillTimer = dependencies.setTimeout(() => terminateProcessGroup(child, "SIGKILL"), 250);
        }
      }

      function capture(target, chunk) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = Math.max(0, maximum + 1 - captured);
        if (remaining > 0) target.push(bytes.subarray(0, remaining));
        captured += bytes.length;
        if (captured > maximum && !outputLimitExceeded) {
          outputLimitExceeded = true;
          stop();
        }
      }

      child.stdout?.on("data", (chunk) => capture(stdout, chunk));
      child.stderr?.on("data", (chunk) => capture(stderr, chunk));
      child.once("error", () => {
        if (settled) return;
        settled = true;
        dependencies.clearTimeout(timeoutTimer);
        if (hardKillTimer !== null) dependencies.clearTimeout(hardKillTimer);
        rejectCommand(new AutopilotError("process-spawn-failed", "fixed subprocess failed before completion"));
      });
      child.once("close", (exitCode, signal) => {
        if (settled) return;
        settled = true;
        dependencies.clearTimeout(timeoutTimer);
        if (hardKillTimer !== null) dependencies.clearTimeout(hardKillTimer);
        terminateProcessGroup(child, "SIGKILL");
        resolveCommand({
          exitCode: Number.isInteger(exitCode) ? exitCode : null,
          signal: signal ?? null,
          timedOut,
          outputLimitExceeded,
          durationMs: Math.max(0, Math.trunc(dependencies.now() - started)),
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        });
      });

      const timeoutTimer = dependencies.setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs);
      if (options.input !== undefined) child.stdin.end(options.input);
    });
  };
}

async function checkedCommand(runCommand, executable, args, options, code) {
  const result = await runCommand(executable, args, options);
  if (result.exitCode !== 0 || result.signal !== null || result.timedOut || result.outputLimitExceeded) {
    fail(code, "fixed subprocess failed closed");
  }
  return result;
}

async function resolveExecutable(name, environment) {
  const directories = String(environment.PATH ?? "").split(delimiter).filter(Boolean);
  const suffixes = process.platform === "win32"
    ? String(environment.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = join(directory, `${name}${suffix}`);
      try {
        await access(candidate, fsConstants.X_OK);
        const resolved = await realpath(candidate);
        const details = await lstat(resolved);
        if (details.isFile() && !details.isSymbolicLink()) return resolved;
      } catch {
        // Continue searching PATH without reflecting candidate paths.
      }
    }
  }
  fail("codex-not-found", "the fixed Codex executable is unavailable");
}

async function stableFileHash(path, maximum, code) {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) fail(code, "bounded file inspection failed");
    const hash = createHash("sha256");
    let bytes = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximum + 1 - bytes));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > maximum) fail(code, "bounded file inspection failed");
      hash.update(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode
      || before.size !== after.size || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs || BigInt(bytes) !== after.size) {
      fail(code, "file changed while it was inspected");
    }
    return { bytes, sha256: hash.digest("hex") };
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    fail(code, "bounded file inspection failed");
  } finally {
    await handle?.close();
  }
}

async function snapshotRuntimeTree(path) {
  let totalBytes = 0;
  const records = [];
  async function walk(current, portable) {
    let details;
    try {
      details = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT" && portable === "") {
        records.push({ path: "", type: "absent" });
        return;
      }
      throw error;
    }
    if (details.isSymbolicLink()) {
      records.push({ path: portable, type: "symlink", targetSha256: sha256(await readlink(current)) });
      return;
    }
    if (details.isDirectory()) {
      records.push({ path: portable, type: "directory", mode: details.mode & 0o777 });
      for (const entry of (await readdir(current)).sort()) {
        await walk(join(current, entry), portable === "" ? entry : `${portable}/${entry}`);
      }
      return;
    }
    if (details.isFile()) {
      totalBytes += details.size;
      if (totalBytes > SNAPSHOT_MAX_BYTES) fail("runtime-snapshot-too-large", "runtime tree exceeds snapshot bounds");
      const digest = await stableFileHash(current, SNAPSHOT_MAX_BYTES, "runtime-snapshot-failed");
      records.push({ path: portable, type: "file", mode: details.mode & 0o777, ...digest });
      return;
    }
    records.push({ path: portable, type: "special", mode: details.mode });
  }
  await walk(path, "");
  return sha256(stableStringify(records));
}

function nulFields(buffer, code = "git-output-invalid") {
  const fields = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      fields.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start !== buffer.length) fail(code, "Git returned malformed NUL-delimited output");
  return fields;
}

function decodePortablePath(bytes) {
  let path;
  try {
    path = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("candidate-path-invalid", "candidate contains a non-UTF-8 path");
  }
  if (!isPortableRepositoryPath(path)) fail("candidate-path-invalid", "candidate contains an unsafe path");
  return path;
}

function pathAllowed(task, project, path) {
  if (project.protectedPaths.some((candidate) => policyPathsOverlap(path, candidate))) {
    fail("protected-path-change", "candidate changes a protected path");
  }
  if (task.forbiddenPaths.some((candidate) => policyPathsOverlap(path, candidate))) {
    fail("forbidden-path-change", "candidate changes a forbidden path");
  }
  const identity = policyPathKey(path);
  if (!task.allowedPaths.some((candidate) => {
    const allowed = policyPathKey(candidate);
    return identity === allowed || identity.startsWith(`${allowed}/`);
  })) fail("out-of-scope-change", "candidate changes a path outside allowedPaths");
}

async function gitResult(runCommand, root, args, options = {}) {
  return runCommand("git", args, {
    cwd: root,
    env: producerGitEnvironment(),
    input: options.input,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? GIT_OUTPUT_MAX_BYTES,
  });
}

async function checkedGit(runCommand, root, args, code, options = {}) {
  const result = await gitResult(runCommand, root, args, options);
  if (result.exitCode !== 0 || result.signal !== null || result.timedOut || result.outputLimitExceeded) {
    fail(code, "fixed Git operation failed closed");
  }
  return result;
}

async function changedPaths(runCommand, root, task, project) {
  const ignored = await checkedGit(runCommand, root, [
    "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
  ], "candidate-status-failed");
  if (nulFields(ignored.stdout).length > 0) {
    fail("candidate-ignored-path", "candidate created an ignored path");
  }
  const result = await checkedGit(runCommand, root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
    "--no-renames",
  ], "candidate-status-failed");
  const changes = [];
  const identities = new Set();
  for (const record of nulFields(result.stdout)) {
    if (record.length < 4 || record[2] !== 0x20) fail("candidate-status-invalid", "candidate Git status is malformed");
    const status = record.subarray(0, 2).toString("ascii");
    if (status.includes("U") || status === "!!") fail("candidate-status-invalid", "candidate Git status is not auditable");
    const path = decodePortablePath(record.subarray(3));
    const identity = policyPathKey(path);
    if (identities.has(identity)) fail("path-alias-collision", "candidate contains path aliases");
    identities.add(identity);
    pathAllowed(task, project, path);
    changes.push({ path, status });
  }
  if (changes.length > task.budget.maxChangedFiles) {
    fail("changed-file-budget-exceeded", "candidate exceeds maxChangedFiles");
  }
  return changes.sort((left, right) => left.path.localeCompare(right.path));
}

async function treeMode(runCommand, root, sourceHead, path) {
  const result = await checkedGit(runCommand, root, [
    "--literal-pathspecs", "ls-tree", "-z", sourceHead, "--", path,
  ], "candidate-mode-check-failed");
  const records = nulFields(result.stdout);
  if (records.length > 1) fail("candidate-mode-invalid", "candidate tree mode is ambiguous");
  return records.length === 0 ? null : records[0].subarray(0, 6).toString("ascii");
}

async function indexMode(runCommand, root, path) {
  const result = await checkedGit(runCommand, root, [
    "--literal-pathspecs", "ls-files", "--stage", "-z", "--", path,
  ], "candidate-mode-check-failed");
  const records = nulFields(result.stdout);
  if (records.length > 1) fail("candidate-mode-invalid", "candidate index mode is ambiguous");
  return records.length === 0 ? null : records[0].subarray(0, 6).toString("ascii");
}

async function validateChangedPath(root, runCommand, sourceHead, change, checkIndex) {
  const oldMode = await treeMode(runCommand, root, sourceHead, change.path);
  if (oldMode !== null && !new Set(["100644", "100755"]).has(oldMode)) {
    fail("candidate-mode-invalid", "candidate may change only regular blobs");
  }
  let details = null;
  let current = root;
  let nearestExistingParent = root;
  const segments = change.path.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    try {
      const currentDetails = await lstat(current);
      if (currentDetails.isSymbolicLink()
        || (index < segments.length - 1 && !currentDetails.isDirectory())) {
        fail("candidate-mode-invalid", "candidate path ancestors must be ordinary directories");
      }
      if (index < segments.length - 1) nearestExistingParent = current;
      if (index === segments.length - 1) details = currentDetails;
    } catch (error) {
      if (error instanceof AutopilotError) throw error;
      if (error.code !== "ENOENT") fail("candidate-path-invalid", "candidate path could not be inspected");
      if (index < segments.length - 1) {
        fail("candidate-path-invalid", "candidate path ancestor is missing");
      }
    }
  }
  if (details !== null && (!details.isFile() || details.isSymbolicLink())) {
    fail("candidate-mode-invalid", "changed nondeleted paths must be regular files");
  }
  if (details !== null && details.nlink !== 1) {
    fail("candidate-hardlink", "changed nondeleted paths must have exactly one hard link");
  }
  let resolvedParent;
  try {
    resolvedParent = await realpath(nearestExistingParent);
  } catch {
    fail("candidate-path-invalid", "candidate parent could not be resolved");
  }
  if (!isInside(root, resolvedParent)) {
    fail("candidate-path-invalid", "candidate parent resolves outside the clone");
  }
  if (checkIndex) {
    const newMode = await indexMode(runCommand, root, change.path);
    if (details === null ? newMode !== null : !new Set(["100644", "100755"]).has(newMode)) {
      fail("candidate-mode-invalid", "trusted index contains a non-regular candidate mode");
    }
  }
}

async function auditCandidate(runCommand, root, sourceHead, task, project, maximumPatchBytes) {
  const changes = await changedPaths(runCommand, root, task, project);
  if (changes.length === 0) fail("candidate-empty", "Codex produced no candidate changes");
  if (changes.some(({ status }) => status[0] === "?" || status[1] !== " ")) {
    fail("candidate-audit-race", "candidate worktree changed after trusted re-index");
  }
  for (const change of changes) await validateChangedPath(root, runCommand, sourceHead, change, true);
  const patch = await gitResult(runCommand, root, [
    "diff",
    "--cached",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    sourceHead,
    "--",
  ], { maxOutputBytes: maximumPatchBytes + 1 });
  if (patch.outputLimitExceeded || patch.stdout.length > maximumPatchBytes) {
    fail("patch-too-large", "candidate patch exceeds maxPatchBytes");
  }
  if (patch.exitCode !== 0 || patch.signal !== null || patch.timedOut) {
    fail("candidate-diff-failed", "candidate patch could not be exported");
  }
  if (patch.stdout.length === 0) fail("candidate-empty", "Codex produced an empty patch");
  const candidateChanges = changes.map(({ path, status }) => ({
    path,
    statuses: [`tracked:${status[0]}`],
  }));
  return {
    changes: candidateChanges,
    patch: patch.stdout,
    snapshot: sha256(Buffer.concat([patch.stdout, Buffer.from(JSON.stringify(candidateChanges))])),
  };
}

function parseCodexJsonl(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("codex-jsonl-invalid", "Codex JSONL output is not UTF-8");
  }
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  if (lines.length === 0 || lines.some((line) => line === "")) {
    fail("codex-jsonl-invalid", "Codex JSONL output contains an empty line");
  }
  let turnCompletedCount = 0;
  let errorCount = 0;
  for (const line of lines) {
    let event;
    try {
      event = parseJsonWithUniqueKeys(line);
    } catch {
      fail("codex-jsonl-invalid", "Codex JSONL output failed strict parsing");
    }
    if (event === null || typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string") {
      fail("codex-jsonl-invalid", "Codex JSONL event shape is invalid");
    }
    if (event.type === "turn.completed") turnCompletedCount += 1;
    if (event.type === "error" || event.type === "turn.failed") errorCount += 1;
  }
  if (turnCompletedCount !== 1 || errorCount !== 0) {
    fail("codex-turn-failed", "Codex did not produce exactly one successful completed turn");
  }
  return { lineCount: lines.length, turnCompletedCount, errorCount };
}

async function replaceUntrustedGitDirectory(agentClone, auditClone) {
  const cloneDetails = await lstat(agentClone);
  if (!cloneDetails.isDirectory() || cloneDetails.isSymbolicLink()) {
    fail("agent-clone-invalid", "agent clone root was replaced");
  }
  await rm(join(agentClone, ".git"), { recursive: true, force: true });
  await rename(join(auditClone, ".git"), join(agentClone, ".git"));
}

function sameJson(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function createProducer(dependencies) {
  const runCommand = createCommandRunner(dependencies);
  return async function produce(rootOption, loaded, taskId, prepare) {
    if (typeof prepare !== "function") fail("prepare-callback-required", "producer requires the fixed prepare callback");
    const root = await realpath(resolve(rootOption));
    if (loaded?.root !== root) fail("loaded-root-mismatch", "loaded task does not belong to source root");
    assertCodexIntent(loaded, taskId);
    const producer = exactProducerPolicy(loaded.project);
    if (canonicalSha256(loaded.project) !== loaded.projectHash
      || canonicalSha256(loaded.task) !== loaded.taskHash) {
      fail("loaded-binding-invalid", "loaded task hashes do not match validated inputs");
    }
    const sourceHead = await assertCleanGitRepository(root);
    const sourceBindings = bindInputsToHead(loaded, sourceHead);
    await validateAllowedPathResolutions(loaded);
    const projectBinding = { ...sourceBindings[0], canonicalSha256: loaded.projectHash };
    const taskBinding = { ...sourceBindings[1], canonicalSha256: loaded.taskHash };
    const sourceBindingSha256 = codexProducerSourceBindingSha256(
      sourceHead,
      projectBinding,
      taskBinding,
    );
    const sourceTaskHash = canonicalSha256(loaded.task);
    const sourceProjectHash = canonicalSha256(loaded.project);
    const runtimePath = join(root, loaded.project.runtimeDirectory);
    const runtimeBefore = await snapshotRuntimeTree(runtimePath);
    let temporaryBase;
    try {
      temporaryBase = await realpath(tmpdir());
    } catch {
      fail("unsafe-producer-temp-root", "producer temporary base is invalid");
    }
    if (isInside(root, temporaryBase)) {
      fail("unsafe-producer-temp-root", "producer temporary base must remain outside the source repository");
    }
    const temporaryRoot = await mkdtemp(join(temporaryBase, "sdw-codex-producer-"));
    try {
      await chmod(temporaryRoot, 0o700);
      const resolvedTemporaryRoot = await realpath(temporaryRoot);
      if (isInside(root, resolvedTemporaryRoot)
        || isInside(join(root, ".git"), resolvedTemporaryRoot)
        || isInside(runtimePath, resolvedTemporaryRoot)) {
        fail("unsafe-producer-temp-root", "producer temporary root overlaps protected source state");
      }
      const agentClone = join(temporaryRoot, "agent");
      const auditClone = join(temporaryRoot, "audit");
      const agentTemp = join(temporaryRoot, "agent-tmp");
      await mkdir(agentTemp, { mode: 0o700 });
      async function createClone(clone) {
        await checkedGit(runCommand, temporaryRoot, [
          "clone",
          "--no-local",
          "--no-hardlinks",
          "--no-checkout",
          "--no-tags",
          root,
          clone,
        ], "clone-failed");
        await chmod(clone, 0o700);
        await checkedGit(runCommand, clone, ["checkout", "--detach", sourceHead], "checkout-failed");
      }
      await createClone(agentClone);

      const environment = codexEnvironment(agentTemp);
      const executable = await resolveExecutable("codex", environment);
      const executableEvidence = await stableFileHash(
        executable,
        EXECUTABLE_MAX_BYTES,
        "codex-executable-invalid",
      );
      if (executableEvidence.sha256 !== producer.executableSha256) {
        fail("codex-executable-mismatch", "Codex executable does not match project policy");
      }
      const version = await checkedCommand(runCommand, executable, ["--version"], {
        cwd: temporaryRoot,
        env: environment,
        timeoutMs: Math.min(30_000, producer.maxSeconds * 1_000),
        maxOutputBytes: 64 * 1024,
      }, "codex-version-failed");
      let versionText;
      try {
        versionText = new TextDecoder("utf-8", { fatal: true }).decode(version.stdout).trim();
      } catch {
        fail("codex-version-mismatch", "Codex version output is invalid");
      }
      const versionMatch = /^codex-cli ([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/.exec(versionText);
      if (!versionMatch || versionMatch[1] !== producer.cliVersion) {
        fail("codex-version-mismatch", "Codex CLI version does not match project policy");
      }

      const prompt = codexProducerPrompt(loaded.project, loaded.task, sourceBindingSha256);
      const promptSha256 = sha256(prompt);
      const codex = await runCommand(executable, [
        "-a",
        "never",
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--strict-config",
        "--sandbox",
        "workspace-write",
        "--json",
        "-c",
        "sandbox_workspace_write.network_access=false",
        "-C",
        agentClone,
        "-",
      ], {
        cwd: agentClone,
        env: environment,
        input: prompt,
        timeoutMs: producer.maxSeconds * 1_000,
        maxOutputBytes: producer.maxOutputBytes,
      });
      if (codex.exitCode !== 0 || codex.signal !== null || codex.timedOut || codex.outputLimitExceeded) {
        fail("codex-exec-failed", "Codex candidate process failed closed");
      }
      const events = parseCodexJsonl(codex.stdout);
      const executableAfter = await stableFileHash(
        executable,
        EXECUTABLE_MAX_BYTES,
        "codex-executable-invalid",
      );
      if (executableAfter.sha256 !== executableEvidence.sha256
        || executableAfter.bytes !== executableEvidence.bytes) {
        fail("codex-executable-mismatch", "Codex executable changed during candidate production");
      }

      await createClone(auditClone);
      await replaceUntrustedGitDirectory(agentClone, auditClone);
      const initialChanges = await changedPaths(runCommand, agentClone, loaded.task, loaded.project);
      if (initialChanges.length === 0) fail("candidate-empty", "Codex produced no candidate changes");
      for (const change of initialChanges) {
        await validateChangedPath(agentClone, runCommand, sourceHead, change, false);
      }
      await checkedGit(runCommand, agentClone, [
        "--literal-pathspecs",
        "add",
        "-A",
        "--",
        ...initialChanges.map(({ path }) => path),
      ], "candidate-index-failed");
      const firstAudit = await auditCandidate(
        runCommand,
        agentClone,
        sourceHead,
        loaded.task,
        loaded.project,
        loaded.project.hardLimits.maxPatchBytes,
      );
      const secondAudit = await auditCandidate(
        runCommand,
        agentClone,
        sourceHead,
        loaded.task,
        loaded.project,
        loaded.project.hardLimits.maxPatchBytes,
      );
      if (firstAudit.snapshot !== secondAudit.snapshot
        || !firstAudit.patch.equals(secondAudit.patch)
        || !sameJson(firstAudit.changes, secondAudit.changes)) {
        fail("candidate-audit-race", "candidate changed between trusted audits");
      }

      const patchPath = join(temporaryRoot, "candidate.patch");
      await writeFile(patchPath, secondAudit.patch, { flag: "wx", mode: 0o600 });
      const receipt = {
        schemaVersion: CODEX_PRODUCER_RECEIPT_SCHEMA,
        id: CODEX_PRODUCER_ID,
        cliVersion: producer.cliVersion,
        executableSha256: executableEvidence.sha256,
        argvLabel: CODEX_PRODUCER_ARGV_LABEL,
        sourceBindingSha256,
        promptSha256,
        exitCode: 0,
        signal: null,
        timedOut: false,
        outputLimitExceeded: false,
        durationMs: codex.durationMs,
        stdout: { bytes: codex.stdout.length, sha256: sha256(codex.stdout) },
        stderr: { bytes: codex.stderr.length, sha256: sha256(codex.stderr) },
        events,
        patchSha256: sha256(secondAudit.patch),
        patchBytes: secondAudit.patch.length,
        candidateSnapshotSha256: secondAudit.snapshot,
      };
      const receiptResult = validateCodexProducerReceipt(receipt, loaded.project, {
        sourceBindingSha256,
        promptSha256,
        patchSha256: receipt.patchSha256,
        patchBytes: receipt.patchBytes,
        candidateSnapshotSha256: receipt.candidateSnapshotSha256,
      });
      if (!receiptResult.valid) fail("producer-receipt-invalid", "producer receipt failed strict validation");
      const producerReceipt = receiptResult.receipt;
      const prepared = await prepare({ root, taskId, patchPath, producerEvidence: producerReceipt });
      if (prepared === null || typeof prepared !== "object" || Array.isArray(prepared)
        || prepared.readyTask === null || typeof prepared.readyTask !== "object") {
        fail("prepare-result-invalid", "prepare callback did not return a ready TaskSpec");
      }

      const finalHead = await assertCleanGitRepository(root, sourceHead);
      const finalBindings = bindInputsToHead(loaded, finalHead);
      if (!sameJson(sourceBindings, finalBindings)
        || canonicalSha256(loaded.task) !== sourceTaskHash
        || canonicalSha256(loaded.project) !== sourceProjectHash
        || await snapshotRuntimeTree(runtimePath) !== runtimeBefore) {
        fail("source-drift", "source repository changed during candidate production");
      }

      return {
        schemaVersion: AUTOPILOT_RESULT_SCHEMA,
        toolVersion: VERSION,
        ok: true,
        operation: "produce-codex",
        state: "CANDIDATE_PRODUCED_NOT_AUTHORIZED",
        taskId,
        readyTask: prepared.readyTask,
        patchBase64: secondAudit.patch.toString("base64"),
        producerReceipt,
        claims: {
          repositoryWrites: false,
          runtimeWrites: false,
          taskInstalled: false,
          patchApplied: false,
          committed: false,
          pushed: false,
        },
      };
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  };
}

const productionDependencies = Object.freeze({
  spawn: nodeSpawn,
  now: () => Date.now(),
  setTimeout,
  clearTimeout,
});

const productionProducer = createProducer(productionDependencies);

export async function produceCodexCandidate(root, taskId, prepare) {
  const loaded = await loadAutopilotTask(root, taskId);
  return productionProducer(loaded.root, loaded, taskId, prepare);
}

export function createCodexCandidateProducerForTesting(overrides = {}) {
  const dependencies = {
    ...productionDependencies,
    ...overrides,
  };
  if (typeof dependencies.spawn !== "function"
    || typeof dependencies.now !== "function"
    || typeof dependencies.setTimeout !== "function"
    || typeof dependencies.clearTimeout !== "function") {
    throw new TypeError("invalid producer test dependencies");
  }
  return createProducer(dependencies);
}
