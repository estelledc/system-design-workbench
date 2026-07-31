import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants, statSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import {
  AutopilotError,
  assertAllowedPathsVisibleToGit,
  assertCleanGitRepository,
  assertAllowedPathsHaveNoTrackedSymlinks,
  assertRuntimeIgnored,
  bindInputsToHead,
  loadAutopilotTask,
  sha256,
  validateAllowedPathResolution,
  validateAllowedPathResolutions,
} from "./autopilot.js";
import {
  AUTOPILOT_RESULT_SCHEMA,
  canonicalSha256,
  isPortableRepositoryPath,
  policyPathKey,
  policyPathsOverlap,
} from "./autopilot-spec.js";
import { VERSION } from "./version.js";

export const AUTOPILOT_ACTIVE_SCHEMA = "system-design-workbench.autopilot-active.v1";
export const AUTOPILOT_RUNTIME_RECEIPT_SCHEMA = "system-design-workbench.autopilot-runtime-receipt.v1";
export const AUTOPILOT_ARCHIVE_SCHEMA = "system-design-workbench.autopilot-archive.v1";
export const AUTOPILOT_ACCEPTANCE_ARTIFACT_SCHEMA = "system-design-workbench.autopilot-acceptance-artifact.v1";

const RUNTIME_DIRECTORY = ".autopilot";
const ACTIVE_FILE = "active.json";
const LOCK_DIRECTORY = "controller.lock";
const MAX_STATE_BYTES = 256 * 1024;
const MAX_ACCEPTANCE_ARTIFACT_BYTES = 4 * 1024 * 1024;
const ACCEPTANCE_ENTRY_OVERHEAD_BYTES = 2 * 1024;
export const FIXED_CHECK_TIMEOUT_MS = Object.freeze({
  "syntax-check": 15_000,
  "transform-cli-test": 60_000,
  "node-test": 180_000,
  "project-check": 300_000,
});
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
const ACTIVE_STATES = new Set([
  "CLAIMING",
  "RUNNING",
  "VERIFYING",
  "REPAIR_AUTHORIZED",
  "REVIEW_READY",
  "NO_DELTA",
  "FAILED",
  "CLOSE_PENDING",
]);
const ACTIVE_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "state",
  "generation",
  "taskHash",
  "projectHash",
  "claimedHead",
  "inputBindings",
  "startedAt",
  "deadlineAt",
  "verificationAttempts",
  "maxVerificationAttempts",
  "lastReceipt",
  "lastReceiptSha256",
  "lastReceiptGeneration",
  "failureCode",
  "reviewSnapshotSha256",
  "stopConditions",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
];
const RECEIPT_FIELDS = [
  "schemaVersion",
  "toolVersion",
  "runId",
  "taskId",
  "generation",
  "operation",
  "state",
  "taskHash",
  "projectHash",
  "claimedHead",
  "at",
  "verificationAttempt",
  "failureCode",
  "inputBindings",
  "previousReceipt",
  "previousReceiptSha256",
  "reviewSnapshotSha256",
  "checks",
  "changes",
  "claims",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
  "closureScope",
  "liveWorktreeFrozen",
];
const CHECK_FIELDS = [
  "id",
  "argvLabel",
  "exitCode",
  "signal",
  "timedOut",
  "outputLimitExceeded",
  "durationMs",
  "stdout",
  "stderr",
  "passed",
];
const STREAM_FIELDS = ["capturedBytes", "capturedSha256"];
const CLAIM_FIELDS = [
  "controllerInvokedAgent",
  "controllerAppliedTaskChanges",
  "taskNetworkAuthorized",
  "networkSandboxEnforced",
  "checkMappingFixedInSource",
  "shellUsed",
  "gitPreflightExecuted",
  "worktreeCleanAtLastCheck",
  "diffAuditExecuted",
  "submodulesIncluded",
];
const ARCHIVE_FIELDS = [
  "schemaVersion",
  "toolVersion",
  "runId",
  "taskId",
  "terminalState",
  "reasonCode",
  "generation",
  "taskHash",
  "projectHash",
  "claimedHead",
  "activeSha256",
  "terminalReceipt",
  "terminalReceiptSha256",
  "acceptanceReceipt",
  "acceptanceReceiptSha256",
  "reviewSnapshotSha256",
  "changes",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
  "closureScope",
  "liveWorktreeFrozen",
];
const ACCEPTANCE_ARTIFACT_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "taskHash",
  "projectHash",
  "claimedHead",
  "changes",
  "trackedPatch",
  "untrackedFiles",
];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function portableRuntimePath(value) {
  return typeof value === "string"
    && value.startsWith(`${RUNTIME_DIRECTORY}/`)
    && isPortableRepositoryPath(value);
}

function strictActive(raw) {
  if (!isObject(raw) || Object.keys(raw).some((key) => !ACTIVE_FIELDS.includes(key))) {
    throw new AutopilotError("corrupt-active-state", "active runtime state failed strict validation");
  }
  if (ACTIVE_FIELDS.some((key) => !Object.hasOwn(raw, key))) {
    throw new AutopilotError("corrupt-active-state", "active runtime state is missing required fields");
  }
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  const code = /^[a-z][a-z0-9-]{0,79}$/;
  const validBindings = Array.isArray(raw.inputBindings)
    && raw.inputBindings.length === 2
    && raw.inputBindings.every((item) => isObject(item)
      && Object.keys(item).sort().join(",") === "fileSha256,gitBlobOid,path"
      && isPortableRepositoryPath(item.path)
      && hash.test(item.fileSha256)
      && oid.test(item.gitBlobOid));
  const bindingPathsValid = validBindings
    && raw.inputBindings[0].path === "autopilot/project.json"
    && raw.inputBindings[1].path === `autopilot/tasks/${raw.taskId}.json`;
  const stateInvariant = (raw.state === "CLAIMING"
      && raw.generation === 1 && raw.verificationAttempts === 0 && raw.failureCode === null)
    || (raw.state === "RUNNING"
      && raw.generation >= 2 && raw.verificationAttempts === 0 && raw.failureCode === null)
    || (raw.state === "VERIFYING"
      && raw.generation >= 3 && raw.verificationAttempts >= 1 && raw.failureCode === null)
    || (raw.state === "REPAIR_AUTHORIZED"
      && raw.verificationAttempts >= 1
      && raw.verificationAttempts < raw.maxVerificationAttempts
      && raw.failureCode === "acceptance-check-failed")
    || (raw.state === "REVIEW_READY"
      && raw.verificationAttempts >= 1 && raw.failureCode === null)
    || (raw.state === "CLOSE_PENDING"
      && raw.verificationAttempts >= 1 && raw.failureCode === null)
    || (raw.state === "NO_DELTA"
      && raw.verificationAttempts >= 1 && raw.failureCode === "no-delta")
    || (raw.state === "FAILED" && raw.failureCode !== null);
  const valid = raw.schemaVersion === AUTOPILOT_ACTIVE_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/.test(raw.taskId)
    && ACTIVE_STATES.has(raw.state)
    && Number.isInteger(raw.generation) && raw.generation >= 1
    && hash.test(raw.taskHash)
    && hash.test(raw.projectHash)
    && oid.test(raw.claimedHead)
    && bindingPathsValid
    && Number.isFinite(Date.parse(raw.startedAt))
    && Number.isFinite(Date.parse(raw.deadlineAt))
    && Date.parse(raw.deadlineAt) > Date.parse(raw.startedAt)
    && Number.isInteger(raw.verificationAttempts) && raw.verificationAttempts >= 0
    && Number.isInteger(raw.maxVerificationAttempts) && raw.maxVerificationAttempts >= 1
    && raw.verificationAttempts <= raw.maxVerificationAttempts
    && ((raw.lastReceipt === null && raw.lastReceiptSha256 === null && raw.lastReceiptGeneration === 0)
      || (portableRuntimePath(raw.lastReceipt)
        && hash.test(raw.lastReceiptSha256)
        && Number.isInteger(raw.lastReceiptGeneration)
        && raw.lastReceiptGeneration >= 1
        && raw.lastReceiptGeneration <= raw.generation))
    && (raw.failureCode === null || code.test(raw.failureCode))
    && (new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(raw.state)
      ? hash.test(raw.reviewSnapshotSha256)
        && portableRuntimePath(raw.acceptanceArtifact)
        && hash.test(raw.acceptanceArtifactSha256)
        && raw.acceptanceArtifactSha256 === raw.reviewSnapshotSha256
        && raw.acceptanceArtifact === `${RUNTIME_DIRECTORY}/acceptance/${raw.reviewSnapshotSha256}.json`
      : raw.reviewSnapshotSha256 === null
        && raw.acceptanceArtifact === null
        && raw.acceptanceArtifactSha256 === null)
    && Array.isArray(raw.stopConditions)
    && raw.stopConditions.length > 0
    && raw.stopConditions.length <= 100
    && new Set(raw.stopConditions).size === raw.stopConditions.length
    && raw.stopConditions.every((item) => code.test(item))
    && stateInvariant
    && (raw.state === "CLAIMING"
      ? raw.lastReceipt === null
      : new Set(["VERIFYING", "CLOSE_PENDING"]).has(raw.state)
        || raw.lastReceiptGeneration === raw.generation);
  if (!valid) throw new AutopilotError("corrupt-active-state", "active runtime state failed strict validation");
  return raw;
}

function exactObject(raw, fields) {
  return isObject(raw)
    && Object.keys(raw).length === fields.length
    && fields.every((field) => Object.hasOwn(raw, field));
}

function strictBindingList(value) {
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  return Array.isArray(value)
    && value.length === 2
    && value.every((item) => exactObject(item, ["path", "fileSha256", "gitBlobOid"])
      && isPortableRepositoryPath(item.path)
      && hash.test(item.fileSha256)
      && oid.test(item.gitBlobOid));
}

function strictChanges(value) {
  return Array.isArray(value) && value.every((change) => exactObject(change, ["path", "statuses"])
    && isPortableRepositoryPath(change.path)
    && Array.isArray(change.statuses)
    && change.statuses.length > 0
    && change.statuses.every((status) => new Set([
      "tracked:A",
      "tracked:M",
      "tracked:D",
      "tracked:T",
      "untracked",
    ]).has(status)));
}

function decodeCanonicalBase64(value) {
  if (typeof value !== "string") return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

export function strictAcceptanceArtifact(raw) {
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  const patchBytes = exactObject(raw?.trackedPatch, ["bytes", "sha256", "base64"])
    ? decodeCanonicalBase64(raw.trackedPatch.base64)
    : null;
  const filesValid = Array.isArray(raw?.untrackedFiles)
    && new Set(raw.untrackedFiles.map((file) => file.path)).size === raw.untrackedFiles.length
    && raw.untrackedFiles.every((file) => {
      if (!exactObject(file, ["path", "mode", "bytes", "sha256", "base64"])) return false;
      const bytes = decodeCanonicalBase64(file.base64);
      return isPortableRepositoryPath(file.path)
        && Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777
        && bytes !== null
        && file.bytes === bytes.length
        && hash.test(file.sha256)
        && file.sha256 === sha256(bytes);
    });
  const canonicalChanges = strictChanges(raw?.changes)
    && new Set(raw.changes.map((change) => change.path)).size === raw.changes.length
    && raw.changes.every((change) => change.statuses.join("\0") === [...change.statuses].sort().join("\0"))
    && raw.changes.every((change, index) => index === 0
      || raw.changes[index - 1].path.localeCompare(change.path) < 0);
  const expectedUntrackedPaths = canonicalChanges
    ? raw.changes.filter((change) => change.statuses.includes("untracked")).map((change) => change.path)
    : [];
  const valid = exactObject(raw, ACCEPTANCE_ARTIFACT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_ACCEPTANCE_ARTIFACT_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/.test(raw.taskId)
    && hash.test(raw.taskHash)
    && hash.test(raw.projectHash)
    && oid.test(raw.claimedHead)
    && canonicalChanges
    && patchBytes !== null
    && raw.trackedPatch.bytes === patchBytes.length
    && hash.test(raw.trackedPatch.sha256)
    && raw.trackedPatch.sha256 === sha256(patchBytes)
    && filesValid
    && raw.untrackedFiles.map((file) => file.path).join("\0") === expectedUntrackedPaths.join("\0");
  if (!valid) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact failed strict validation");
  }
  return raw;
}

function strictStream(value) {
  return exactObject(value, STREAM_FIELDS)
    && Number.isInteger(value.capturedBytes)
    && value.capturedBytes >= 0
    && /^[0-9a-f]{64}$/.test(value.capturedSha256);
}

function strictCheck(value) {
  return exactObject(value, CHECK_FIELDS)
    && new Set(["syntax-check", "transform-cli-test", "node-test", "project-check"]).has(value.id)
    && typeof value.argvLabel === "string"
    && value.argvLabel.length > 0
    && !value.argvLabel.startsWith("/")
    && (value.exitCode === null || Number.isInteger(value.exitCode))
    && (value.signal === null || /^[A-Z0-9]+$/.test(value.signal))
    && typeof value.timedOut === "boolean"
    && typeof value.outputLimitExceeded === "boolean"
    && Number.isInteger(value.durationMs)
    && value.durationMs >= 0
    && strictStream(value.stdout)
    && strictStream(value.stderr)
    && typeof value.passed === "boolean";
}

function strictClaims(value) {
  return exactObject(value, CLAIM_FIELDS)
    && CLAIM_FIELDS.every((field) => typeof value[field] === "boolean")
    && value.controllerInvokedAgent === false
    && value.controllerAppliedTaskChanges === false
    && value.taskNetworkAuthorized === false
    && value.networkSandboxEnforced === false
    && value.checkMappingFixedInSource === true
    && value.shellUsed === false;
}

export function strictRuntimeReceipt(raw) {
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  const code = /^[a-z][a-z0-9-]{0,79}$/;
  const operationStates = {
    claim: new Set(["RUNNING", "FAILED"]),
    verify: new Set(["REPAIR_AUTHORIZED", "REVIEW_READY", "NO_DELTA", "FAILED"]),
    close: new Set(["CLOSED_SNAPSHOT", "FAILED"]),
    park: new Set(["PARKED"]),
  };
  const valid = exactObject(raw, RECEIPT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA
    && raw.toolVersion === VERSION
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/.test(raw.taskId)
    && Number.isInteger(raw.generation) && raw.generation >= 2
    && Object.hasOwn(operationStates, raw.operation)
    && operationStates[raw.operation].has(raw.state)
    && hash.test(raw.taskHash)
    && hash.test(raw.projectHash)
    && oid.test(raw.claimedHead)
    && Number.isFinite(Date.parse(raw.at))
    && Number.isInteger(raw.verificationAttempt) && raw.verificationAttempt >= 0
    && (raw.failureCode === null || code.test(raw.failureCode))
    && strictBindingList(raw.inputBindings)
    && ((raw.previousReceipt === null && raw.previousReceiptSha256 === null)
      || (portableRuntimePath(raw.previousReceipt) && hash.test(raw.previousReceiptSha256)))
    && (raw.reviewSnapshotSha256 === null || hash.test(raw.reviewSnapshotSha256))
    && Array.isArray(raw.checks) && raw.checks.every(strictCheck)
    && strictChanges(raw.changes)
    && strictClaims(raw.claims)
    && (raw.state === "REVIEW_READY" || raw.state === "CLOSED_SNAPSHOT"
      ? hash.test(raw.reviewSnapshotSha256)
      : true)
    && (new Set(["REVIEW_READY", "CLOSED_SNAPSHOT", "FAILED"]).has(raw.state)
      && raw.operation === "close"
      ? portableRuntimePath(raw.acceptanceArtifact)
        && hash.test(raw.acceptanceArtifactSha256)
        && raw.acceptanceArtifactSha256 === raw.reviewSnapshotSha256
        && raw.acceptanceArtifact === `${RUNTIME_DIRECTORY}/acceptance/${raw.reviewSnapshotSha256}.json`
      : raw.state === "REVIEW_READY"
        ? portableRuntimePath(raw.acceptanceArtifact)
          && hash.test(raw.acceptanceArtifactSha256)
          && raw.acceptanceArtifactSha256 === raw.reviewSnapshotSha256
          && raw.acceptanceArtifact === `${RUNTIME_DIRECTORY}/acceptance/${raw.reviewSnapshotSha256}.json`
        : raw.acceptanceArtifact === null && raw.acceptanceArtifactSha256 === null)
    && (raw.state === "CLOSED_SNAPSHOT"
      ? raw.closureScope === "frozen-acceptance-artifact" && raw.liveWorktreeFrozen === false
      : raw.closureScope === null && raw.liveWorktreeFrozen === false)
    && (raw.operation === "claim" ? raw.previousReceipt === null : true)
    && (raw.operation === "close" ? raw.previousReceipt !== null : true);
  if (!valid) throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt failed strict validation");
  return raw;
}

function strictArchive(raw) {
  const exact = exactObject(raw, ARCHIVE_FIELDS);
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  const code = /^[a-z][a-z0-9-]{0,79}$/;
  const valid = exact
    && raw.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA
    && raw.toolVersion === VERSION
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/.test(raw.taskId)
    && new Set(["CLOSED_SNAPSHOT", "PARKED"]).has(raw.terminalState)
    && ((raw.terminalState === "CLOSED_SNAPSHOT" && raw.reasonCode === null)
      || (raw.terminalState === "PARKED" && code.test(raw.reasonCode)))
    && Number.isInteger(raw.generation) && raw.generation >= 2
    && hash.test(raw.taskHash)
    && hash.test(raw.projectHash)
    && oid.test(raw.claimedHead)
    && hash.test(raw.activeSha256)
    && portableRuntimePath(raw.terminalReceipt)
    && hash.test(raw.terminalReceiptSha256)
    && ((raw.terminalState === "CLOSED_SNAPSHOT"
      && portableRuntimePath(raw.acceptanceReceipt)
      && hash.test(raw.acceptanceReceiptSha256)
      && hash.test(raw.reviewSnapshotSha256)
      && strictChanges(raw.changes)
      && portableRuntimePath(raw.acceptanceArtifact)
      && hash.test(raw.acceptanceArtifactSha256)
      && raw.acceptanceArtifactSha256 === raw.reviewSnapshotSha256
      && raw.acceptanceArtifact === `${RUNTIME_DIRECTORY}/acceptance/${raw.reviewSnapshotSha256}.json`
      && raw.closureScope === "frozen-acceptance-artifact"
      && raw.liveWorktreeFrozen === false)
      || (raw.terminalState === "PARKED"
        && (raw.acceptanceReceipt === null || portableRuntimePath(raw.acceptanceReceipt))
        && (raw.acceptanceReceiptSha256 === null || hash.test(raw.acceptanceReceiptSha256))
        && raw.reviewSnapshotSha256 === null
        && strictChanges(raw.changes)
        && raw.acceptanceArtifact === null
        && raw.acceptanceArtifactSha256 === null
        && raw.closureScope === null
        && raw.liveWorktreeFrozen === false));
  if (!valid) throw new AutopilotError("runtime-archive-invalid", "runtime archive failed strict validation");
  return raw;
}

async function readBoundedJson(path, code, maximum = MAX_STATE_BYTES) {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new AutopilotError(code, "runtime JSON could not be inspected");
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) {
      throw new AutopilotError(code, "runtime JSON must be a bounded regular file");
    }
    const chunks = [];
    let capturedBytes = 0;
    while (true) {
      const remaining = maximum + 1 - capturedBytes;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      capturedBytes += bytesRead;
      if (capturedBytes > maximum) {
        throw new AutopilotError(code, "runtime JSON is too large");
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, capturedBytes);
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev
      || before.ino !== after.ino
      || before.mode !== after.mode
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || BigInt(bytes.length) !== after.size) {
      throw new AutopilotError(code, "runtime JSON changed while it was read");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { raw: JSON.parse(text), bytes };
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError(code, "runtime JSON is invalid");
  } finally {
    await handle.close();
  }
}

async function resolveRepositoryRoot(rootOption) {
  let root;
  try {
    root = await realpath(resolve(rootOption ?? process.cwd()));
  } catch {
    throw new AutopilotError("root-not-readable", "repository root is missing or unreadable");
  }
  const result = runGit(root, ["rev-parse", "--show-toplevel"]);
  if (result.status !== 0) throw new AutopilotError("not-git-repository", "root must be a Git repository");
  let topLevel;
  try {
    topLevel = await realpath(result.stdout.trim());
  } catch {
    throw new AutopilotError("not-git-repository", "root must be a Git repository");
  }
  if (topLevel !== root) throw new AutopilotError("not-git-root", "--root must identify the Git top level");
  return root;
}

function runtimePaths(root) {
  const runtime = join(root, RUNTIME_DIRECTORY);
  return {
    root,
    runtime,
    active: join(runtime, ACTIVE_FILE),
    lock: join(runtime, LOCK_DIRECTORY),
    receipts: join(runtime, "receipts"),
    archive: join(runtime, "archive"),
  };
}

async function ensureRuntimeRoot(root, create) {
  const paths = runtimePaths(root);
  let details;
  try {
    details = await lstat(paths.runtime);
  } catch (error) {
    if (error.code !== "ENOENT") throw new AutopilotError("runtime-root-invalid", "runtime root could not be inspected");
    if (!create) return { paths, exists: false };
    try {
      await mkdir(paths.runtime);
    } catch (mkdirError) {
      if (mkdirError.code !== "EEXIST") {
        throw new AutopilotError("runtime-root-invalid", "runtime root could not be created");
      }
    }
    details = await lstat(paths.runtime);
  }
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new AutopilotError("runtime-root-invalid", "runtime root must be an ordinary directory");
  }
  const actual = await realpath(paths.runtime);
  if (actual !== paths.runtime || !isInside(root, actual)) {
    throw new AutopilotError("runtime-root-invalid", "runtime root must resolve inside the repository");
  }
  assertRuntimeIgnored(root, RUNTIME_DIRECTORY);
  const tracked = runGit(root, ["ls-files", "-z", "--", RUNTIME_DIRECTORY]);
  if (tracked.status !== 0 || tracked.stdout !== "") {
    throw new AutopilotError("runtime-root-tracked", "runtime root must not contain tracked files");
  }
  return { paths, exists: true };
}

async function withControllerLock(root, callback) {
  const { paths } = await ensureRuntimeRoot(root, true);
  try {
    await mkdir(paths.lock);
  } catch (error) {
    if (error.code === "EEXIST") throw new AutopilotError("controller-locked", "controller lock already exists");
    throw new AutopilotError("controller-lock-failed", "controller lock could not be acquired");
  }
  try {
    return await callback(paths);
  } finally {
    try {
      await rmdir(paths.lock);
    } catch {
      // A non-empty or externally replaced lock is intentionally not stolen.
    }
  }
}

async function atomicReplace(path, value) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } catch {
    throw new AutopilotError("runtime-state-write-failed", "runtime state could not be replaced atomically");
  } finally {
    await rm(temporary, { force: true });
  }
}

async function ensureArtifactParent(runtimeRoot, path) {
  let runtimeDetails;
  try {
    runtimeDetails = await lstat(runtimeRoot);
  } catch {
    throw new AutopilotError("runtime-root-invalid", "runtime root could not be inspected");
  }
  if (!runtimeDetails.isDirectory()
    || runtimeDetails.isSymbolicLink()
    || await realpath(runtimeRoot) !== runtimeRoot) {
    throw new AutopilotError("runtime-root-invalid", "runtime root must remain an ordinary directory");
  }
  const parent = dirname(path);
  if (!isInside(runtimeRoot, parent)) {
    throw new AutopilotError("runtime-artifact-path-invalid", "runtime artifact must stay inside runtime root");
  }
  let current = runtimeRoot;
  const segments = relative(runtimeRoot, parent).split(sep).filter(Boolean);
  for (const segment of segments) {
    current = join(current, segment);
    let details;
    try {
      details = await lstat(current);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new AutopilotError("runtime-artifact-path-invalid", "runtime artifact parent could not be inspected");
      }
      try {
        await mkdir(current);
      } catch (mkdirError) {
        if (mkdirError.code !== "EEXIST") {
          throw new AutopilotError("runtime-artifact-path-invalid", "runtime artifact parent could not be created");
        }
      }
      details = await lstat(current);
    }
    if (!details.isDirectory() || details.isSymbolicLink() || await realpath(current) !== current) {
      throw new AutopilotError("runtime-artifact-path-invalid", "runtime artifact parent must be an ordinary directory");
    }
  }
}

async function appendJson(runtimeRoot, path, value) {
  await ensureArtifactParent(runtimeRoot, path);
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await link(temporary, path);
  } catch (error) {
    if (error.code === "EEXIST") throw new AutopilotError("runtime-receipt-exists", "append-only runtime artifact already exists");
    throw new AutopilotError("runtime-receipt-write-failed", "append-only runtime artifact could not be installed");
  } finally {
    await rm(temporary, { force: true });
  }
  return sha256(content);
}

async function readActive(paths, required = true) {
  const source = await readBoundedJson(paths.active, "corrupt-active-state");
  if (!source) {
    if (required) throw new AutopilotError("no-active-run", "there is no active runtime run");
    return null;
  }
  const active = strictActive(source.raw);
  if (active.lastReceipt !== null) {
    const receiptPath = join(paths.root, active.lastReceipt);
    let actualReceipt;
    try {
      actualReceipt = await realpath(receiptPath);
    } catch {
      throw new AutopilotError("corrupt-runtime-receipt", "active runtime receipt path is invalid");
    }
    if (actualReceipt !== receiptPath || !isInside(paths.runtime, actualReceipt)) {
      throw new AutopilotError("corrupt-runtime-receipt", "active runtime receipt must remain inside runtime root");
    }
    const receipt = await readBoundedJson(receiptPath, "corrupt-runtime-receipt");
    if (!receipt || sha256(receipt.bytes) !== active.lastReceiptSha256) {
      throw new AutopilotError("corrupt-runtime-receipt", "active runtime receipt binding is invalid");
    }
    const raw = strictRuntimeReceipt(receipt.raw);
    if (raw.runId !== active.runId
      || raw.taskId !== active.taskId
      || raw.generation !== active.lastReceiptGeneration
      || raw.taskHash !== active.taskHash
      || raw.projectHash !== active.projectHash
      || raw.claimedHead !== active.claimedHead) {
      throw new AutopilotError("corrupt-runtime-receipt", "active runtime receipt fields do not match active state");
    }
    if (!new Set(["VERIFYING", "CLOSE_PENDING"]).has(active.state) && raw.state !== active.state) {
      throw new AutopilotError("corrupt-runtime-receipt", "active state does not match its latest receipt");
    }
    if (new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(active.state)
      && (raw.state !== "REVIEW_READY"
        || raw.reviewSnapshotSha256 !== active.reviewSnapshotSha256
        || raw.acceptanceArtifact !== active.acceptanceArtifact
        || raw.acceptanceArtifactSha256 !== active.acceptanceArtifactSha256)) {
      throw new AutopilotError("corrupt-runtime-receipt", "review snapshot does not match its acceptance receipt");
    }
    await validateReceiptChain(paths, raw, new Set([active.lastReceipt]));
  }
  if (new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(active.state)) {
    await readBoundAcceptanceArtifact(paths, active);
  }
  return active;
}

async function readBoundAcceptanceArtifact(paths, active) {
  const expectedPath = `${RUNTIME_DIRECTORY}/acceptance/${active.reviewSnapshotSha256}.json`;
  if (active.acceptanceArtifact !== expectedPath
    || active.acceptanceArtifactSha256 !== active.reviewSnapshotSha256) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact binding is not content addressed");
  }
  const path = join(paths.root, active.acceptanceArtifact);
  let actual;
  try {
    actual = await realpath(path);
  } catch {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact is missing");
  }
  if (actual !== path || !isInside(paths.runtime, actual)) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact path is invalid");
  }
  const source = await readBoundedJson(path, "acceptance-artifact-invalid", MAX_ACCEPTANCE_ARTIFACT_BYTES);
  if (!source) throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact is missing");
  const artifact = strictAcceptanceArtifact(source.raw);
  if (canonicalSha256(artifact) !== active.reviewSnapshotSha256
    || artifact.runId !== active.runId
    || artifact.taskId !== active.taskId
    || artifact.taskHash !== active.taskHash
    || artifact.projectHash !== active.projectHash
    || artifact.claimedHead !== active.claimedHead) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact does not match active state");
  }
  return artifact;
}

async function validateReceiptChain(paths, receipt, seen) {
  if (receipt.previousReceipt === null) return;
  if (seen.has(receipt.previousReceipt)) {
    throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt chain contains a cycle");
  }
  seen.add(receipt.previousReceipt);
  const path = join(paths.root, receipt.previousReceipt);
  let actual;
  try {
    actual = await realpath(path);
  } catch {
    throw new AutopilotError("corrupt-runtime-receipt", "previous runtime receipt is missing");
  }
  if (actual !== path || !isInside(paths.runtime, actual)) {
    throw new AutopilotError("corrupt-runtime-receipt", "previous runtime receipt path is invalid");
  }
  const source = await readBoundedJson(path, "corrupt-runtime-receipt");
  if (!source || sha256(source.bytes) !== receipt.previousReceiptSha256) {
    throw new AutopilotError("corrupt-runtime-receipt", "previous runtime receipt hash does not match");
  }
  const previous = strictRuntimeReceipt(source.raw);
  if (previous.runId !== receipt.runId
    || previous.taskId !== receipt.taskId
    || previous.taskHash !== receipt.taskHash
    || previous.projectHash !== receipt.projectHash
    || previous.claimedHead !== receipt.claimedHead
    || previous.generation >= receipt.generation) {
    throw new AutopilotError("corrupt-runtime-receipt", "previous runtime receipt binding does not match");
  }
  await validateReceiptChain(paths, previous, seen);
}

function runGit(root, args, options = {}) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: options.bytes ? null : "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function currentHead(root) {
  const result = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  const head = result.stdout.trim();
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(head)) {
    throw new AutopilotError("missing-git-head", "Git repository must have a valid HEAD");
  }
  return head;
}

async function assertActiveBinding(root, active) {
  const head = currentHead(root);
  if (head !== active.claimedHead) throw new AutopilotError("claimed-head-changed", "Git HEAD no longer matches the claimed HEAD");
  const loaded = await loadAutopilotTask(root, active.taskId);
  if (loaded.taskHash !== active.taskHash || loaded.projectHash !== active.projectHash) {
    throw new AutopilotError("task-input-changed", "TaskSpec or project policy changed after claim");
  }
  const bindings = bindInputsToHead(loaded, head);
  if (canonicalSha256(bindings) !== canonicalSha256(active.inputBindings)) {
    throw new AutopilotError("task-input-changed", "TaskSpec HEAD binding changed after claim");
  }
  return loaded;
}

function emptyOutputSummary() {
  return { capturedBytes: 0, capturedSha256: sha256(Buffer.alloc(0)) };
}

function outputSummary(value, outputLimitExceeded, maximum) {
  const source = Buffer.isBuffer(value) ? value : Buffer.alloc(0);
  const captured = source.subarray(0, maximum);
  return {
    capturedBytes: captured.length,
    capturedSha256: sha256(captured),
  };
}

function executeCheck(root, id, argvLabel, args, options, timeoutMs) {
  const started = Date.now();
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    shell: false,
    encoding: null,
    timeout: timeoutMs,
    maxBuffer: options.maxOutputBytes,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const overflow = result.error?.code === "ENOBUFS";
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    id,
    argvLabel,
    exitCode: Number.isInteger(result.status) ? result.status : null,
    signal: typeof result.signal === "string" ? result.signal : null,
    timedOut,
    outputLimitExceeded: overflow,
    durationMs: Date.now() - started,
    stdout: outputSummary(result.stdout, overflow, options.maxOutputBytes),
    stderr: outputSummary(result.stderr, overflow, options.maxOutputBytes),
    passed: result.status === 0 && result.signal === null && !timedOut && !overflow,
  };
}

export function runFixedChecks(root, task, checkIds, overrides = {}) {
  const options = {
    timeoutMs: overrides.timeoutMs ?? Number.POSITIVE_INFINITY,
    maxOutputBytes: overrides.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
    deadlineMs: overrides.deadlineMs ?? Number.POSITIVE_INFINITY,
  };
  const records = [];
  let budgetExhausted = false;
  function nextTimeout(id) {
    const fixedTimeout = FIXED_CHECK_TIMEOUT_MS[id];
    if (!Number.isInteger(fixedTimeout)) {
      throw new AutopilotError("unmapped-check", "TaskSpec references an unmapped check ID");
    }
    const perCheckLimit = Math.min(fixedTimeout, options.timeoutMs);
    const remaining = options.deadlineMs - Date.now();
    if (remaining <= 0) {
      budgetExhausted = true;
      return null;
    }
    return {
      timeoutMs: Math.max(1, Math.min(perCheckLimit, remaining)),
      deadlineBounded: remaining < perCheckLimit,
    };
  }
  function runOne(id, label, args) {
    const timeout = nextTimeout(id);
    if (timeout === null) return false;
    const record = executeCheck(root, id, label, args, options, timeout.timeoutMs);
    records.push(record);
    if (Date.now() >= options.deadlineMs || (timeout.deadlineBounded && record.timedOut)) {
      budgetExhausted = true;
      return false;
    }
    return true;
  }
  for (const id of checkIds) {
    if (nextTimeout(id) === null) break;
    if (id === "syntax-check") {
      const files = task.allowedPaths
        .filter((path) => [".js", ".mjs"].includes(extname(path).toLowerCase()))
        .filter((path) => {
          try {
            return statSync(join(root, path)).isFile();
          } catch {
            return false;
          }
        });
      if (files.length > 0) {
        for (let index = 0; index < files.length; index += 1) {
          if (!runOne(
            "syntax-check",
            `node --check <allowed-js-file:${index + 1}>`,
            ["--check", files[index]],
          )) break;
        }
      } else {
        records.push({
          id: "syntax-check",
          argvLabel: "node --check <no-existing-allowed-js-files>",
          exitCode: 0,
          signal: null,
          timedOut: false,
          outputLimitExceeded: false,
          durationMs: 0,
          stdout: emptyOutputSummary(),
          stderr: emptyOutputSummary(),
          passed: true,
        });
      }
      if (budgetExhausted) break;
      continue;
    }
    const mapping = {
      "transform-cli-test": ["node --test tests/transform-cli.test.mjs", ["--test", "tests/transform-cli.test.mjs"]],
      "node-test": ["node --test", ["--test"]],
      "project-check": ["node scripts/check.mjs", ["scripts/check.mjs"]],
    }[id];
    if (!mapping) throw new AutopilotError("unmapped-check", "TaskSpec references an unmapped check ID");
    if (!runOne(id, mapping[0], mapping[1])) break;
  }
  return {
    records,
    passed: !budgetExhausted && records.every((record) => record.passed),
    budgetExhausted,
  };
}

function runtimeClaims(facts = {}) {
  return {
    controllerInvokedAgent: false,
    controllerAppliedTaskChanges: false,
    taskNetworkAuthorized: false,
    networkSandboxEnforced: false,
    checkMappingFixedInSource: true,
    shellUsed: false,
    gitPreflightExecuted: facts.gitPreflightExecuted ?? false,
    worktreeCleanAtLastCheck: facts.worktreeCleanAtLastCheck ?? false,
    diffAuditExecuted: facts.diffAuditExecuted ?? false,
    submodulesIncluded: facts.submodulesIncluded ?? false,
  };
}

function receiptPath(active, generation, operation) {
  const name = `${String(generation).padStart(6, "0")}-${operation}.json`;
  return `${RUNTIME_DIRECTORY}/receipts/${active.runId}/${name}`;
}

async function transition(paths, active, options) {
  const generation = active.generation + 1;
  const portableReceipt = receiptPath(active, generation, options.operation);
  const receipt = {
    schemaVersion: AUTOPILOT_RUNTIME_RECEIPT_SCHEMA,
    toolVersion: VERSION,
    runId: active.runId,
    taskId: active.taskId,
    generation,
    operation: options.operation,
    state: options.state,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    at: new Date().toISOString(),
    verificationAttempt: options.verificationAttempt ?? active.verificationAttempts,
    failureCode: options.failureCode ?? null,
    inputBindings: active.inputBindings,
    previousReceipt: active.lastReceipt,
    previousReceiptSha256: active.lastReceiptSha256,
    reviewSnapshotSha256: options.receiptReviewSnapshotSha256
      ?? options.reviewSnapshotSha256
      ?? null,
    checks: options.checks ?? [],
    changes: options.changes ?? [],
    claims: runtimeClaims(options.claims),
    acceptanceArtifact: options.receiptAcceptanceArtifact
      ?? options.acceptanceArtifact
      ?? null,
    acceptanceArtifactSha256: options.receiptAcceptanceArtifactSha256
      ?? options.acceptanceArtifactSha256
      ?? null,
    closureScope: null,
    liveWorktreeFrozen: false,
  };
  strictRuntimeReceipt(receipt);
  const receiptHash = await appendJson(paths.runtime, join(paths.root, portableReceipt), receipt);
  const next = strictActive({
    ...active,
    state: options.state,
    generation,
    verificationAttempts: options.verificationAttempts ?? active.verificationAttempts,
    lastReceipt: portableReceipt,
    lastReceiptSha256: receiptHash,
    lastReceiptGeneration: generation,
    failureCode: options.failureCode ?? null,
    reviewSnapshotSha256: options.state === "REVIEW_READY"
      ? options.reviewSnapshotSha256
      : null,
    acceptanceArtifact: options.state === "REVIEW_READY"
      ? options.acceptanceArtifact
      : null,
    acceptanceArtifactSha256: options.state === "REVIEW_READY"
      ? options.acceptanceArtifactSha256
      : null,
  });
  await atomicReplace(paths.active, next);
  return { active: next, receipt: portableReceipt };
}

function envelope(operation, active, ok, options = {}) {
  const result = {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok,
    operation,
    state: active.state,
    runId: active.runId,
    taskId: active.taskId,
    generation: active.generation,
    verificationAttempts: active.verificationAttempts,
    maxVerificationAttempts: active.maxVerificationAttempts,
  };
  if (options.receipt) result.receipt = options.receipt;
  if (!ok) {
    result.error = {
      code: options.code ?? active.failureCode ?? "runtime-blocked",
      message: "runtime operation did not reach a success state",
    };
  }
  return result;
}

function deadlineExceeded(active) {
  return Date.now() >= Date.parse(active.deadlineAt);
}

export async function claimTask(rootOption, taskId) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    if (await readActive(paths, false)) throw new AutopilotError("active-run-exists", "the repository already has an active run");
    const loaded = await loadAutopilotTask(root, taskId);
    if (loaded.task.status !== "READY") throw new AutopilotError("task-not-ready", "claim requires TaskSpec status READY");
    const head = await assertCleanGitRepository(root);
    const inputBindings = bindInputsToHead(loaded, head);
    await validateAllowedPathResolutions(loaded);
    const started = new Date();
    const active = strictActive({
      schemaVersion: AUTOPILOT_ACTIVE_SCHEMA,
      runId: randomUUID(),
      taskId,
      state: "CLAIMING",
      generation: 1,
      taskHash: loaded.taskHash,
      projectHash: loaded.projectHash,
      claimedHead: head,
      inputBindings,
      startedAt: started.toISOString(),
      deadlineAt: new Date(started.getTime() + loaded.task.budget.maxMinutes * 60_000).toISOString(),
      verificationAttempts: 0,
      maxVerificationAttempts: loaded.task.budget.maxVerificationAttempts,
      lastReceipt: null,
      lastReceiptSha256: null,
      lastReceiptGeneration: 0,
      failureCode: null,
      reviewSnapshotSha256: null,
      stopConditions: loaded.task.stopConditions,
      acceptanceArtifact: null,
      acceptanceArtifactSha256: null,
    });
    await atomicReplace(paths.active, active);

    let checks;
    try {
      checks = runFixedChecks(root, loaded.task, loaded.task.baselineChecks, {
        deadlineMs: Date.parse(active.deadlineAt),
      });
    } catch {
      checks = { records: [], passed: false, budgetExhausted: false };
    }
    let postCheckError = null;
    let worktreeCleanAtLastCheck = false;
    try {
      await assertCleanGitRepository(root, head);
      await assertActiveBinding(root, active);
      worktreeCleanAtLastCheck = true;
    } catch (error) {
      postCheckError = error;
    }
    const failureCode = postCheckError instanceof AutopilotError
      ? postCheckError.code
      : checks.budgetExhausted || deadlineExceeded(active)
        ? "budget-exhausted"
        : checks.passed ? null : "baseline-check-failed";
    const result = await transition(paths, active, {
      operation: "claim",
      state: failureCode ? "FAILED" : "RUNNING",
      failureCode,
      checks: checks.records,
      claims: {
        gitPreflightExecuted: true,
        worktreeCleanAtLastCheck,
        submodulesIncluded: true,
      },
    });
    return envelope("claim", result.active, !failureCode, {
      receipt: result.receipt,
      code: failureCode,
    });
  });
}

function fatalPorcelainStatus(code) {
  return code.includes("U") || new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]).has(code);
}

function decodePath(buffer) {
  let path;
  try {
    path = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new AutopilotError("unsafe-diff-path", "Git diff contains a non-UTF-8 path");
  }
  if (!isPortableRepositoryPath(path)) throw new AutopilotError("unsafe-diff-path", "Git diff contains an unsafe path");
  return path;
}

function nulFields(buffer) {
  const fields = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      fields.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start !== buffer.length) throw new AutopilotError("git-diff-failed", "Git returned malformed NUL-delimited output");
  return fields;
}

function gitBytes(root, args, options = {}) {
  const result = runGit(root, args, {
    bytes: true,
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
  });
  if (result.error?.code === "ENOBUFS" && options.overflowCode) {
    throw new AutopilotError(options.overflowCode, "Git evidence exceeds its bounded capture limit");
  }
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new AutopilotError("git-diff-failed", "Git diff evidence could not be collected");
  }
  return result.stdout;
}

function pathIsSubmodule(root, path) {
  const head = runGit(root, ["ls-tree", "HEAD", "--", path]);
  const index = runGit(root, ["ls-files", "--stage", "--", path]);
  return /^160000\s/m.test(head.stdout) || /^160000\s/m.test(index.stdout);
}

async function auditDiff(root, task, project, evidence = {}) {
  evidence.diffAuditExecuted = true;
  assertAllowedPathsVisibleToGit(root, task.allowedPaths);
  assertAllowedPathsHaveNoTrackedSymlinks(root, task.allowedPaths);
  const changes = new Map();
  const trackedFields = nulFields(gitBytes(root, ["diff", "--no-renames", "--name-status", "-z", "HEAD", "--"]));
  if (trackedFields.length % 2 !== 0) throw new AutopilotError("git-diff-failed", "Git name-status output was malformed");
  for (let index = 0; index < trackedFields.length; index += 2) {
    const status = new TextDecoder("ascii", { fatal: true }).decode(trackedFields[index]);
    const path = decodePath(trackedFields[index + 1]);
    if (status.includes("U")) throw new AutopilotError("git-conflict", "Git conflict state is not verifiable");
    if (!/^[AMDT]$/.test(status)) throw new AutopilotError("unclassified-git-change", "Git change status could not be classified");
    changes.set(path, new Set([`tracked:${status}`]));
  }
  for (const field of nulFields(gitBytes(root, ["ls-files", "--others", "--exclude-standard", "-z"]))) {
    const path = decodePath(field);
    const statuses = changes.get(path) ?? new Set();
    statuses.add("untracked");
    changes.set(path, statuses);
  }

  const porcelain = nulFields(gitBytes(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
    "--no-renames",
  ]));
  evidence.submodulesIncluded = true;
  for (const field of porcelain) {
    if (field.length < 4 || field[2] !== 0x20) throw new AutopilotError("unclassified-git-change", "Git porcelain status was malformed");
    const status = field.subarray(0, 2).toString("ascii");
    const path = decodePath(field.subarray(3));
    if (fatalPorcelainStatus(status)) throw new AutopilotError("git-conflict", "Git conflict state is not verifiable");
    if (!changes.has(path)) throw new AutopilotError("unclassified-git-change", "Git porcelain change was not present in diff evidence");
  }

  const identities = new Map();
  const audited = [];
  for (const [path, statuses] of [...changes.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (pathIsSubmodule(root, path)) throw new AutopilotError("submodule-change", "submodule changes are outside bounded runtime scope");
    const identity = policyPathKey(path);
    if (identities.has(identity) && identities.get(identity) !== path) {
      throw new AutopilotError("path-alias-collision", "Git diff contains case or Unicode path aliases");
    }
    identities.set(identity, path);
    if (project.protectedPaths.some((candidate) => policyPathsOverlap(path, candidate))) {
      throw new AutopilotError("protected-path-change", "Git diff changes a protected path");
    }
    if (task.forbiddenPaths.some((candidate) => policyPathsOverlap(path, candidate))) {
      throw new AutopilotError("forbidden-path-change", "Git diff changes a forbidden path");
    }
    const allowed = task.allowedPaths.some((candidate) => {
      const allowedKey = policyPathKey(candidate);
      return identity === allowedKey || identity.startsWith(`${allowedKey}/`);
    });
    if (!allowed) throw new AutopilotError("out-of-scope-change", "Git diff changes a path outside allowedPaths");
    await validateAllowedPathResolution(
      root,
      path,
      project.protectedPaths,
      task.allowedPaths,
      task.forbiddenPaths,
    );
    audited.push({ path, statuses: [...statuses].sort() });
  }
  if (identities.size > task.budget.maxChangedFiles) {
    throw new AutopilotError("changed-file-budget-exceeded", "Git diff exceeds maxChangedFiles");
  }
  return audited;
}

function acceptanceArtifactSize(artifact) {
  return Buffer.byteLength(`${JSON.stringify(artifact, null, 2)}\n`);
}

async function readFrozenUntrackedFile(root, path, maximumBytes) {
  let handle;
  try {
    handle = await open(join(root, path), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new AutopilotError("acceptance-artifact-file-invalid", "untracked artifact input must be a regular file");
    }
    if (before.size > BigInt(maximumBytes)) {
      throw new AutopilotError("acceptance-artifact-too-large", "acceptance artifact exceeds the 4 MiB limit");
    }
    const chunks = [];
    let capturedBytes = 0;
    while (true) {
      const remaining = maximumBytes + 1 - capturedBytes;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      capturedBytes += bytesRead;
      if (capturedBytes > maximumBytes) {
        throw new AutopilotError("acceptance-artifact-too-large", "acceptance artifact exceeds the 4 MiB limit");
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, capturedBytes);
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev
      || before.ino !== after.ino
      || before.mode !== after.mode
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || BigInt(bytes.length) !== after.size) {
      throw new AutopilotError("acceptance-artifact-file-changed", "untracked artifact input changed while being copied");
    }
    return {
      path,
      mode: Number(after.mode & 0o777n),
      bytes: bytes.length,
      sha256: sha256(bytes),
      base64: bytes.toString("base64"),
    };
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("acceptance-artifact-file-invalid", "untracked artifact input could not be copied safely");
  } finally {
    await handle?.close();
  }
}

export async function buildAcceptanceArtifact(root, active, changes) {
  const trackedPatchBytes = gitBytes(root, [
    "diff",
    "--binary",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "HEAD",
    "--",
  ], {
    maxBuffer: MAX_ACCEPTANCE_ARTIFACT_BYTES * 2,
    overflowCode: "acceptance-artifact-too-large",
  });
  const artifact = {
    schemaVersion: AUTOPILOT_ACCEPTANCE_ARTIFACT_SCHEMA,
    runId: active.runId,
    taskId: active.taskId,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    changes,
    trackedPatch: {
      bytes: trackedPatchBytes.length,
      sha256: sha256(trackedPatchBytes),
      base64: trackedPatchBytes.toString("base64"),
    },
    untrackedFiles: [],
  };
  if (acceptanceArtifactSize(artifact) > MAX_ACCEPTANCE_ARTIFACT_BYTES) {
    throw new AutopilotError("acceptance-artifact-too-large", "acceptance artifact exceeds the 4 MiB limit");
  }
  for (const change of changes) {
    if (change.statuses.includes("untracked")) {
      const remaining = MAX_ACCEPTANCE_ARTIFACT_BYTES
        - acceptanceArtifactSize(artifact)
        - ACCEPTANCE_ENTRY_OVERHEAD_BYTES;
      if (remaining <= 0) {
        throw new AutopilotError("acceptance-artifact-too-large", "acceptance artifact exceeds the 4 MiB limit");
      }
      artifact.untrackedFiles.push(await readFrozenUntrackedFile(
        root,
        change.path,
        Math.floor((remaining * 3) / 4),
      ));
      if (acceptanceArtifactSize(artifact) > MAX_ACCEPTANCE_ARTIFACT_BYTES) {
        throw new AutopilotError("acceptance-artifact-too-large", "acceptance artifact exceeds the 4 MiB limit");
      }
    }
  }
  return strictAcceptanceArtifact(artifact);
}

function acceptanceArtifactBinding(artifact) {
  const hash = canonicalSha256(artifact);
  return {
    hash,
    path: `${RUNTIME_DIRECTORY}/acceptance/${hash}.json`,
  };
}

async function failedTransition(paths, active, error, changes = [], claims = {}, options = {}) {
  const code = error instanceof AutopilotError ? error.code : "runtime-internal-failure";
  return transition(paths, active, {
    operation: "verify",
    state: "FAILED",
    failureCode: code,
    changes,
    checks: options.checks ?? [],
    claims,
    receiptReviewSnapshotSha256: options.receiptReviewSnapshotSha256,
    verificationAttempt: active.verificationAttempts,
  });
}

export async function verifyTask(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (!new Set(["RUNNING", "REPAIR_AUTHORIZED"]).has(active.state)) {
      throw new AutopilotError("verify-state-invalid", "active run is not eligible for verify");
    }
    if (active.verificationAttempts >= active.maxVerificationAttempts) {
      const failed = await failedTransition(paths, active, new AutopilotError(
        "verification-attempts-exhausted",
        "verification attempt budget is exhausted",
      ));
      return envelope("verify", failed.active, false, { receipt: failed.receipt });
    }

    active = strictActive({
      ...active,
      state: "VERIFYING",
      generation: active.generation + 1,
      verificationAttempts: active.verificationAttempts + 1,
      failureCode: null,
    });
    await atomicReplace(paths.active, active);

    let loaded;
    let changes = [];
    let reviewArtifact = null;
    let reviewSnapshotSha256 = null;
    const verificationEvidence = {};
    try {
      if (deadlineExceeded(active)) throw new AutopilotError("budget-exhausted", "runtime deadline has elapsed");
      loaded = await assertActiveBinding(root, active);
      changes = await auditDiff(root, loaded.task, loaded.project, verificationEvidence);
      reviewArtifact = await buildAcceptanceArtifact(root, active, changes);
      reviewSnapshotSha256 = acceptanceArtifactBinding(reviewArtifact).hash;
      if (loaded.task.requiresChanges && changes.length === 0) {
        const noDelta = await transition(paths, active, {
          operation: "verify",
          state: "NO_DELTA",
          failureCode: "no-delta",
          changes,
          claims: verificationEvidence,
          verificationAttempt: active.verificationAttempts,
        });
        return envelope("verify", noDelta.active, false, {
          receipt: noDelta.receipt,
          code: "no-delta",
        });
      }
      if (!loaded.task.requiresChanges && changes.length > 0) {
        throw new AutopilotError("unexpected-delta", "task forbids business changes");
      }
    } catch (error) {
      const failed = await failedTransition(paths, active, error, changes, verificationEvidence);
      return envelope("verify", failed.active, false, {
        receipt: failed.receipt,
        code: failed.active.failureCode,
      });
    }

    let checks;
    try {
      checks = runFixedChecks(root, loaded.task, loaded.task.acceptanceChecks, {
        deadlineMs: Date.parse(active.deadlineAt),
      });
    } catch {
      checks = { records: [], passed: false, budgetExhausted: false };
    }
    if (checks.budgetExhausted || deadlineExceeded(active)) {
      const failed = await transition(paths, active, {
        operation: "verify",
        state: "FAILED",
        failureCode: "budget-exhausted",
        checks: checks.records,
        changes,
        claims: verificationEvidence,
        verificationAttempt: active.verificationAttempts,
      });
      return envelope("verify", failed.active, false, { receipt: failed.receipt });
    }
    let postChanges = [];
    let postReviewArtifact = null;
    let postReviewSnapshotSha256 = null;
    const postCheckEvidence = {};
    try {
      const reloaded = await assertActiveBinding(root, active);
      postChanges = await auditDiff(root, reloaded.task, reloaded.project, postCheckEvidence);
      postReviewArtifact = await buildAcceptanceArtifact(root, active, postChanges);
      postReviewSnapshotSha256 = acceptanceArtifactBinding(postReviewArtifact).hash;
      if (postReviewSnapshotSha256 !== reviewSnapshotSha256) {
        throw new AutopilotError("verification-snapshot-changed", "Git diff changed while acceptance checks ran");
      }
    } catch (error) {
      const failed = await failedTransition(
        paths,
        active,
        error,
        postChanges.length > 0 ? postChanges : changes,
        {
          diffAuditExecuted: verificationEvidence.diffAuditExecuted || postCheckEvidence.diffAuditExecuted,
          submodulesIncluded: verificationEvidence.submodulesIncluded || postCheckEvidence.submodulesIncluded,
        },
        { checks: checks.records },
      );
      return envelope("verify", failed.active, false, {
        receipt: failed.receipt,
        code: failed.active.failureCode,
      });
    }
    const combinedEvidence = {
      diffAuditExecuted: true,
      submodulesIncluded: true,
    };
    if (checks.passed) {
      const binding = acceptanceArtifactBinding(postReviewArtifact);
      try {
        await installOrReuseArtifact(
          paths,
          binding.path,
          postReviewArtifact,
          strictAcceptanceArtifact,
          false,
          MAX_ACCEPTANCE_ARTIFACT_BYTES,
        );
        await hooks.afterAcceptanceArtifactInstalled?.({
          root,
          artifactPath: binding.path,
          artifactSha256: binding.hash,
        });
        const finalLoaded = await assertActiveBinding(root, active);
        const finalChanges = await auditDiff(root, finalLoaded.task, finalLoaded.project, combinedEvidence);
        const finalArtifact = await buildAcceptanceArtifact(root, active, finalChanges);
        if (acceptanceArtifactBinding(finalArtifact).hash !== binding.hash) {
          throw new AutopilotError(
            "verification-snapshot-changed",
            "Git diff changed while the acceptance artifact was installed",
          );
        }
      } catch (error) {
        const failed = await failedTransition(
          paths,
          active,
          error,
          postChanges,
          combinedEvidence,
          { checks: checks.records },
        );
        return envelope("verify", failed.active, false, {
          receipt: failed.receipt,
          code: failed.active.failureCode,
        });
      }
      const reviewed = await transition(paths, active, {
        operation: "verify",
        state: "REVIEW_READY",
        checks: checks.records,
        changes: postChanges,
        reviewSnapshotSha256: postReviewSnapshotSha256,
        acceptanceArtifact: binding.path,
        acceptanceArtifactSha256: binding.hash,
        claims: combinedEvidence,
        verificationAttempt: active.verificationAttempts,
      });
      return envelope("verify", reviewed.active, true, { receipt: reviewed.receipt });
    }
    const repairAllowed = active.verificationAttempts < active.maxVerificationAttempts;
    const failed = await transition(paths, active, {
      operation: "verify",
      state: repairAllowed ? "REPAIR_AUTHORIZED" : "FAILED",
      failureCode: "acceptance-check-failed",
      checks: checks.records,
      changes: postChanges,
      claims: combinedEvidence,
      verificationAttempt: active.verificationAttempts,
    });
    return envelope("verify", failed.active, false, {
      receipt: failed.receipt,
      code: "acceptance-check-failed",
    });
  });
}

export async function statusTask(rootOption, taskId) {
  const root = await resolveRepositoryRoot(rootOption);
  const { paths, exists } = await ensureRuntimeRoot(root, false);
  if (!exists) {
    return {
      schemaVersion: AUTOPILOT_RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "status",
      state: "IDLE",
      taskId,
      active: false,
      lockPresent: false,
    };
  }
  let lockPresent = false;
  try {
    await lstat(paths.lock);
    lockPresent = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw new AutopilotError("runtime-lock-invalid", "controller lock could not be inspected");
  }
  let active;
  try {
    active = await readActive(paths, false);
  } catch (error) {
    error.details = [{ code: "lock-status", path: "runtime.lockPresent", message: String(lockPresent) }];
    throw error;
  }
  if (!active) {
    return {
      schemaVersion: AUTOPILOT_RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "status",
      state: "IDLE",
      taskId,
      active: false,
      lockPresent,
    };
  }
  if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
  let bindingOk = true;
  let bindingErrorCode = null;
  try {
    await assertActiveBinding(root, active);
  } catch (error) {
    bindingOk = false;
    bindingErrorCode = error instanceof AutopilotError
      && error.code === "claimed-head-changed"
      ? "claimed-head-changed"
      : "task-input-changed";
  }
  return {
    ...envelope("status", active, true),
    active: true,
    lockPresent,
    deadlineExceeded: deadlineExceeded(active),
    lastReceipt: active.lastReceipt,
    failureCode: active.failureCode,
    bindingOk,
    bindingErrorCode,
  };
}

function terminalReceiptPath(active, operation) {
  return receiptPath(active, active.generation + 1, operation);
}

export function buildTerminalReceipt(active, operation, reason, changes, at = new Date().toISOString()) {
  const terminalState = operation === "close" ? "CLOSED_SNAPSHOT" : "PARKED";
  const receipt = {
    schemaVersion: AUTOPILOT_RUNTIME_RECEIPT_SCHEMA,
    toolVersion: VERSION,
    runId: active.runId,
    taskId: active.taskId,
    generation: active.generation + 1,
    operation,
    state: terminalState,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    at,
    verificationAttempt: active.verificationAttempts,
    failureCode: reason,
    inputBindings: active.inputBindings,
    previousReceipt: active.lastReceipt,
    previousReceiptSha256: active.lastReceiptSha256,
    reviewSnapshotSha256: operation === "close" ? active.reviewSnapshotSha256 : null,
    checks: [],
    changes,
    claims: runtimeClaims({
      diffAuditExecuted: operation === "close",
      submodulesIncluded: operation === "close",
    }),
    acceptanceArtifact: operation === "close" ? active.acceptanceArtifact : null,
    acceptanceArtifactSha256: operation === "close" ? active.acceptanceArtifactSha256 : null,
    closureScope: operation === "close" ? "frozen-acceptance-artifact" : null,
    liveWorktreeFrozen: false,
  };
  return strictRuntimeReceipt(receipt);
}

export function buildTerminalArchive(active, operation, reason, changes, terminalReceipt, terminalReceiptSha256) {
  const generation = active.generation + 1;
  const terminalState = operation === "close" ? "CLOSED_SNAPSHOT" : "PARKED";
  const archive = {
    schemaVersion: AUTOPILOT_ARCHIVE_SCHEMA,
    toolVersion: VERSION,
    runId: active.runId,
    taskId: active.taskId,
    terminalState,
    reasonCode: reason,
    generation,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    activeSha256: canonicalSha256(active),
    terminalReceipt,
    terminalReceiptSha256,
    acceptanceReceipt: operation === "close" ? active.lastReceipt : null,
    acceptanceReceiptSha256: operation === "close" ? active.lastReceiptSha256 : null,
    reviewSnapshotSha256: operation === "close" ? active.reviewSnapshotSha256 : null,
    changes,
    acceptanceArtifact: operation === "close" ? active.acceptanceArtifact : null,
    acceptanceArtifactSha256: operation === "close" ? active.acceptanceArtifactSha256 : null,
    closureScope: operation === "close" ? "frozen-acceptance-artifact" : null,
    liveWorktreeFrozen: false,
  };
  return strictArchive(archive);
}

function withoutAt(value) {
  const copy = structuredClone(value);
  delete copy.at;
  return copy;
}

async function installOrReuseArtifact(
  paths,
  portablePath,
  expected,
  validator,
  ignoreAt = false,
  maximum = MAX_STATE_BYTES,
) {
  if (Buffer.byteLength(`${JSON.stringify(expected, null, 2)}\n`) > maximum) {
    throw new AutopilotError("runtime-artifact-too-large", "runtime artifact exceeds its size limit");
  }
  const absolutePath = join(paths.root, portablePath);
  try {
    const fileSha256 = await appendJson(paths.runtime, absolutePath, expected);
    return { value: expected, fileSha256, reused: false };
  } catch (error) {
    if (!(error instanceof AutopilotError) || error.code !== "runtime-receipt-exists") throw error;
  }
  const existing = await readBoundedJson(absolutePath, "runtime-artifact-collision", maximum);
  if (!existing) throw new AutopilotError("runtime-artifact-collision", "existing runtime artifact disappeared");
  let value;
  try {
    value = validator(existing.raw);
  } catch {
    throw new AutopilotError("runtime-artifact-collision", "existing runtime artifact failed strict validation");
  }
  const left = ignoreAt ? withoutAt(value) : value;
  const right = ignoreAt ? withoutAt(expected) : expected;
  if (canonicalSha256(left) !== canonicalSha256(right)) {
    throw new AutopilotError("runtime-artifact-collision", "existing runtime artifact does not match terminal operation");
  }
  return { value, fileSha256: sha256(existing.bytes), reused: true };
}

async function artifactExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new AutopilotError("runtime-artifact-path-invalid", "runtime artifact could not be inspected");
  }
}

async function closeOperation(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (!new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(active.state)) {
      throw new AutopilotError("close-state-invalid", "close requires REVIEW_READY");
    }

    if (active.state === "REVIEW_READY") {
      active = strictActive({
        ...active,
        state: "CLOSE_PENDING",
        generation: active.generation + 1,
        failureCode: null,
      });
      await atomicReplace(paths.active, active);
      await hooks.afterClosePending?.({ root, active: structuredClone(active) });
    }

    const frozenArtifact = await readBoundAcceptanceArtifact(paths, active);
    const changes = frozenArtifact.changes;
    const portableReceipt = terminalReceiptPath(active, "close");
    const absoluteReceipt = join(root, portableReceipt);
    if (!await artifactExists(absoluteReceipt)) {
      const evidence = {};
      try {
        const loaded = await assertActiveBinding(root, active);
        const liveChanges = await auditDiff(root, loaded.task, loaded.project, evidence);
        const liveArtifact = await buildAcceptanceArtifact(root, active, liveChanges);
        if (canonicalSha256(liveArtifact) !== active.reviewSnapshotSha256) {
          throw new AutopilotError("close-snapshot-changed", "live worktree no longer matches the frozen acceptance artifact");
        }
      } catch (error) {
        const failed = await transition(paths, active, {
          operation: "close",
          state: "FAILED",
          failureCode: "close-snapshot-changed",
          changes,
          claims: evidence,
          receiptReviewSnapshotSha256: active.reviewSnapshotSha256,
          receiptAcceptanceArtifact: active.acceptanceArtifact,
          receiptAcceptanceArtifactSha256: active.acceptanceArtifactSha256,
        });
        return envelope("close", failed.active, false, {
          receipt: failed.receipt,
          code: "close-snapshot-changed",
        });
      }
      await hooks.afterFinalLiveValidation?.({
        root,
        artifactPath: active.acceptanceArtifact,
        artifactSha256: active.acceptanceArtifactSha256,
      });
    }

    const generation = active.generation + 1;
    const terminalState = "CLOSED_SNAPSHOT";
    const terminalReceipt = buildTerminalReceipt(active, "close", null, changes);
    const installedReceipt = await installOrReuseArtifact(
      paths,
      portableReceipt,
      terminalReceipt,
      strictRuntimeReceipt,
      true,
    );
    await hooks.afterTerminalReceiptInstalled?.({ root, receiptPath: portableReceipt });
    const archivePath = `${RUNTIME_DIRECTORY}/archive/${active.runId}-g${String(generation).padStart(6, "0")}-close.json`;
    const archive = buildTerminalArchive(
      active,
      "close",
      null,
      changes,
      portableReceipt,
      installedReceipt.fileSha256,
    );
    await installOrReuseArtifact(paths, archivePath, archive, strictArchive);
    await hooks.afterArchiveInstalled?.({ root, archivePath });
    await rm(paths.active);
    return {
      schemaVersion: AUTOPILOT_RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "close",
      state: terminalState,
      runId: active.runId,
      taskId: active.taskId,
      generation,
      receipt: portableReceipt,
      archive: archivePath,
      externalOutcomeAchieved: false,
      reviewerAccepted: false,
      merged: false,
      closureScope: "frozen-acceptance-artifact",
      liveWorktreeFrozen: false,
      acceptanceArtifact: active.acceptanceArtifact,
      acceptanceArtifactSha256: active.acceptanceArtifactSha256,
    };
  });
}

async function parkOperation(rootOption, taskId, reason) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    const active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(active.state)) {
      throw new AutopilotError("park-state-invalid", "accepted work must be closed, not parked");
    }
    let loaded = null;
    let bindingError = null;
    try {
      loaded = await assertActiveBinding(root, active);
    } catch (error) {
      bindingError = error;
    }
    const recoverableDrift = bindingError instanceof AutopilotError
      && new Set(["claimed-head-changed", "task-input-changed"]).has(bindingError.code);
    if (bindingError && !recoverableDrift) throw bindingError;
    const declaredStopConditions = recoverableDrift
      ? active.stopConditions
      : loaded.task.stopConditions;
    if (!declaredStopConditions.includes(reason)) {
      throw new AutopilotError("undeclared-park-reason", "park reason must be declared by the claim-bound TaskSpec");
    }
    const generation = active.generation + 1;
    const portableReceipt = terminalReceiptPath(active, "park");
    const terminalReceipt = buildTerminalReceipt(active, "park", reason, []);
    const installedReceipt = await installOrReuseArtifact(
      paths,
      portableReceipt,
      terminalReceipt,
      strictRuntimeReceipt,
      true,
    );
    const archivePath = `${RUNTIME_DIRECTORY}/archive/${active.runId}-g${String(generation).padStart(6, "0")}-park.json`;
    const archive = buildTerminalArchive(
      active,
      "park",
      reason,
      [],
      portableReceipt,
      installedReceipt.fileSha256,
    );
    await installOrReuseArtifact(paths, archivePath, archive, strictArchive);
    await rm(paths.active);
    return {
      schemaVersion: AUTOPILOT_RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "park",
      state: "PARKED",
      runId: active.runId,
      taskId: active.taskId,
      generation,
      receipt: portableReceipt,
      archive: archivePath,
      externalOutcomeAchieved: false,
      reviewerAccepted: false,
      merged: false,
    };
  });
}

export function closeTask(rootOption, taskId, hooks = {}) {
  return closeOperation(rootOption, taskId, hooks);
}

export function parkTask(rootOption, taskId, reason) {
  return parkOperation(rootOption, taskId, reason);
}
