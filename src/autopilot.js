import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { devNull } from "node:os";
import { TextDecoder } from "node:util";
import {
  AUTOPILOT_PROJECT_SCHEMA,
  AUTOPILOT_RECEIPT_SCHEMA,
  AUTOPILOT_RESULT_SCHEMA,
  canonicalSha256,
  parseJsonWithUniqueKeys,
  policyPathKey,
  policyPathsOverlap,
  portableProjectSummary,
  portableTaskSummary,
  validateProjectConfig,
  validateTaskSpec,
} from "./autopilot-spec.js";
import { VERSION } from "./version.js";

const MAX_JSON_BYTES = 256 * 1024;
const RECEIPT_NAME = "receipt.json";
const PROJECT_INPUT_PATH = "autopilot/project.json";

export class AutopilotError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "AutopilotError";
    this.code = code;
    this.details = options.details;
    this.usage = options.usage ?? false;
  }
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function readJsonWithinRoot(root, portablePath, description) {
  const path = join(root, portablePath);
  let realPath;
  let details;
  try {
    const lexicalDetails = await lstat(path);
    if (!lexicalDetails.isFile()) {
      throw new AutopilotError("unsafe-input-path", `${description} must be a regular worktree file`);
    }
    realPath = await realpath(path);
    if (!isInside(root, realPath)) {
      throw new AutopilotError("unsafe-input-path", `${description} resolves outside the repository root`);
    }
    details = await stat(realPath);
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("input-not-readable", `${description} is missing or unreadable`);
  }
  if (!details.isFile() || details.size > MAX_JSON_BYTES) {
    throw new AutopilotError("input-not-readable", `${description} must be a bounded regular file`);
  }
  const bytes = await readFile(realPath);
  if (bytes.length > MAX_JSON_BYTES) {
    throw new AutopilotError("input-not-readable", `${description} must be a bounded regular file`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AutopilotError("invalid-json", `${description} must be valid UTF-8 JSON`);
  }
  try {
    return {
      raw: parseJsonWithUniqueKeys(text),
      input: {
        path: portablePath,
        fileSha256: sha256(bytes),
      },
    };
  } catch {
    throw new AutopilotError("invalid-json", `${description} is not valid JSON`);
  }
}

function validationFailure(code, message, errors) {
  return new AutopilotError(code, message, {
    details: errors.map(({ code: issueCode, path, message: issueMessage }) => ({
      code: issueCode,
      path,
      message: issueMessage,
    })),
  });
}

export async function loadAutopilotTask(rootOption, taskId) {
  if (!/^SDW-AUTO-[0-9]{3,}$/.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  let root;
  try {
    root = await realpath(resolve(rootOption ?? process.cwd()));
  } catch {
    throw new AutopilotError("root-not-readable", "repository root is missing or unreadable");
  }

  const projectSource = await readJsonWithinRoot(root, PROJECT_INPUT_PATH, "project configuration");
  const projectResult = validateProjectConfig(projectSource.raw);
  if (!projectResult.valid) {
    throw validationFailure("invalid-project-config", "project configuration failed strict validation", projectResult.errors);
  }
  const project = projectResult.project;
  const taskPath = `${project.taskDirectory}/${taskId}.json`;
  const taskSource = await readJsonWithinRoot(
    root,
    taskPath,
    "TaskSpec",
  );
  const taskResult = validateTaskSpec(taskSource.raw, project);
  if (!taskResult.valid) {
    throw validationFailure("invalid-task-spec", "TaskSpec failed strict validation", taskResult.errors);
  }
  if (taskResult.task.id !== taskId) {
    throw new AutopilotError("task-id-mismatch", "requested task id does not match TaskSpec id");
  }
  return {
    root,
    project,
    projectHash: canonicalSha256(project),
    task: taskResult.task,
    taskHash: canonicalSha256(taskResult.task),
    inputs: {
      project: projectSource.input,
      task: taskSource.input,
    },
  };
}

export function safeGitEnvironment(overrides = {}) {
  const allowedOverrides = new Set([
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]);
  if (Object.keys(overrides).some((name) => !allowedOverrides.has(name))) {
    throw new TypeError("unsupported Git environment override");
  }
  const environment = {};
  for (const name of [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TMPDIR",
    "TMP",
    "TEMP",
  ]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return {
    ...environment,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: devNull,
    GIT_CONFIG_KEY_2: "gc.auto",
    GIT_CONFIG_VALUE_2: "0",
    GIT_CONFIG_KEY_3: "maintenance.auto",
    GIT_CONFIG_VALUE_3: "false",
    ...overrides,
  };
}

function runGit(root, args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: safeGitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runGitBytes(root, args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: null,
    env: safeGitEnvironment(),
    maxBuffer: MAX_JSON_BYTES + 1,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function bindInputToHead(root, head, input) {
  const treeResult = runGit(root, ["ls-tree", head, "--", input.path]);
  const line = treeResult.stdout.trimEnd();
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/i.exec(line);
  if (treeResult.status !== 0 || !match || match[3] !== input.path) {
    throw new AutopilotError("input-not-head-blob", "autopilot input must be a regular blob tracked by HEAD");
  }
  const blobResult = runGitBytes(root, ["cat-file", "blob", match[2]]);
  if (blobResult.status !== 0 || !Buffer.isBuffer(blobResult.stdout)) {
    throw new AutopilotError("head-blob-unreadable", "autopilot HEAD blob could not be read");
  }
  if (sha256(blobResult.stdout) !== input.fileSha256) {
    throw new AutopilotError("input-head-mismatch", "loaded autopilot input bytes do not match HEAD");
  }
  return {
    path: input.path,
    fileSha256: input.fileSha256,
    gitBlobOid: match[2],
  };
}

export function bindInputsToHead(loaded, head) {
  return [
    bindInputToHead(loaded.root, head, loaded.inputs.project),
    bindInputToHead(loaded.root, head, loaded.inputs.task),
  ];
}

function readJsonFromHeadBinding(root, head, binding, description) {
  const treeResult = runGit(root, ["ls-tree", head, "--", binding.path]);
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/i.exec(treeResult.stdout.trimEnd());
  if (treeResult.status !== 0
    || !match
    || match[2] !== binding.gitBlobOid
    || match[3] !== binding.path) {
    throw new AutopilotError("head-binding-invalid", `${description} is not bound to the claimed HEAD blob`);
  }
  const blobResult = runGitBytes(root, ["cat-file", "blob", binding.gitBlobOid]);
  if (blobResult.status !== 0
    || !Buffer.isBuffer(blobResult.stdout)
    || blobResult.stdout.length > MAX_JSON_BYTES
    || sha256(blobResult.stdout) !== binding.fileSha256) {
    throw new AutopilotError("head-binding-invalid", `${description} claimed HEAD blob is invalid`);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(blobResult.stdout);
    return parseJsonWithUniqueKeys(text);
  } catch {
    throw new AutopilotError("head-binding-invalid", `${description} claimed HEAD blob is not strict JSON`);
  }
}

export function loadAutopilotTaskFromBindings(
  root,
  taskId,
  claimedHead,
  inputBindings,
  expectedProjectHash,
  expectedTaskHash,
) {
  if (!Array.isArray(inputBindings) || inputBindings.length !== 2) {
    throw new AutopilotError("head-binding-invalid", "runtime input bindings are incomplete");
  }
  const projectRaw = readJsonFromHeadBinding(root, claimedHead, inputBindings[0], "project configuration");
  const projectResult = validateProjectConfig(projectRaw);
  if (!projectResult.valid || canonicalSha256(projectResult.project) !== expectedProjectHash) {
    throw new AutopilotError("head-binding-invalid", "claimed project configuration is invalid");
  }
  const taskRaw = readJsonFromHeadBinding(root, claimedHead, inputBindings[1], "TaskSpec");
  const taskResult = validateTaskSpec(taskRaw, projectResult.project);
  if (!taskResult.valid
    || taskResult.task.id !== taskId
    || canonicalSha256(taskResult.task) !== expectedTaskHash) {
    throw new AutopilotError("head-binding-invalid", "claimed TaskSpec is invalid");
  }
  return { project: projectResult.project, task: taskResult.task };
}

export function assertReloadUnchanged(original, reloaded) {
  const unchanged = original.projectHash === reloaded.projectHash
    && original.taskHash === reloaded.taskHash
    && original.inputs.project.fileSha256 === reloaded.inputs.project.fileSha256
    && original.inputs.task.fileSha256 === reloaded.inputs.task.fileSha256;
  if (!unchanged) {
    throw new AutopilotError("input-changed", "autopilot inputs changed during preflight");
  }
}

export async function assertCleanGitRepository(root, expectedHead = null) {
  const topLevelResult = runGit(root, ["rev-parse", "--show-toplevel"]);
  if (topLevelResult.status !== 0) {
    throw new AutopilotError("not-git-repository", "root must be a Git repository");
  }
  let topLevel;
  try {
    topLevel = await realpath(topLevelResult.stdout.trim());
  } catch {
    throw new AutopilotError("not-git-repository", "root must be a Git repository");
  }
  if (topLevel !== root) {
    throw new AutopilotError("not-git-root", "--root must identify the Git repository top level");
  }

  const headResult = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  const head = headResult.stdout.trim();
  if (headResult.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(head)) {
    throw new AutopilotError("missing-git-head", "Git repository must have a valid HEAD commit");
  }
  if (expectedHead !== null && head !== expectedHead) {
    throw new AutopilotError("git-head-changed", "Git HEAD changed during preflight");
  }

  const statusResult = runGit(root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (statusResult.status !== 0) {
    throw new AutopilotError("git-status-failed", "Git working tree status could not be verified");
  }
  if (statusResult.stdout !== "") {
    throw new AutopilotError("dirty-working-tree", "Git working tree must be completely clean");
  }
  return head;
}

async function canonicalDestination(path) {
  const lexical = resolve(path);
  let ancestor = lexical;
  const suffix = [];
  while (true) {
    try {
      await access(ancestor, fsConstants.F_OK);
      const actualAncestor = await realpath(ancestor);
      return resolve(actualAncestor, ...suffix.reverse());
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) return lexical;
      suffix.push(ancestor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      ancestor = parent;
    }
  }
}

function runtimeContains(root, runtimeDirectory, destination) {
  const runtimeRoot = resolve(root, runtimeDirectory);
  return destination === runtimeRoot || isInside(runtimeRoot, destination);
}

export function assertRuntimeIgnored(root, runtimeDirectory) {
  const probe = `${runtimeDirectory}/.autopilot-ignore-probe`;
  const result = runGit(root, ["check-ignore", "-q", "--no-index", "--", probe]);
  if (result.status !== 0) {
    throw new AutopilotError("runtime-not-ignored", "configured runtime directory must be ignored by Git");
  }
}

export function assertAllowedPathsVisibleToGit(root, allowedPaths) {
  const result = runGit(root, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    ...allowedPaths,
  ]);
  if (result.status !== 0) {
    throw new AutopilotError("git-ignore-check-failed", "allowed path ignore policy could not be verified");
  }
  if (result.stdout.length > 0) {
    throw new AutopilotError("allowed-path-ignored", "an ignored file exists inside allowedPaths");
  }
}

export function assertAllowedPathsHaveNoTrackedSymlinks(root, allowedPaths) {
  const result = runGitBytes(root, [
    "ls-files",
    "--stage",
    "-z",
    "--",
    ...allowedPaths,
  ]);
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new AutopilotError("git-index-scan-failed", "allowed path index modes could not be verified");
  }
  let start = 0;
  for (let index = 0; index < result.stdout.length; index += 1) {
    if (result.stdout[index] !== 0) continue;
    const record = result.stdout.subarray(start, index);
    if (record.subarray(0, 7).toString("ascii") === "120000 ") {
      throw new AutopilotError("allowed-path-tracked-symlink", "allowedPaths contain a tracked symlink");
    }
    start = index + 1;
  }
  if (start !== result.stdout.length) {
    throw new AutopilotError("git-index-scan-failed", "allowed path index output was malformed");
  }
}

export async function validateAllowedPathResolution(
  root,
  allowedPath,
  protectedPaths,
  allowedPaths = [allowedPath],
  forbiddenPaths = [],
) {
  const segments = allowedPath.split("/");
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const candidate = join(current, segments[index]);
    let details;
    try {
      details = await lstat(candidate);
    } catch (error) {
      if (error.code === "ENOENT") {
        current = resolve(current, ...segments.slice(index));
        break;
      }
      throw new AutopilotError("allowed-path-unreadable", "an allowed path or its ancestor could not be inspected");
    }
    if (details.isSymbolicLink()) {
      try {
        current = await realpath(candidate);
      } catch {
        throw new AutopilotError("unsafe-allowed-path", "an allowed path contains an unresolved symlink");
      }
    } else {
      current = candidate;
    }
    if (!isInside(root, current)) {
      throw new AutopilotError("unsafe-allowed-path", "an allowed path resolves outside the repository root");
    }
  }
  if (!isInside(root, current)) {
    throw new AutopilotError("unsafe-allowed-path", "an allowed path resolves outside the repository root");
  }
  const resolvedPortable = relative(root, current).split(sep).join("/");
  if (
    resolvedPortable === ""
    || protectedPaths.some((protectedPath) => policyPathsOverlap(resolvedPortable, protectedPath))
  ) {
    throw new AutopilotError("resolved-protected-path", "an allowed path resolves to a protected path");
  }
  if (forbiddenPaths.some((forbiddenPath) => policyPathsOverlap(resolvedPortable, forbiddenPath))) {
    throw new AutopilotError("resolved-forbidden-path", "an allowed path resolves to a forbidden path");
  }
  const resolvedKey = policyPathKey(resolvedPortable);
  const remainsAllowed = allowedPaths.some((candidate) => {
    const allowedKey = policyPathKey(candidate);
    return resolvedKey === allowedKey || resolvedKey.startsWith(`${allowedKey}/`);
  });
  if (!remainsAllowed) {
    throw new AutopilotError("resolved-out-of-scope-path", "an allowed path resolves outside allowedPaths");
  }
}

export async function validateAllowedPathResolutions(loaded) {
  for (const allowedPath of loaded.task.allowedPaths) {
    await validateAllowedPathResolution(
      loaded.root,
      allowedPath,
      loaded.project.protectedPaths,
      loaded.task.allowedPaths,
      loaded.task.forbiddenPaths,
    );
    for (const candidate of [allowedPath, `${allowedPath}/.autopilot-scope-probe`]) {
      const ignored = runGit(loaded.root, ["check-ignore", "-q", "--no-index", "--", candidate]);
      if (ignored.status === 0) {
        throw new AutopilotError("allowed-path-ignored", "an allowed path is covered by Git ignore rules");
      }
      if (ignored.status !== 1) {
        throw new AutopilotError("git-ignore-check-failed", "allowed path ignore policy could not be verified");
      }
    }
  }
  assertAllowedPathsVisibleToGit(loaded.root, loaded.task.allowedPaths);
  assertAllowedPathsHaveNoTrackedSymlinks(loaded.root, loaded.task.allowedPaths);
}

async function receiptExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new AutopilotError("output-not-readable", "receipt destination could not be inspected");
  }
}

export async function atomicWrite(path, content, force) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (force) {
      await rename(temporary, path);
    } else {
      try {
        await link(temporary, path);
      } catch (error) {
        if (error.code === "EEXIST") {
          throw new AutopilotError("receipt-exists", "receipt already exists; pass --force to replace it");
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("receipt-write-failed", "preflight receipt could not be written atomically");
  } finally {
    await rm(temporary, { force: true });
  }
}

function preflightReceipt(loaded, gitHead, inputs) {
  return {
    schemaVersion: AUTOPILOT_RECEIPT_SCHEMA,
    toolVersion: VERSION,
    state: "preflight-passed",
    execution: "not-attempted",
    task: portableTaskSummary(loaded.task),
    hashes: {
      projectSha256: loaded.projectHash,
      taskSha256: loaded.taskHash,
    },
    inputs,
    gitHead,
    claims: {
      taskCompleted: false,
      taskChecksExecuted: false,
      taskChangesApplied: false,
      gitPreflightExecuted: true,
      taskNetworkAccessed: false,
      worktreeCleanAtLastCheck: true,
      submodulesIncluded: true,
      executorWriteAuthorization: false,
      allowedPathsLexicallyValidated: true,
      allowedPathExistingAncestorsResolved: true,
    },
  };
}

export function inspectResult(loaded) {
  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "inspect",
    task: portableTaskSummary(loaded.task),
    project: portableProjectSummary(loaded.project),
    hashes: {
      projectSha256: loaded.projectHash,
      taskSha256: loaded.taskHash,
    },
    inputs: [loaded.inputs.project, loaded.inputs.task],
  };
}

export async function preflightResult(loaded, outputOption, force = false) {
  if (loaded.task.status !== "READY") {
    throw new AutopilotError("task-not-ready", "preflight requires TaskSpec status READY");
  }

  const gitHead = await assertCleanGitRepository(loaded.root);
  const firstBindings = bindInputsToHead(loaded, gitHead);
  await validateAllowedPathResolutions(loaded);
  const destination = await canonicalDestination(outputOption);
  const insideRepository = isInside(loaded.root, destination);
  const insideRuntime = runtimeContains(loaded.root, loaded.project.runtimeDirectory, destination);
  if (insideRepository && !insideRuntime) {
    throw new AutopilotError("unsafe-output-directory", "in-repository output must stay inside the runtime directory");
  }
  if (insideRuntime) assertRuntimeIgnored(loaded.root, loaded.project.runtimeDirectory);

  const receiptPath = join(destination, RECEIPT_NAME);
  if (!force && await receiptExists(receiptPath)) {
    throw new AutopilotError("receipt-exists", "receipt already exists; pass --force to replace it");
  }

  try {
    await mkdir(destination, { recursive: true });
  } catch {
    throw new AutopilotError("output-create-failed", "output directory could not be created");
  }
  await assertCleanGitRepository(loaded.root, gitHead);
  const reloaded = await loadAutopilotTask(loaded.root, loaded.task.id);
  assertReloadUnchanged(loaded, reloaded);
  const secondBindings = bindInputsToHead(reloaded, gitHead);
  if (canonicalSha256(firstBindings) !== canonicalSha256(secondBindings)) {
    throw new AutopilotError("input-binding-changed", "autopilot HEAD input binding changed during preflight");
  }
  await validateAllowedPathResolutions(reloaded);
  const receipt = preflightReceipt(reloaded, gitHead, secondBindings);
  await atomicWrite(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, force);

  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "preflight",
    state: "preflight-passed",
    execution: "not-attempted",
    task: portableTaskSummary(reloaded.task),
    hashes: receipt.hashes,
    gitHead,
    outputScope: insideRuntime ? "runtime" : "external",
    receipt: RECEIPT_NAME,
  };
}

export function errorResult(error, operation = "unknown") {
  const known = error instanceof AutopilotError
    ? error
    : new AutopilotError("internal-error", "autopilot failed closed due to an internal error");
  const result = {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: false,
    operation: new Set([
      "inspect",
      "preflight",
      "claim",
      "verify",
      "review-reject",
      "review-record",
      "prepare",
      "produce-codex",
      "apply-patch",
      "status",
      "close",
      "park",
    ]).has(operation) ? operation : "unknown",
    state: "blocked",
    error: {
      code: known.code,
      message: known.message,
    },
  };
  if (known.details) result.error.details = known.details;
  return result;
}

export const AUTOPILOT_PROJECT_FILE_SCHEMA = AUTOPILOT_PROJECT_SCHEMA;
