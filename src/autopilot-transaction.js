import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { TextDecoder } from "node:util";
import {
  assertCleanGitRepository,
  assertRuntimeIgnored,
  AutopilotError,
  bindInputsToHead,
  loadAutopilotTask,
  loadAutopilotTaskFromBindings,
  safeGitEnvironment,
  sha256,
} from "./autopilot.js";
import {
  canonicalSha256,
  codexProducerPrompt,
  codexProducerSourceBindingSha256,
  parseJsonWithUniqueKeys,
  validateCodexProducerReceipt,
  validateProjectConfig,
  validateTaskSpec,
} from "./autopilot-spec.js";
import { advanceBoundPatch, produceCodexPatch } from "./autopilot-executor.js";
import {
  closeTask,
  exportClosedEvidence,
  statusTask,
  verifyExportedEvidence,
  verifyExportedEvidenceBytes,
} from "./autopilot-runtime.js";
import { VERSION } from "./version.js";

export const AUTOPILOT_TRANSACTION_SCHEMA = "system-design-workbench.autopilot-transaction.v1";
export const AUTOPILOT_TRANSACTION_DECISION_SCHEMA = "system-design-workbench.autopilot-candidate-decision.v1";
export const AUTOPILOT_TRANSACTION_EVENT_SCHEMA = "system-design-workbench.autopilot-transaction-event.v1";
export const AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3 = "system-design-workbench.autopilot-evidence-bundle.v3";

const RESULT_SCHEMA = "system-design-workbench.autopilot-result.v1";
const TRANSACTIONS = ".autopilot/transactions";
const ACTIVE = `${TRANSACTIONS}/active.json`;
const LOCK = `${TRANSACTIONS}/transaction.lock`;
const LOCK_OWNER = `${LOCK}/owner.json`;
const LOCK_OWNER_SCHEMA = "system-design-workbench.autopilot-transaction-lock-owner.v1";
const LOCK_RECOVERY_SCHEMA = "system-design-workbench.autopilot-transaction-lock-recovery.v1";
const MAX_JSON_BYTES = 256 * 1024;
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/u;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REASON = /^[a-z][a-z0-9-]{0,63}$/u;
const STATES = new Set([
  "STARTING",
  "PRODUCING",
  "PRODUCER_OUTCOME_UNKNOWN",
  "CANDIDATE_REVIEW_REQUIRED",
  "CANDIDATE_REJECTED",
  "TASK_INSTALL_COMMIT_REQUIRED",
  "FROZEN_REVIEW_REQUIRED",
  "PRODUCT_COMMIT_REQUIRED",
]);
const TERMINAL_STATES = new Set([
  "PRODUCER_OUTCOME_UNKNOWN",
  "CANDIDATE_REJECTED",
  "PRODUCT_COMMIT_REQUIRED",
]);
const STATE_FIELDS = [
  "schemaVersion",
  "transactionId",
  "taskId",
  "state",
  "generation",
  "sourceHead",
  "projectHash",
  "sourceTaskHash",
  "sourceBindings",
  "controllerSourceManifest",
  "candidate",
  "decision",
  "installedHead",
  "runId",
  "reviewSnapshotSha256",
  "evidence",
  "lastEvent",
  "lastEventSha256",
];
const BINDING_FIELDS = ["path", "fileSha256", "gitBlobOid", "canonicalSha256"];
const CANDIDATE_FIELDS = [
  "manifest",
  "patch",
  "readyTask",
  "producerReceipt",
  "patchSha256",
  "patchBytes",
  "readyTaskSha256",
  "producerReceiptSha256",
  "candidateSnapshotSha256",
];
const CANDIDATE_MANIFEST_FIELDS = [
  "schemaVersion",
  "transactionId",
  "taskId",
  "sourceHead",
  "projectHash",
  "sourceTaskHash",
  "sourceBindings",
  "controllerSourceManifest",
  "patchSha256",
  "patchBytes",
  "readyTaskSha256",
  "producerReceiptSha256",
  "candidateSnapshotSha256",
];
const DECISION_BINDING_FIELDS = ["path", "sha256", "disposition", "reasonCodes"];
const EVIDENCE_BINDING_FIELDS = ["path"];
const EVENT_FIELDS = [
  "schemaVersion",
  "transactionId",
  "taskId",
  "generation",
  "fromState",
  "toState",
  "previousEvent",
  "previousEventSha256",
  "bindingsSha256",
];
const V3_FIELDS = [
  "schemaVersion",
  "toolVersion",
  "transactionId",
  "taskId",
  "state",
  "sourceHead",
  "installedHead",
  "candidateSnapshotSha256",
  "transactionState",
  "transactionEvents",
  "candidateManifest",
  "candidatePatch",
  "readyTask",
  "producerReceipt",
  "candidateDecision",
  "closedEvidence",
  "boundaries",
];
const V3_BOUNDARY_FIELDS = [
  "transactionEventClosureProven",
  "candidateBindingProven",
  "readyTaskBindingProven",
  "producerReceiptBindingProven",
  "sourceIntentBindingProven",
  "runArchiveAssociationProven",
  "reviewDecisionRecorded",
  "reviewGateControllerSourceManifestBound",
  "lineageControllerSourceManifestBound",
  "controllerExecutionProven",
  "controllerGitMembershipProven",
  "reviewerAccepted",
  "humanPresenceProven",
  "reviewerIdentityRecorded",
  "reviewAuthorizationProven",
  "externalOutcomeAchieved",
  "signed",
  "attested",
  "merged",
  "pushed",
  "released",
];

function exactObject(value, fields) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function portablePath(value) {
  return typeof value === "string"
    && value !== ""
    && value === value.trim()
    && !value.startsWith("/")
    && !value.includes("\\")
    && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`));
}

function strictBinding(value) {
  return exactObject(value, BINDING_FIELDS)
    && portablePath(value.path)
    && HASH.test(value.fileSha256)
    && OID.test(value.gitBlobOid)
    && HASH.test(value.canonicalSha256);
}

function strictCandidate(value, transactionId) {
  if (value === null) return null;
  const prefix = `${TRANSACTIONS}/${transactionId}/`;
  const valid = exactObject(value, CANDIDATE_FIELDS)
    && [value.manifest, value.patch, value.readyTask, value.producerReceipt]
      .every((path) => portablePath(path) && path.startsWith(prefix))
    && HASH.test(value.patchSha256)
    && Number.isInteger(value.patchBytes)
    && value.patchBytes > 0
    && value.patchBytes <= MAX_PATCH_BYTES
    && HASH.test(value.readyTaskSha256)
    && HASH.test(value.producerReceiptSha256)
    && HASH.test(value.candidateSnapshotSha256);
  if (!valid) throw new AutopilotError("transaction-state-invalid", "transaction candidate binding is invalid");
  return value;
}

function strictDecisionBinding(value, transactionId) {
  if (value === null) return null;
  const valid = exactObject(value, DECISION_BINDING_FIELDS)
    && portablePath(value.path)
    && value.path.startsWith(`${TRANSACTIONS}/${transactionId}/decisions/`)
    && HASH.test(value.sha256)
    && new Set(["proceed-to-task-install", "reject-candidate"]).has(value.disposition)
    && Array.isArray(value.reasonCodes)
    && value.reasonCodes.length <= 8
    && value.reasonCodes.every((code) => REASON.test(code));
  if (!valid) throw new AutopilotError("transaction-state-invalid", "transaction decision binding is invalid");
  return value;
}

function strictEvidenceBinding(value, transactionId) {
  if (value === null) return null;
  const valid = exactObject(value, EVIDENCE_BINDING_FIELDS)
    && portablePath(value.path)
    && value.path.startsWith(`${TRANSACTIONS}/${transactionId}/evidence/`);
  if (!valid) throw new AutopilotError("transaction-state-invalid", "transaction evidence binding is invalid");
  return value;
}

function strictState(value) {
  const valid = exactObject(value, STATE_FIELDS)
    && value.schemaVersion === AUTOPILOT_TRANSACTION_SCHEMA
    && UUID.test(value.transactionId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(value.taskId)
    && STATES.has(value.state)
    && Number.isInteger(value.generation)
    && value.generation >= 0
    && OID.test(value.sourceHead)
    && HASH.test(value.projectHash)
    && HASH.test(value.sourceTaskHash)
    && Array.isArray(value.sourceBindings)
    && value.sourceBindings.length === 2
    && value.sourceBindings.every(strictBinding)
    && exactObject(value.controllerSourceManifest, ["toolVersion", "manifestSha256", "sourceSetSha256"])
    && typeof value.controllerSourceManifest.toolVersion === "string"
    && HASH.test(value.controllerSourceManifest.manifestSha256)
    && HASH.test(value.controllerSourceManifest.sourceSetSha256)
    && (value.installedHead === null || OID.test(value.installedHead))
    && (value.runId === null || UUID.test(value.runId))
    && (value.reviewSnapshotSha256 === null || HASH.test(value.reviewSnapshotSha256))
    && (value.lastEvent === null || (portablePath(value.lastEvent)
      && value.lastEvent.startsWith(`${TRANSACTIONS}/${value.transactionId}/events/`)))
    && (value.lastEventSha256 === null || HASH.test(value.lastEventSha256));
  if (!valid) throw new AutopilotError("transaction-state-invalid", "transaction state failed strict validation");
  strictCandidate(value.candidate, value.transactionId);
  strictDecisionBinding(value.decision, value.transactionId);
  strictEvidenceBinding(value.evidence, value.transactionId);
  if ((value.generation === 0) !== (value.lastEvent === null || value.lastEventSha256 === null)) {
    throw new AutopilotError("transaction-state-invalid", "transaction event head is invalid");
  }
  return value;
}

function canonicalBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function sameDirectoryIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function readStable(path, maximum, code, mode = null) {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum) || (mode !== null && Number(before.mode & 0o777n) !== mode)) {
      throw new Error("unsafe file");
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) throw new Error("short read");
      offset += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!sameFileIdentity(before, after)) {
      throw new Error("file changed");
    }
    return bytes;
  } catch {
    throw new AutopilotError(code, "transaction artifact failed bounded stable-file validation");
  } finally {
    await handle?.close();
  }
}

async function ensureCanonicalDirectory(root, portableDirectory, create) {
  if (portableDirectory !== "" && !portablePath(portableDirectory)) {
    throw new AutopilotError("transaction-runtime-invalid", "transaction directory path is invalid");
  }
  let current = root;
  for (const segment of portableDirectory === "" ? [] : portableDirectory.split("/")) {
    current = join(current, segment);
    let details;
    try {
      details = await lstat(current, { bigint: true });
    } catch (error) {
      if (!create || error.code !== "ENOENT") {
        throw new AutopilotError("transaction-runtime-invalid", "transaction directory is missing or unsafe");
      }
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (mkdirError.code !== "EEXIST") {
          throw new AutopilotError("transaction-runtime-invalid", "transaction directory could not be created safely");
        }
      }
      details = await lstat(current, { bigint: true });
    }
    if (!details.isDirectory() || details.isSymbolicLink() || await realpath(current) !== current || !isInside(root, current)) {
      throw new AutopilotError("transaction-runtime-invalid", "transaction directory is not canonical");
    }
  }
  const final = await lstat(current, { bigint: true });
  return { path: current, details: final };
}

async function readInternal(root, portable, maximum, code, mode = 0o600) {
  if (!portablePath(portable) || !portable.startsWith(`${TRANSACTIONS}/`)) {
    throw new AutopilotError(code, "transaction artifact path is invalid");
  }
  const parentPortable = dirname(portable) === "." ? "" : dirname(portable);
  const beforeParent = await ensureCanonicalDirectory(root, parentPortable, false);
  const path = join(root, portable);
  let lexical;
  try {
    const details = await lstat(path, { bigint: true });
    lexical = await realpath(path);
    if (!details.isFile() || details.isSymbolicLink() || lexical !== path || !isInside(root, lexical)) throw new Error("unsafe");
  } catch {
    throw new AutopilotError(code, "transaction artifact is missing or unsafe");
  }
  const bytes = await readStable(path, maximum, code, mode);
  const afterParent = await ensureCanonicalDirectory(root, parentPortable, false);
  if (!sameDirectoryIdentity(beforeParent.details, afterParent.details) || await realpath(path) !== path) {
    throw new AutopilotError(code, "transaction artifact parent changed during read");
  }
  return bytes;
}

function parseCanonicalJson(bytes, code) {
  let value;
  try {
    value = parseJsonWithUniqueKeys(bytes.toString("utf8"));
    if (!bytes.equals(canonicalBytes(value))) throw new Error("not canonical");
  } catch {
    throw new AutopilotError(code, "transaction JSON artifact must be unique-key canonical JSON");
  }
  return value;
}

function parseStrictJsonBytes(bytes, code) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return parseJsonWithUniqueKeys(text);
  } catch {
    throw new AutopilotError(code, "transaction evidence contains invalid strict JSON");
  }
}

async function appendInternal(root, portable, bytes, mode = 0o600) {
  if (!portablePath(portable) || !portable.startsWith(`${TRANSACTIONS}/`)) {
    throw new AutopilotError("transaction-artifact-write-failed", "transaction artifact path is invalid");
  }
  const parentPortable = dirname(portable) === "." ? "" : dirname(portable);
  const parent = await ensureCanonicalDirectory(root, parentPortable, true);
  const path = join(root, portable);
  const temporary = join(parent.path, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode });
    await chmod(temporary, mode);
    const installedParent = await ensureCanonicalDirectory(root, parentPortable, false);
    if (!sameDirectoryIdentity(parent.details, installedParent.details)) {
      throw new AutopilotError("transaction-parent-changed", "transaction artifact parent changed before installation");
    }
    await link(temporary, path);
    const finalParent = await ensureCanonicalDirectory(root, parentPortable, false);
    if (!sameDirectoryIdentity(parent.details, finalParent.details)) {
      throw new AutopilotError("transaction-parent-changed", "transaction artifact parent changed during installation");
    }
    const installed = await readInternal(root, portable, Math.max(bytes.length, 1), "transaction-artifact-write-failed", mode);
    if (!installed.equals(bytes)) throw new AutopilotError("transaction-artifact-write-failed", "transaction artifact bytes differ after installation");
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    if (error.code === "EEXIST") {
      throw new AutopilotError("transaction-artifact-collision", "transaction artifact already exists");
    }
    throw new AutopilotError("transaction-artifact-write-failed", "transaction artifact could not be installed");
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function appendExternal(path, bytes, mode = 0o600) {
  const parent = dirname(path);
  const before = await lstat(parent, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink() || await realpath(parent) !== parent) {
    throw new AutopilotError("unsafe-evidence-output", "evidence output parent is not canonical");
  }
  const temporary = join(parent, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode });
    const beforeLink = await lstat(parent, { bigint: true });
    if (!sameDirectoryIdentity(before, beforeLink) || await realpath(parent) !== parent) {
      throw new AutopilotError("unsafe-evidence-output", "evidence output parent changed before installation");
    }
    await link(temporary, path);
    const afterLink = await lstat(parent, { bigint: true });
    if (!sameDirectoryIdentity(before, afterLink) || await realpath(parent) !== parent) {
      throw new AutopilotError("unsafe-evidence-output", "evidence output parent changed during installation");
    }
    const installed = await readStable(path, Math.max(bytes.length, 1), "evidence-output-invalid", mode);
    if (!installed.equals(bytes)) throw new AutopilotError("evidence-output-invalid", "evidence output differs after installation");
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    if (error.code === "EEXIST") throw new AutopilotError("evidence-output-exists", "transaction evidence output already exists");
    throw new AutopilotError("evidence-output-write-failed", "transaction evidence output could not be installed");
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function replaceActive(root, state) {
  strictState(state);
  const parentPortable = dirname(ACTIVE);
  const parent = await ensureCanonicalDirectory(root, parentPortable, false);
  const path = join(root, ACTIVE);
  const temporary = join(parent.path, `.active-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(temporary, canonicalBytes(state), { flag: "wx", mode: 0o600 });
    const beforeRename = await ensureCanonicalDirectory(root, parentPortable, false);
    if (!sameDirectoryIdentity(parent.details, beforeRename.details)) throw new AutopilotError("transaction-parent-changed", "active parent changed");
    await rename(temporary, path);
    const afterRename = await ensureCanonicalDirectory(root, parentPortable, false);
    if (!sameDirectoryIdentity(parent.details, afterRename.details)) throw new AutopilotError("transaction-parent-changed", "active parent changed");
    await readInternal(root, ACTIVE, MAX_JSON_BYTES, "transaction-state-invalid", 0o600);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function ensureTransactionRoot(root) {
  assertRuntimeIgnored(root, ".autopilot");
  await ensureCanonicalDirectory(root, ".autopilot", true);
  await ensureCanonicalDirectory(root, TRANSACTIONS, true);
}

function strictLockOwner(value) {
  if (!exactObject(value, ["schemaVersion", "pid", "nonce"])
    || value.schemaVersion !== LOCK_OWNER_SCHEMA
    || !Number.isInteger(value.pid)
    || value.pid <= 0
    || value.pid > 2 ** 31 - 1
    || !UUID.test(value.nonce)) {
    throw new AutopilotError("transaction-lock-invalid", "transaction lock owner is invalid");
  }
  return value;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function createLock(root) {
  const owner = { schemaVersion: LOCK_OWNER_SCHEMA, pid: process.pid, nonce: randomUUID() };
  const stagingPortable = `${TRANSACTIONS}/.lock-new-${owner.nonce}`;
  const staging = join(root, stagingPortable);
  const parent = await ensureCanonicalDirectory(root, TRANSACTIONS, false);
  try {
    await mkdir(staging, { mode: 0o700 });
    await ensureCanonicalDirectory(root, stagingPortable, false);
    await writeFile(join(staging, "owner.json"), canonicalBytes(owner), { flag: "wx", mode: 0o600 });
    const beforeRename = await ensureCanonicalDirectory(root, TRANSACTIONS, false);
    if (!sameDirectoryIdentity(parent.details, beforeRename.details)) throw new AutopilotError("transaction-parent-changed", "lock parent changed");
    await rename(staging, join(root, LOCK));
    const installed = strictLockOwner(parseCanonicalJson(
      await readInternal(root, LOCK_OWNER, MAX_JSON_BYTES, "transaction-lock-invalid", 0o600),
      "transaction-lock-invalid",
    ));
    if (canonicalSha256(installed) !== canonicalSha256(owner)) {
      throw new AutopilotError("transaction-lock-invalid", "installed lock owner differs");
    }
    return owner;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (new Set(["EEXIST", "ENOTEMPTY"]).has(error.code)) return null;
    throw error;
  }
}

async function recoverStaleLock(root, staleOwner) {
  const recovery = {
    schemaVersion: LOCK_RECOVERY_SCHEMA,
    ownerNonce: staleOwner.nonce,
    recoveryPid: process.pid,
    recoveryNonce: randomUUID(),
  };
  const tombstone = `${TRANSACTIONS}/lock-recovery-${staleOwner.nonce}.json`;
  try {
    await appendInternal(root, tombstone, canonicalBytes(recovery));
  } catch (error) {
    if (error instanceof AutopilotError && error.code === "transaction-artifact-collision") {
      throw new AutopilotError("transaction-locked", "another process owns stale-lock recovery");
    }
    throw error;
  }
  const current = strictLockOwner(parseCanonicalJson(
    await readInternal(root, LOCK_OWNER, MAX_JSON_BYTES, "transaction-lock-invalid", 0o600),
    "transaction-lock-invalid",
  ));
  if (current.nonce !== staleOwner.nonce || current.pid !== staleOwner.pid || processIsAlive(current.pid)) {
    throw new AutopilotError("transaction-locked", "transaction lock changed during recovery");
  }
  const stalePortable = `${TRANSACTIONS}/.lock-stale-${staleOwner.nonce}-${recovery.recoveryNonce}`;
  await rename(join(root, LOCK), join(root, stalePortable));
  const owner = await createLock(root);
  if (owner === null) throw new AutopilotError("transaction-locked", "another process acquired the transaction lock");
  await rm(join(root, stalePortable), { recursive: true, force: true });
  return owner;
}

async function acquireLock(root) {
  const fresh = await createLock(root);
  if (fresh !== null) return fresh;
  const owner = strictLockOwner(parseCanonicalJson(
    await readInternal(root, LOCK_OWNER, MAX_JSON_BYTES, "transaction-lock-invalid", 0o600),
    "transaction-lock-invalid",
  ));
  if (processIsAlive(owner.pid)) throw new AutopilotError("transaction-locked", "another live transaction operation is active");
  return recoverStaleLock(root, owner);
}

async function releaseLock(root, owner) {
  let current;
  try {
    current = strictLockOwner(parseCanonicalJson(
      await readInternal(root, LOCK_OWNER, MAX_JSON_BYTES, "transaction-lock-invalid", 0o600),
      "transaction-lock-invalid",
    ));
  } catch {
    return;
  }
  if (current.pid !== owner.pid || current.nonce !== owner.nonce) return;
  const released = `${TRANSACTIONS}/.lock-release-${owner.nonce}`;
  try {
    await rename(join(root, LOCK), join(root, released));
    await rm(join(root, released), { recursive: true, force: true });
  } catch {
    // A lock that cannot be released remains fail-closed for later owner-aware recovery.
  }
}

async function withLock(root, callback) {
  await ensureTransactionRoot(root);
  const owner = await acquireLock(root);
  try {
    return await callback();
  } finally {
    await releaseLock(root, owner);
  }
}

async function readActive(root, required = true) {
  const path = join(root, ACTIVE);
  try {
    const bytes = await readInternal(root, ACTIVE, MAX_JSON_BYTES, "transaction-state-invalid", 0o600);
    const state = strictState(parseCanonicalJson(bytes, "transaction-state-invalid"));
    await validatePersistedState(root, state);
    return state;
  } catch (error) {
    if (!required && error instanceof AutopilotError) {
      try {
        await lstat(path);
      } catch (missing) {
        if (missing.code === "ENOENT") return null;
      }
    }
    throw error;
  }
}

function eventPath(state, generation) {
  return `${TRANSACTIONS}/${state.transactionId}/events/${String(generation).padStart(6, "0")}.json`;
}

function transactionBindingsSha256(state) {
  return canonicalSha256({
    sourceHead: state.sourceHead,
    projectHash: state.projectHash,
    sourceTaskHash: state.sourceTaskHash,
    sourceBindings: state.sourceBindings,
    controllerSourceManifest: state.controllerSourceManifest,
    candidate: state.candidate,
    decision: state.decision,
    installedHead: state.installedHead,
    runId: state.runId,
    reviewSnapshotSha256: state.reviewSnapshotSha256,
    evidence: state.evidence,
  });
}

function strictEvent(value) {
  const valid = exactObject(value, EVENT_FIELDS)
    && value.schemaVersion === AUTOPILOT_TRANSACTION_EVENT_SCHEMA
    && UUID.test(value.transactionId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(value.taskId)
    && Number.isInteger(value.generation)
    && value.generation >= 1
    && STATES.has(value.fromState)
    && STATES.has(value.toState)
    && (value.previousEvent === null || portablePath(value.previousEvent))
    && (value.previousEventSha256 === null || HASH.test(value.previousEventSha256))
    && HASH.test(value.bindingsSha256);
  if (!valid) throw new AutopilotError("transaction-event-invalid", "transaction event failed strict validation");
  return value;
}

function transactionStateInvalid() {
  return new AutopilotError("transaction-state-invalid", "persisted transaction state is inconsistent");
}

function expectedPersistedShape(state) {
  const shapes = {
    STARTING: {
      generation: 0, candidate: false, decision: null, installed: false, run: false, review: false, evidence: false,
      previousState: null,
    },
    PRODUCING: {
      generation: 1, candidate: false, decision: null, installed: false, run: false, review: false, evidence: false,
      previousState: "STARTING",
    },
    PRODUCER_OUTCOME_UNKNOWN: {
      generation: 2, candidate: false, decision: null, installed: false, run: false, review: false, evidence: false,
      previousState: "PRODUCING",
    },
    CANDIDATE_REVIEW_REQUIRED: {
      generation: 2, candidate: true, decision: null, installed: false, run: false, review: false, evidence: false,
      previousState: "PRODUCING",
    },
    CANDIDATE_REJECTED: {
      generation: 3, candidate: true, decision: "reject-candidate", installed: false, run: false, review: false, evidence: false,
      previousState: "CANDIDATE_REVIEW_REQUIRED",
    },
    TASK_INSTALL_COMMIT_REQUIRED: {
      generation: 3, candidate: true, decision: "proceed-to-task-install", installed: false, run: false, review: false, evidence: false,
      previousState: "CANDIDATE_REVIEW_REQUIRED",
    },
    FROZEN_REVIEW_REQUIRED: {
      generation: 4, candidate: true, decision: "proceed-to-task-install", installed: true, run: true, review: true, evidence: false,
      previousState: "TASK_INSTALL_COMMIT_REQUIRED",
    },
    PRODUCT_COMMIT_REQUIRED: {
      generation: 5, candidate: true, decision: "proceed-to-task-install", installed: true, run: true, review: true, evidence: true,
      previousState: "FROZEN_REVIEW_REQUIRED",
    },
  };
  return shapes[state.state];
}

async function validatePersistedDecision(root, state) {
  if (state.decision === null) return;
  try {
    const bytes = await readInternal(root, state.decision.path, 16 * 1024, "transaction-state-invalid", 0o600);
    const decision = strictDecision(parseCanonicalJson(bytes, "transaction-state-invalid"));
    if (sha256(bytes) !== state.decision.sha256
      || decision.transactionId !== state.transactionId
      || decision.candidateSnapshotSha256 !== state.candidate.candidateSnapshotSha256
      || decision.disposition !== state.decision.disposition
      || canonicalSha256(decision.reasonCodes) !== canonicalSha256(state.decision.reasonCodes)) {
      throw transactionStateInvalid();
    }
  } catch {
    throw transactionStateInvalid();
  }
}

async function validatePersistedState(root, state) {
  const shape = expectedPersistedShape(state);
  if (!shape
    || state.generation !== shape.generation
    || (state.candidate !== null) !== shape.candidate
    || (shape.decision === null ? state.decision !== null : state.decision?.disposition !== shape.decision)
    || (state.installedHead !== null) !== shape.installed
    || (state.runId !== null) !== shape.run
    || (state.reviewSnapshotSha256 !== null) !== shape.review
    || (state.evidence !== null) !== shape.evidence
    || (state.state === "STARTING"
      ? state.lastEvent !== null || state.lastEventSha256 !== null
      : state.lastEvent === null || state.lastEventSha256 === null)) {
    throw transactionStateInvalid();
  }
  if (state.state !== "STARTING") {
    let bytes;
    let event;
    try {
      bytes = await readInternal(root, state.lastEvent, MAX_JSON_BYTES, "transaction-state-invalid", 0o600);
      event = strictEvent(parseCanonicalJson(bytes, "transaction-state-invalid"));
    } catch {
      throw transactionStateInvalid();
    }
    if (state.lastEvent !== eventPath(state, state.generation)
      || sha256(bytes) !== state.lastEventSha256
      || event.transactionId !== state.transactionId
      || event.taskId !== state.taskId
      || event.generation !== state.generation
      || event.fromState !== shape.previousState
      || event.toState !== state.state
      || event.bindingsSha256 !== transactionBindingsSha256(state)) {
      throw transactionStateInvalid();
    }
  }
  await validatePersistedDecision(root, state);
  return state;
}

async function transition(root, current, patch) {
  const persisted = await readActive(root);
  if (canonicalSha256(persisted) !== canonicalSha256(current)) throw transactionStateInvalid();
  const next = {
    ...current,
    ...patch,
    generation: current.generation + 1,
  };
  const portable = eventPath(current, next.generation);
  const event = strictEvent({
    schemaVersion: AUTOPILOT_TRANSACTION_EVENT_SCHEMA,
    transactionId: current.transactionId,
    taskId: current.taskId,
    generation: next.generation,
    fromState: current.state,
    toState: next.state,
    previousEvent: current.lastEvent,
    previousEventSha256: current.lastEventSha256,
    bindingsSha256: transactionBindingsSha256(next),
  });
  const bytes = canonicalBytes(event);
  try {
    await appendInternal(root, portable, bytes);
  } catch (error) {
    if (!(error instanceof AutopilotError) || error.code !== "transaction-artifact-collision") throw error;
    const existing = await readInternal(root, portable, MAX_JSON_BYTES, "transaction-event-invalid", 0o600);
    if (!existing.equals(bytes)) throw error;
  }
  const installed = strictState({ ...next, lastEvent: portable, lastEventSha256: sha256(bytes) });
  await validatePersistedState(root, installed);
  await replaceActive(root, installed);
  return installed;
}

function git(root, args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: safeGitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function currentHead(root) {
  const result = git(root, ["rev-parse", "HEAD"]);
  const head = result.stdout.trim();
  if (result.status !== 0 || !OID.test(head)) throw new AutopilotError("git-head-invalid", "target HEAD is invalid");
  return head;
}

function result(state, extra = {}) {
  return {
    schemaVersion: RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: !new Set(["PRODUCER_OUTCOME_UNKNOWN", "CANDIDATE_REJECTED"]).has(state.state),
    operation: "autopilot-transaction",
    state: state.state,
    transactionId: state.transactionId,
    taskId: state.taskId,
    candidateSnapshotSha256: state.candidate?.candidateSnapshotSha256 ?? null,
    runId: state.runId,
    reviewSnapshotSha256: state.reviewSnapshotSha256,
    claims: {
      controllerInvokedAgentAtMostOnce: true,
      taskInstalled: state.installedHead !== null,
      committedByTransaction: false,
      pushed: false,
      released: false,
      externalOutcomeAchieved: false,
    },
    ...extra,
  };
}

function expectedCandidateManifest(state) {
  return {
    schemaVersion: "system-design-workbench.autopilot-transaction-candidate.v1",
    transactionId: state.transactionId,
    taskId: state.taskId,
    sourceHead: state.sourceHead,
    projectHash: state.projectHash,
    sourceTaskHash: state.sourceTaskHash,
    sourceBindings: state.sourceBindings,
    controllerSourceManifest: state.controllerSourceManifest,
    patchSha256: state.candidate.patchSha256,
    patchBytes: state.candidate.patchBytes,
    readyTaskSha256: state.candidate.readyTaskSha256,
    producerReceiptSha256: state.candidate.producerReceiptSha256,
    candidateSnapshotSha256: state.candidate.candidateSnapshotSha256,
  };
}

function strictCandidateManifest(value, state) {
  const expected = expectedCandidateManifest(state);
  if (!exactObject(value, CANDIDATE_MANIFEST_FIELDS)
    || canonicalSha256(value) !== canonicalSha256(expected)) {
    throw new AutopilotError("candidate-manifest-invalid", "candidate manifest does not exactly match transaction bindings");
  }
  return value;
}

async function validateCandidateArtifacts(root, state) {
  const candidate = strictCandidate(state.candidate, state.transactionId);
  if (candidate === null) throw new AutopilotError("candidate-incomplete", "candidate artifacts are incomplete");
  const patch = await readInternal(root, candidate.patch, candidate.patchBytes, "candidate-patch-invalid", 0o600);
  const readyBytes = await readInternal(root, candidate.readyTask, MAX_JSON_BYTES, "ready-task-invalid", 0o600);
  const receiptBytes = await readInternal(root, candidate.producerReceipt, MAX_JSON_BYTES, "producer-receipt-invalid", 0o600);
  const manifestBytes = await readInternal(root, candidate.manifest, MAX_JSON_BYTES, "candidate-manifest-invalid", 0o600);
  const readyTask = parseCanonicalJson(readyBytes, "ready-task-invalid");
  const producerReceipt = parseCanonicalJson(receiptBytes, "producer-receipt-invalid");
  const manifest = parseCanonicalJson(manifestBytes, "candidate-manifest-invalid");
  strictCandidateManifest(manifest, state);
  if (patch.length !== candidate.patchBytes || sha256(patch) !== candidate.patchSha256
    || canonicalSha256(readyTask) !== candidate.readyTaskSha256
    || canonicalSha256(producerReceipt) !== candidate.producerReceiptSha256
  ) {
    throw new AutopilotError("candidate-binding-invalid", "candidate artifact closure is invalid");
  }
  const source = loadAutopilotTaskFromBindings(
    root,
    state.taskId,
    state.sourceHead,
    state.sourceBindings.map(({ canonicalSha256: ignored, ...binding }) => binding),
    state.projectHash,
    state.sourceTaskHash,
  );
  const taskValidation = validateTaskSpec(readyTask, source.project);
  if (!taskValidation.valid || canonicalSha256(taskValidation.task) !== candidate.readyTaskSha256
    || taskValidation.task.status !== "READY"
    || taskValidation.task.execution.kind !== "prepared-bound-patch-v1"
    || taskValidation.task.execution.patchSha256 !== candidate.patchSha256
    || taskValidation.task.execution.patchBytes !== candidate.patchBytes
    || taskValidation.task.execution.preparation.sourceHead !== state.sourceHead
    || taskValidation.task.execution.preparation.candidateSnapshotSha256 !== candidate.candidateSnapshotSha256) {
    throw new AutopilotError("ready-task-invalid", "ready TaskSpec does not close the candidate transformation");
  }
  const sourceBindingSha256 = codexProducerSourceBindingSha256(
    state.sourceHead,
    state.sourceBindings[0],
    state.sourceBindings[1],
  );
  const producer = validateCodexProducerReceipt(producerReceipt, source.project, {
    sourceBindingSha256,
    promptSha256: sha256(codexProducerPrompt(source.project, source.task, sourceBindingSha256)),
    patchSha256: candidate.patchSha256,
    patchBytes: candidate.patchBytes,
    candidateSnapshotSha256: candidate.candidateSnapshotSha256,
  });
  if (!producer.valid || canonicalSha256(producer.receipt) !== candidate.producerReceiptSha256
    || canonicalSha256(taskValidation.task.execution.preparation.producer) !== candidate.producerReceiptSha256) {
    throw new AutopilotError("producer-receipt-invalid", "producer receipt does not bind the candidate");
  }
  return { patch, readyTask: taskValidation.task, producerReceipt: producer.receipt, manifest };
}

async function installCandidate(root, state, produced) {
  if (produced?.state !== "CANDIDATE_PRODUCED_NOT_AUTHORIZED"
    || produced.taskId !== state.taskId
    || produced.claims?.repositoryWrites !== false
    || produced.claims?.runtimeWrites !== false
    || produced.claims?.taskInstalled !== false
    || produced.claims?.patchApplied !== false
    || produced.claims?.committed !== false
    || produced.claims?.pushed !== false) {
    throw new AutopilotError("producer-result-invalid", "producer result exceeded the transaction contract");
  }
  let patch;
  try {
    patch = Buffer.from(produced.patchBase64, "base64");
    if (patch.toString("base64") !== produced.patchBase64) throw new Error("non-canonical base64");
  } catch {
    throw new AutopilotError("producer-result-invalid", "producer patch encoding is invalid");
  }
  const candidate = {
    manifest: `${TRANSACTIONS}/${state.transactionId}/candidate/manifest.json`,
    patch: `${TRANSACTIONS}/${state.transactionId}/candidate/candidate.patch`,
    readyTask: `${TRANSACTIONS}/${state.transactionId}/candidate/ready-task.json`,
    producerReceipt: `${TRANSACTIONS}/${state.transactionId}/candidate/producer-receipt.json`,
    patchSha256: sha256(patch),
    patchBytes: patch.length,
    readyTaskSha256: canonicalSha256(produced.readyTask),
    producerReceiptSha256: canonicalSha256(produced.producerReceipt),
    candidateSnapshotSha256: produced.producerReceipt?.candidateSnapshotSha256,
  };
  strictCandidate(candidate, state.transactionId);
  const manifest = expectedCandidateManifest({ ...state, candidate });
  await appendInternal(root, candidate.patch, patch);
  await appendInternal(root, candidate.readyTask, canonicalBytes(produced.readyTask));
  await appendInternal(root, candidate.producerReceipt, canonicalBytes(produced.producerReceipt));
  await appendInternal(root, candidate.manifest, canonicalBytes(manifest));
  const withCandidate = strictState({ ...state, candidate });
  await validateCandidateArtifacts(root, withCandidate);
  return transition(root, state, { state: "CANDIDATE_REVIEW_REQUIRED", candidate });
}

async function recoverInstalledCandidate(root, state) {
  const manifestPath = `${TRANSACTIONS}/${state.transactionId}/candidate/manifest.json`;
  let bytes;
  try {
    bytes = await readInternal(root, manifestPath, MAX_JSON_BYTES, "candidate-incomplete", 0o600);
  } catch {
    return null;
  }
  const manifest = parseCanonicalJson(bytes, "candidate-manifest-invalid");
  const candidate = strictCandidate({
    manifest: manifestPath,
    patch: `${TRANSACTIONS}/${state.transactionId}/candidate/candidate.patch`,
    readyTask: `${TRANSACTIONS}/${state.transactionId}/candidate/ready-task.json`,
    producerReceipt: `${TRANSACTIONS}/${state.transactionId}/candidate/producer-receipt.json`,
    patchSha256: manifest.patchSha256,
    patchBytes: manifest.patchBytes,
    readyTaskSha256: manifest.readyTaskSha256,
    producerReceiptSha256: manifest.producerReceiptSha256,
    candidateSnapshotSha256: manifest.candidateSnapshotSha256,
  }, state.transactionId);
  const recovered = strictState({ ...state, candidate });
  await validateCandidateArtifacts(root, recovered);
  return candidate;
}

export async function startAutopilotTransaction(rootOption, taskId) {
  const loaded = await loadAutopilotTask(rootOption, taskId);
  return withLock(loaded.root, async () => {
    const previous = await readActive(loaded.root, false);
    if (previous !== null && !TERMINAL_STATES.has(previous.state)) {
      throw new AutopilotError("active-transaction-exists", "repository already has an active transaction");
    }
    if (loaded.task.status !== "DRAFT" || loaded.task.execution.kind !== "codex-patch-intent-v1") {
      throw new AutopilotError("transaction-intent-required", "transaction requires one committed DRAFT codex-patch-intent-v1");
    }
    const sourceHead = await assertCleanGitRepository(loaded.root);
    const bindings = bindInputsToHead(loaded, sourceHead).map((binding, index) => ({
      ...binding,
      canonicalSha256: index === 0 ? loaded.projectHash : loaded.taskHash,
    }));
    if (loaded.project.schemaVersion !== "system-design-workbench.autopilot-project.v2") {
      throw new AutopilotError("transaction-project-invalid", "transaction requires project v2 review policy");
    }
    const state = strictState({
      schemaVersion: AUTOPILOT_TRANSACTION_SCHEMA,
      transactionId: randomUUID(),
      taskId,
      state: "STARTING",
      generation: 0,
      sourceHead,
      projectHash: loaded.projectHash,
      sourceTaskHash: loaded.taskHash,
      sourceBindings: bindings,
      controllerSourceManifest: loaded.project.controllerSourceManifest,
      candidate: null,
      decision: null,
      installedHead: null,
      runId: null,
      reviewSnapshotSha256: null,
      evidence: null,
      lastEvent: null,
      lastEventSha256: null,
    });
    await appendInternal(loaded.root, `${TRANSACTIONS}/${state.transactionId}/transaction.json`, canonicalBytes(state));
    if (previous === null) await appendInternal(loaded.root, ACTIVE, canonicalBytes(state));
    else await replaceActive(loaded.root, state);
    const producing = await transition(loaded.root, state, { state: "PRODUCING" });
    return result(await installCandidate(loaded.root, producing, await produceCodexPatch(loaded.root, taskId)));
  });
}

function strictDecision(value) {
  const valid = exactObject(value, [
    "schemaVersion",
    "transactionId",
    "candidateSnapshotSha256",
    "disposition",
    "reasonCodes",
  ])
    && value.schemaVersion === AUTOPILOT_TRANSACTION_DECISION_SCHEMA
    && UUID.test(value.transactionId)
    && HASH.test(value.candidateSnapshotSha256)
    && new Set(["proceed-to-task-install", "reject-candidate"]).has(value.disposition)
    && Array.isArray(value.reasonCodes)
    && value.reasonCodes.length <= 8
    && new Set(value.reasonCodes).size === value.reasonCodes.length
    && value.reasonCodes.every((code) => REASON.test(code))
    && value.reasonCodes.join("\0") === [...value.reasonCodes].sort().join("\0")
    && (value.disposition === "proceed-to-task-install" ? value.reasonCodes.length === 0 : value.reasonCodes.length >= 1);
  if (!valid) throw new AutopilotError("candidate-decision-invalid", "candidate decision failed strict validation");
  return value;
}

async function readOutsideInput(root, inputOption, maximum, code) {
  const input = resolve(inputOption ?? "");
  const parent = dirname(input);
  try {
    const parentDetails = await lstat(parent);
    const details = await lstat(input);
    if (!parentDetails.isDirectory() || parentDetails.isSymbolicLink() || await realpath(parent) !== parent
      || !details.isFile() || details.isSymbolicLink() || await realpath(input) !== input || isInside(root, input)) {
      throw new Error("unsafe input");
    }
  } catch {
    throw new AutopilotError(code, "input must be an outside-target canonical ordinary file");
  }
  return readStable(input, maximum, code);
}

async function resolveEvidenceOutput(root, outputOption, allowExisting = false) {
  if (typeof outputOption !== "string" || outputOption === "") {
    throw new AutopilotError("missing-evidence-output", "reviewed transaction resume requires --evidence-output", { usage: true });
  }
  const output = resolve(outputOption);
  const parent = dirname(output);
  try {
    const details = await lstat(parent);
    if (!details.isDirectory() || details.isSymbolicLink() || await realpath(parent) !== parent || isInside(root, output)) {
      throw new Error("unsafe output");
    }
  } catch (error) {
    throw new AutopilotError("unsafe-evidence-output", "transaction evidence output parent must be canonical and outside target");
  }
  try {
    const details = await lstat(output);
    if (!details.isFile() || details.isSymbolicLink() || await realpath(output) !== output) {
      throw new AutopilotError("unsafe-evidence-output", "transaction evidence output must be an ordinary canonical file");
    }
    if (!allowExisting) throw new AutopilotError("evidence-output-exists", "transaction evidence output already exists");
    return { path: output, exists: true };
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    if (error.code !== "ENOENT") throw new AutopilotError("unsafe-evidence-output", "transaction evidence output is unsafe");
  }
  return { path: output, exists: false };
}

async function installExternalEvidence(root, state, outputOption) {
  if (outputOption === null || outputOption === undefined) return null;
  const output = await resolveEvidenceOutput(root, outputOption, true);
  const bytes = await readInternal(root, state.evidence.path, MAX_BUNDLE_BYTES, "evidence-bundle-invalid", 0o600);
  if (output.exists) {
    const existing = await readStable(output.path, MAX_BUNDLE_BYTES, "evidence-output-invalid", 0o600);
    if (!existing.equals(bytes)) throw new AutopilotError("evidence-output-exists", "transaction evidence output contains different bytes");
  } else {
    await appendExternal(output.path, bytes);
  }
  return { bytes: bytes.length, sha256: sha256(bytes), reused: output.exists };
}

export async function recordAutopilotCandidateDecision(rootOption, inputOption) {
  const root = await realpath(resolve(rootOption));
  return withLock(root, async () => {
    const state = await readActive(root);
    if (state.state !== "CANDIDATE_REVIEW_REQUIRED") {
      throw new AutopilotError("candidate-decision-state-invalid", "candidate decision requires CANDIDATE_REVIEW_REQUIRED");
    }
    await validateCandidateArtifacts(root, state);
    const bytes = await readOutsideInput(root, inputOption, 16 * 1024, "candidate-decision-invalid");
    const decision = strictDecision(parseCanonicalJson(bytes, "candidate-decision-invalid"));
    if (decision.transactionId !== state.transactionId
      || decision.candidateSnapshotSha256 !== state.candidate.candidateSnapshotSha256) {
      throw new AutopilotError("candidate-decision-mismatch", "candidate decision does not match the active candidate");
    }
    const digest = sha256(bytes);
    const portable = `${TRANSACTIONS}/${state.transactionId}/decisions/${digest}.json`;
    try {
      await appendInternal(root, portable, bytes);
    } catch (error) {
      if (!(error instanceof AutopilotError) || error.code !== "transaction-artifact-collision") throw error;
      const existing = await readInternal(root, portable, 16 * 1024, "candidate-decision-invalid", 0o600);
      if (!existing.equals(bytes)) throw error;
    }
    const finalInput = await readOutsideInput(root, inputOption, 16 * 1024, "candidate-decision-invalid");
    if (sha256(finalInput) !== digest || !finalInput.equals(bytes)) {
      throw new AutopilotError("candidate-decision-changed", "candidate decision changed while it was recorded");
    }
    const binding = {
      path: portable,
      sha256: digest,
      disposition: decision.disposition,
      reasonCodes: decision.reasonCodes,
    };
    const next = await transition(root, state, {
      state: decision.disposition === "proceed-to-task-install" ? "TASK_INSTALL_COMMIT_REQUIRED" : "CANDIDATE_REJECTED",
      decision: binding,
    });
    return result(next, { disposition: decision.disposition, reasonCodes: decision.reasonCodes });
  });
}

async function validateInstallation(root, state) {
  const artifacts = await validateCandidateArtifacts(root, state);
  const loaded = await loadAutopilotTask(root, state.taskId);
  const head = currentHead(root);
  if (loaded.taskHash !== state.candidate.readyTaskSha256
    || canonicalSha256(loaded.task) !== canonicalSha256(artifacts.readyTask)
    || loaded.projectHash !== state.projectHash
    || loaded.task.execution.preparation.sourceHead !== state.sourceHead) {
    throw new AutopilotError("prepared-task-lineage-invalid", "installed TaskSpec differs from the frozen ready TaskSpec");
  }
  const parents = git(root, ["rev-list", "--parents", "-n", "1", head]).stdout.trim().split(/\s+/u);
  const changed = git(root, [
    "diff-tree", "-r", "--no-commit-id", "--name-status", "--no-renames", state.sourceHead, head, "--",
  ]).stdout.trim().split(/\s+/u);
  const taskPath = `autopilot/tasks/${state.taskId}.json`;
  if (parents.length !== 2 || parents[0] !== head || parents[1] !== state.sourceHead
    || changed.length !== 2 || changed[0] !== "M" || changed[1] !== taskPath) {
    throw new AutopilotError("prepared-task-lineage-invalid", "ready TaskSpec must be the source intent's only direct successor change");
  }
  return { artifacts, loaded, head };
}

function assertRuntimeIdentity(runtime, state) {
  if (runtime.taskId !== state.taskId
    || runtime.runId !== state.runId
    || runtime.reviewSnapshotSha256 !== state.reviewSnapshotSha256) {
    throw new AutopilotError("transaction-runtime-identity-mismatch", "runtime review identity differs from the transaction");
  }
}

async function exportClosedV2(root, state) {
  const v2Path = join(await realpath(tmpdir()), `sdw-transaction-${state.transactionId}-${randomUUID()}.json`);
  try {
    await exportClosedEvidence(root, state.taskId, state.runId, v2Path);
    await verifyExportedEvidence(state.taskId, v2Path);
    const closedEvidenceBytes = await readStable(v2Path, 8 * 1024 * 1024, "evidence-bundle-invalid", 0o600);
    return parseCanonicalJson(closedEvidenceBytes, "evidence-bundle-invalid");
  } finally {
    await rm(v2Path, { force: true });
  }
}

async function exportV3(root, state, closedEvidence) {
  const directory = join(root, TRANSACTIONS, state.transactionId, "evidence");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  {
    const artifacts = await validateCandidateArtifacts(root, state);
    const decisionBytes = await readInternal(root, state.decision.path, 16 * 1024, "candidate-decision-invalid", 0o600);
    const transactionEvents = [];
    for (let generation = 1; generation <= state.generation; generation += 1) {
      const portable = eventPath(state, generation);
      const bytes = await readInternal(root, portable, MAX_JSON_BYTES, "transaction-event-invalid", 0o600);
      transactionEvents.push({ path: portable, bytes: bytes.length, sha256: sha256(bytes), base64: bytes.toString("base64") });
    }
    const record = (path, bytes) => ({ path, bytes: bytes.length, sha256: sha256(bytes), base64: bytes.toString("base64") });
    const bundle = {
      schemaVersion: AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3,
      toolVersion: VERSION,
      transactionId: state.transactionId,
      taskId: state.taskId,
      state: "PRODUCT_COMMIT_REQUIRED",
      sourceHead: state.sourceHead,
      installedHead: state.installedHead,
      candidateSnapshotSha256: state.candidate.candidateSnapshotSha256,
      transactionState: state,
      transactionEvents,
      candidateManifest: record(state.candidate.manifest, canonicalBytes(artifacts.manifest)),
      candidatePatch: record(state.candidate.patch, artifacts.patch),
      readyTask: record(state.candidate.readyTask, canonicalBytes(artifacts.readyTask)),
      producerReceipt: record(state.candidate.producerReceipt, canonicalBytes(artifacts.producerReceipt)),
      candidateDecision: record(state.decision.path, decisionBytes),
      closedEvidence,
      boundaries: evidenceV3Boundaries(),
    };
    const bytes = canonicalBytes(bundle);
    if (bytes.length > MAX_BUNDLE_BYTES) throw new AutopilotError("evidence-bundle-too-large", "v3 evidence bundle is too large");
    await verifyV3Object(bundle);
    const portable = `${TRANSACTIONS}/${state.transactionId}/evidence/bundle-v3.json`;
    try {
      await appendInternal(root, portable, bytes);
    } catch (error) {
      if (!(error instanceof AutopilotError) || error.code !== "transaction-artifact-collision") throw error;
      const existing = await readInternal(root, portable, MAX_BUNDLE_BYTES, "evidence-bundle-invalid", 0o600);
      if (!existing.equals(bytes)) throw error;
    }
    return { binding: { path: portable }, bytes: bytes.length, sha256: sha256(bytes) };
  }
}

export async function resumeAutopilotTransaction(rootOption, evidenceOutputOption = null) {
  const root = await realpath(resolve(rootOption));
  return withLock(root, async () => {
    let state = await readActive(root);
    if (state.state === "STARTING") {
      state = await transition(root, state, { state: "PRODUCING" });
      return result(await installCandidate(root, state, await produceCodexPatch(root, state.taskId)));
    }
    if (state.state === "PRODUCING") {
      const recovered = state.candidate ?? await recoverInstalledCandidate(root, state);
      if (recovered !== null) {
        await validateCandidateArtifacts(root, strictState({ ...state, candidate: recovered }));
        return result(await transition(root, state, { state: "CANDIDATE_REVIEW_REQUIRED", candidate: recovered }));
      }
      return result(await transition(root, state, { state: "PRODUCER_OUTCOME_UNKNOWN" }), {
        error: { code: "producer-outcome-unknown", message: "producer outcome is ambiguous; the model was not invoked again" },
      });
    }
    if (new Set(["CANDIDATE_REVIEW_REQUIRED", "CANDIDATE_REJECTED", "PRODUCER_OUTCOME_UNKNOWN"]).has(state.state)) {
      return result(state);
    }
    if (state.state === "TASK_INSTALL_COMMIT_REQUIRED") {
      const installation = await validateInstallation(root, state);
      const temporaryRoot = await mkdtemp(join(await realpath(tmpdir()), "sdw-transaction-patch-"));
      let advanced;
      try {
        const patchPath = join(temporaryRoot, "candidate.patch");
        await writeFile(patchPath, installation.artifacts.patch, { flag: "wx", mode: 0o600 });
        advanced = await advanceBoundPatch(root, state.taskId, patchPath);
      } finally {
        await rm(temporaryRoot, { recursive: true, force: true });
      }
      if (!advanced.ok || advanced.state !== "REVIEW_READY") {
        throw new AutopilotError("transaction-advance-failed", "bounded advance did not reach REVIEW_READY");
      }
      state = await transition(root, state, {
        state: "FROZEN_REVIEW_REQUIRED",
        installedHead: installation.head,
        runId: advanced.runId,
        reviewSnapshotSha256: advanced.reviewSnapshotSha256,
      });
      return result(state);
    }
    if (state.state === "FROZEN_REVIEW_REQUIRED") {
      const runtime = await statusTask(root, state.taskId);
      if (new Set(["REVIEW_READY", "REVIEW_RECORDED"]).has(runtime.state)) {
        assertRuntimeIdentity(runtime, state);
      }
      if (runtime.state === "REVIEW_READY") return result(state);
      const evidenceOutput = (await resolveEvidenceOutput(root, evidenceOutputOption)).path;
      if (runtime.state === "REVIEW_RECORDED") {
        const closed = await closeTask(root, state.taskId);
        if (!closed.ok || closed.state !== "CLOSED_SNAPSHOT") {
          throw new AutopilotError("transaction-close-failed", "reviewed snapshot did not close");
        }
        if (closed.taskId !== state.taskId || closed.runId !== state.runId) {
          throw new AutopilotError("transaction-runtime-identity-mismatch", "closed runtime identity differs from the transaction");
        }
      } else if (runtime.state !== "IDLE") {
        throw new AutopilotError("transaction-review-invalid", "transaction requires a proceed-to-close v2 review record");
      }
      // Export first proves that IDLE is the matching closed run. Transaction state is not
      // mutated inside exportClosedEvidence's target-stability snapshot window.
      const closedEvidence = await exportClosedV2(root, state);
      const evidence = { path: `${TRANSACTIONS}/${state.transactionId}/evidence/bundle-v3.json` };
      const final = await transition(root, state, { state: "PRODUCT_COMMIT_REQUIRED", evidence });
      const exported = await exportV3(root, final, closedEvidence);
      await verifyAutopilotTransactionEvidence(join(root, final.evidence.path), final.taskId);
      await installExternalEvidence(root, final, evidenceOutput);
      return result(final, {
        evidence: { ...final.evidence, bytes: exported.bytes, sha256: exported.sha256 },
        evidenceOutputWritten: true,
        boundaries: evidenceV3Boundaries(),
      });
    }
    if (state.state === "PRODUCT_COMMIT_REQUIRED") {
      const path = join(root, state.evidence.path);
      try {
        const verified = await verifyAutopilotTransactionEvidence(path, state.taskId);
        const external = await installExternalEvidence(root, state, evidenceOutputOption);
        return result(state, {
          evidence: { ...state.evidence, bytes: verified.bundleBytes, sha256: verified.bundleSha256 },
          evidenceOutputWritten: external !== null,
          boundaries: verified.boundaries,
        });
      } catch (error) {
        try {
          await lstat(path);
        } catch (missing) {
          if (missing.code === "ENOENT") {
            const closedEvidence = await exportClosedV2(root, state);
            const exported = await exportV3(root, state, closedEvidence);
            await verifyAutopilotTransactionEvidence(path, state.taskId);
            const external = await installExternalEvidence(root, state, evidenceOutputOption);
            return result(state, {
              evidence: { ...state.evidence, bytes: exported.bytes, sha256: exported.sha256 },
              evidenceOutputWritten: external !== null,
              boundaries: evidenceV3Boundaries(),
            });
          }
        }
        throw error;
      }
    }
    throw new AutopilotError("transaction-state-invalid", "transaction state cannot be resumed");
  });
}

export async function statusAutopilotTransaction(rootOption) {
  const root = await realpath(resolve(rootOption));
  await ensureTransactionRoot(root);
  const state = await readActive(root, false);
  if (state === null) {
    return { schemaVersion: RESULT_SCHEMA, toolVersion: VERSION, ok: true, operation: "autopilot-transaction", state: "IDLE", active: false };
  }
  await validateCandidateArtifacts(root, state).catch((error) => {
    if (state.candidate !== null) throw error;
  });
  return { ...result(state), active: !TERMINAL_STATES.has(state.state) };
}

function evidenceV3Boundaries() {
  const trueFields = new Set([
    "transactionEventClosureProven",
    "candidateBindingProven",
    "readyTaskBindingProven",
    "producerReceiptBindingProven",
    "sourceIntentBindingProven",
    "runArchiveAssociationProven",
    "reviewDecisionRecorded",
    "reviewGateControllerSourceManifestBound",
    "lineageControllerSourceManifestBound",
  ]);
  return Object.fromEntries(V3_BOUNDARY_FIELDS.map((field) => [field, trueFields.has(field)]));
}

function decodeRecord(record, maximum) {
  if (!exactObject(record, ["path", "bytes", "sha256", "base64"])
    || !portablePath(record.path) || !Number.isInteger(record.bytes) || record.bytes < 0
    || record.bytes > maximum || !HASH.test(record.sha256)) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 evidence record is invalid");
  }
  const bytes = Buffer.from(record.base64, "base64");
  if (bytes.toString("base64") !== record.base64 || bytes.length !== record.bytes || sha256(bytes) !== record.sha256) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 evidence record bytes are invalid");
  }
  return bytes;
}

function gitObjectId(bytes, expected) {
  const algorithm = expected.length === 40 ? "sha1" : "sha256";
  return createHash(algorithm).update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest("hex");
}

function decodeGitBlobRecord(record) {
  const fields = [
    "commit", "path", "role", "bytes", "fileSha256", "gitBlobOid", "canonicalSha256", "base64",
  ];
  if (!exactObject(record, fields)
    || !OID.test(record.commit)
    || !portablePath(record.path)
    || !new Set(["project", "task"]).has(record.role)
    || !Number.isInteger(record.bytes)
    || record.bytes < 0
    || record.bytes > MAX_JSON_BYTES
    || !HASH.test(record.fileSha256)
    || !OID.test(record.gitBlobOid)
    || !HASH.test(record.canonicalSha256)) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 Git blob record is invalid");
  }
  const bytes = Buffer.from(record.base64, "base64");
  if (bytes.toString("base64") !== record.base64
    || bytes.length !== record.bytes
    || sha256(bytes) !== record.fileSha256
    || gitObjectId(bytes, record.gitBlobOid) !== record.gitBlobOid) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 Git blob bytes are invalid");
  }
  return { record, bytes, raw: parseStrictJsonBytes(bytes, "evidence-bundle-invalid") };
}

function uniqueGitBlob(bundle, commit, role, path) {
  const matches = bundle.gitBlobs
    .filter((record) => record.commit === commit && record.role === role && record.path === path)
    .map(decodeGitBlobRecord);
  if (matches.length !== 1) throw new AutopilotError("evidence-bundle-invalid", "v3 Git blob identity is incomplete");
  return matches[0];
}

function validatedProject(raw, expectedHash) {
  const result = validateProjectConfig(raw);
  if (!result.valid || canonicalSha256(result.project) !== expectedHash) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 source project is invalid");
  }
  return result.project;
}

function validatedTask(raw, project, taskId, expectedHash) {
  const result = validateTaskSpec(raw, project);
  if (!result.valid || result.task.id !== taskId || canonicalSha256(result.task) !== expectedHash) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 TaskSpec is invalid");
  }
  return result.task;
}

function validateOfflineCandidateClosure(bundle, state) {
  const manifest = strictCandidateManifest(
    parseCanonicalJson(decodeRecord(bundle.candidateManifest, MAX_JSON_BYTES), "evidence-bundle-invalid"),
    state,
  );
  const patch = decodeRecord(bundle.candidatePatch, MAX_PATCH_BYTES);
  const readyTaskRaw = parseCanonicalJson(decodeRecord(bundle.readyTask, MAX_JSON_BYTES), "evidence-bundle-invalid");
  const producerReceipt = parseCanonicalJson(
    decodeRecord(bundle.producerReceipt, MAX_JSON_BYTES),
    "evidence-bundle-invalid",
  );
  const decision = strictDecision(parseCanonicalJson(
    decodeRecord(bundle.candidateDecision, 16 * 1024),
    "evidence-bundle-invalid",
  ));
  const projectPath = state.sourceBindings[0].path;
  const taskPath = state.sourceBindings[1].path;
  if (projectPath !== "autopilot/project.json" || taskPath !== `autopilot/tasks/${state.taskId}.json`) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 source binding paths are invalid");
  }
  const sourceProjectBlob = uniqueGitBlob(bundle.closedEvidence, state.sourceHead, "project", projectPath);
  const sourceTaskBlob = uniqueGitBlob(bundle.closedEvidence, state.sourceHead, "task", taskPath);
  const installedProjectBlob = uniqueGitBlob(bundle.closedEvidence, state.installedHead, "project", projectPath);
  const installedTaskBlob = uniqueGitBlob(bundle.closedEvidence, state.installedHead, "task", taskPath);
  const sourceProject = validatedProject(sourceProjectBlob.raw, state.projectHash);
  const installedProject = validatedProject(installedProjectBlob.raw, state.projectHash);
  const sourceTask = validatedTask(sourceTaskBlob.raw, sourceProject, state.taskId, state.sourceTaskHash);
  const readyTask = validatedTask(readyTaskRaw, installedProject, state.taskId, state.candidate.readyTaskSha256);
  const installedTask = validatedTask(
    installedTaskBlob.raw,
    installedProject,
    state.taskId,
    state.candidate.readyTaskSha256,
  );
  const preparation = readyTask.execution.preparation;
  const expectedDecisionBinding = {
    path: bundle.candidateDecision.path,
    sha256: bundle.candidateDecision.sha256,
    disposition: decision.disposition,
    reasonCodes: decision.reasonCodes,
  };
  const sourceBindingSha256 = codexProducerSourceBindingSha256(
    state.sourceHead,
    state.sourceBindings[0],
    state.sourceBindings[1],
  );
  const producer = validateCodexProducerReceipt(producerReceipt, sourceProject, {
    sourceBindingSha256,
    promptSha256: sha256(codexProducerPrompt(sourceProject, sourceTask, sourceBindingSha256)),
    patchSha256: state.candidate.patchSha256,
    patchBytes: state.candidate.patchBytes,
    candidateSnapshotSha256: state.candidate.candidateSnapshotSha256,
  });
  const artifactRecord = bundle.closedEvidence.controllerSources.find((record) => {
    try {
      const value = parseCanonicalJson(decodeRecord(record, 4 * 1024 * 1024), "evidence-bundle-invalid");
      return value.runId === state.runId && value.taskId === state.taskId;
    } catch {
      return false;
    }
  });
  if (!artifactRecord) throw new AutopilotError("evidence-bundle-invalid", "v3 controller source artifact is missing");
  const sourceArtifact = parseCanonicalJson(
    decodeRecord(artifactRecord, 4 * 1024 * 1024),
    "evidence-bundle-invalid",
  );
  const frozenManifestBytes = Buffer.from(sourceArtifact.manifest?.base64 ?? "", "base64");
  const archive = parseCanonicalJson(decodeRecord(bundle.closedEvidence.archive, MAX_JSON_BYTES), "evidence-bundle-invalid");
  const checks = {
    manifestRecordPath: bundle.candidateManifest.path === state.candidate.manifest,
    manifestExact: canonicalSha256(manifest) === canonicalSha256(expectedCandidateManifest(state)),
    patchRecordPath: bundle.candidatePatch.path === state.candidate.patch,
    patchDigest: sha256(patch) === state.candidate.patchSha256,
    patchBytes: patch.length === state.candidate.patchBytes,
    readyRecordPath: bundle.readyTask.path === state.candidate.readyTask,
    readyDigest: canonicalSha256(readyTask) === state.candidate.readyTaskSha256,
    installedTaskEqual: canonicalSha256(installedTask) === canonicalSha256(readyTask),
    producerRecordPath: bundle.producerReceipt.path === state.candidate.producerReceipt,
    producerDigest: canonicalSha256(producerReceipt) === state.candidate.producerReceiptSha256,
    producerValid: producer.valid && canonicalSha256(producer.receipt) === state.candidate.producerReceiptSha256,
    sourceProjectBinding: sourceProjectBlob.record.fileSha256 === state.sourceBindings[0].fileSha256
      && sourceProjectBlob.record.gitBlobOid === state.sourceBindings[0].gitBlobOid
      && sourceProjectBlob.record.canonicalSha256 === state.sourceBindings[0].canonicalSha256,
    sourceTaskBinding: sourceTaskBlob.record.fileSha256 === state.sourceBindings[1].fileSha256
      && sourceTaskBlob.record.gitBlobOid === state.sourceBindings[1].gitBlobOid
      && sourceTaskBlob.record.canonicalSha256 === state.sourceBindings[1].canonicalSha256,
    installedProjectBinding: installedProjectBlob.record.canonicalSha256 === state.projectHash,
    installedTaskBinding: installedTaskBlob.record.canonicalSha256 === state.candidate.readyTaskSha256,
    sourceIntent: sourceTask.status === "DRAFT" && sourceTask.execution.kind === "codex-patch-intent-v1",
    readyExecution: readyTask.status === "READY"
      && readyTask.execution.kind === "prepared-bound-patch-v1"
      && readyTask.execution.patchSha256 === state.candidate.patchSha256
      && readyTask.execution.patchBytes === state.candidate.patchBytes,
    preparationHead: preparation?.sourceHead === state.sourceHead,
    preparationProject: canonicalSha256(preparation?.project) === canonicalSha256(state.sourceBindings[0]),
    preparationTask: canonicalSha256(preparation?.task) === canonicalSha256(state.sourceBindings[1]),
    preparationSnapshot: preparation?.candidateSnapshotSha256 === state.candidate.candidateSnapshotSha256,
    preparationProducer: canonicalSha256(preparation?.producer) === state.candidate.producerReceiptSha256,
    decisionRecordPath: bundle.candidateDecision.path === state.decision.path,
    decisionBinding: canonicalSha256(expectedDecisionBinding) === canonicalSha256(state.decision),
    decisionDisposition: decision.disposition === "proceed-to-task-install" && decision.reasonCodes.length === 0,
    closedIdentity: bundle.closedEvidence.runId === state.runId
      && bundle.closedEvidence.taskId === state.taskId
      && bundle.closedEvidence.claimedHead === state.installedHead
      && bundle.closedEvidence.projectHash === state.projectHash
      && bundle.closedEvidence.taskHash === state.candidate.readyTaskSha256,
    archiveIdentity: archive.runId === state.runId
      && archive.taskId === state.taskId
      && archive.claimedHead === state.installedHead
      && archive.reviewSnapshotSha256 === state.reviewSnapshotSha256,
    reviewRecorded: bundle.closedEvidence.boundaries.reviewDecisionRecorded === true,
    reviewManifestBound: bundle.closedEvidence.boundaries.reviewGateControllerSourceManifestBound === true,
    sourceArtifactIdentity: sourceArtifact.runId === state.runId
      && sourceArtifact.taskId === state.taskId
      && sourceArtifact.claimedHead === state.installedHead
      && sourceArtifact.projectHash === state.projectHash
      && sourceArtifact.taskHash === state.candidate.readyTaskSha256,
    sourceManifestPin: sourceArtifact.sourceSetSha256 === state.controllerSourceManifest.sourceSetSha256
      && sourceArtifact.manifest?.sha256 === state.controllerSourceManifest.manifestSha256
      && sha256(frozenManifestBytes) === state.controllerSourceManifest.manifestSha256,
    projectManifestPin: canonicalSha256(sourceProject.controllerSourceManifest)
      === canonicalSha256(state.controllerSourceManifest),
  };
  if (Object.values(checks).some((valid) => valid !== true)) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 offline candidate closure is invalid");
  }
  return { manifest, patch, readyTask, producerReceipt, decision };
}

function verifyV3Object(bundle) {
  if (!exactObject(bundle, V3_FIELDS)
    || bundle.schemaVersion !== AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3
    || bundle.toolVersion !== VERSION
    || !UUID.test(bundle.transactionId)
    || !/^SDW-AUTO-[0-9]{3,}$/u.test(bundle.taskId)
    || bundle.state !== "PRODUCT_COMMIT_REQUIRED"
    || !OID.test(bundle.sourceHead)
    || !OID.test(bundle.installedHead)
    || !HASH.test(bundle.candidateSnapshotSha256)
    || canonicalSha256(bundle.boundaries) !== canonicalSha256(evidenceV3Boundaries())) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 evidence envelope is invalid");
  }
  const state = strictState(bundle.transactionState);
  if (state.transactionId !== bundle.transactionId || state.taskId !== bundle.taskId
    || state.state !== "PRODUCT_COMMIT_REQUIRED" || state.sourceHead !== bundle.sourceHead
    || state.installedHead !== bundle.installedHead || state.candidate.candidateSnapshotSha256 !== bundle.candidateSnapshotSha256
    || state.runId !== bundle.closedEvidence.runId || bundle.closedEvidence.taskId !== bundle.taskId
    || bundle.closedEvidence.schemaVersion !== "system-design-workbench.autopilot-evidence-bundle.v2") {
    throw new AutopilotError("evidence-bundle-invalid", "v3 transaction and closed-run identities differ");
  }
  if (!Array.isArray(bundle.transactionEvents) || bundle.transactionEvents.length !== state.generation) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 transaction event closure is incomplete");
  }
  let previousPath = null;
  let previousSha = null;
  const expectedTransitions = [
    ["STARTING", "PRODUCING"],
    ["PRODUCING", "CANDIDATE_REVIEW_REQUIRED"],
    ["CANDIDATE_REVIEW_REQUIRED", "TASK_INSTALL_COMMIT_REQUIRED"],
    ["TASK_INSTALL_COMMIT_REQUIRED", "FROZEN_REVIEW_REQUIRED"],
    ["FROZEN_REVIEW_REQUIRED", "PRODUCT_COMMIT_REQUIRED"],
  ];
  if (bundle.transactionEvents.length !== expectedTransitions.length) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 transaction stop sequence is invalid");
  }
  for (let index = 0; index < bundle.transactionEvents.length; index += 1) {
    const record = bundle.transactionEvents[index];
    const bytes = decodeRecord(record, MAX_JSON_BYTES);
    const event = strictEvent(parseCanonicalJson(bytes, "evidence-bundle-invalid"));
    if (record.path !== eventPath(state, index + 1) || event.generation !== index + 1
      || event.transactionId !== state.transactionId || event.taskId !== state.taskId
      || event.previousEvent !== previousPath || event.previousEventSha256 !== previousSha
      || event.fromState !== expectedTransitions[index][0]
      || event.toState !== expectedTransitions[index][1]) {
      throw new AutopilotError("evidence-bundle-invalid", "v3 transaction event chain is invalid");
    }
    previousPath = record.path;
    previousSha = record.sha256;
  }
  if (previousPath !== state.lastEvent || previousSha !== state.lastEventSha256) {
    throw new AutopilotError("evidence-bundle-invalid", "v3 transaction event head is invalid");
  }
  const expectedEventBindings = [
    { candidate: null, decision: null, installedHead: null, runId: null, reviewSnapshotSha256: null, evidence: null },
    { candidate: state.candidate, decision: null, installedHead: null, runId: null, reviewSnapshotSha256: null, evidence: null },
    { candidate: state.candidate, decision: state.decision, installedHead: null, runId: null, reviewSnapshotSha256: null, evidence: null },
    { candidate: state.candidate, decision: state.decision, installedHead: state.installedHead, runId: state.runId, reviewSnapshotSha256: state.reviewSnapshotSha256, evidence: null },
    { candidate: state.candidate, decision: state.decision, installedHead: state.installedHead, runId: state.runId, reviewSnapshotSha256: state.reviewSnapshotSha256, evidence: state.evidence },
  ];
  for (let index = 0; index < bundle.transactionEvents.length; index += 1) {
    const event = parseCanonicalJson(
      decodeRecord(bundle.transactionEvents[index], MAX_JSON_BYTES),
      "evidence-bundle-invalid",
    );
    if (event.bindingsSha256 !== transactionBindingsSha256({ ...state, ...expectedEventBindings[index] })) {
      throw new AutopilotError("evidence-bundle-invalid", "v3 transaction event binding history is invalid");
    }
  }
  validateOfflineCandidateClosure(bundle, state);
  return bundle;
}

export function verifyAutopilotTransactionEvidenceBytes(bytes, taskId) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BUNDLE_BYTES) throw new Error("invalid bytes");
    const bundle = parseCanonicalJson(bytes, "evidence-bundle-invalid");
    if (bundle.taskId !== taskId) throw new Error("task mismatch");
    verifyExportedEvidenceBytes(taskId, canonicalBytes(bundle.closedEvidence));
    verifyV3Object(bundle);
    return {
      schemaVersion: RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "verify-transaction-export",
      state: "PRODUCT_COMMIT_EVIDENCE_VERIFIED",
      transactionId: bundle.transactionId,
      taskId,
      bundleBytes: bytes.length,
      bundleSha256: sha256(bytes),
      boundaries: evidenceV3Boundaries(),
    };
  } catch {
    throw new AutopilotError("evidence-bundle-invalid", "v3 evidence bundle failed strict offline validation");
  }
}

export async function verifyAutopilotTransactionEvidence(inputOption, taskId) {
  const input = resolve(inputOption);
  const parent = dirname(input);
  try {
    const details = await lstat(input, { bigint: true });
    const parentDetails = await lstat(parent, { bigint: true });
    if (!details.isFile() || details.isSymbolicLink()
      || !parentDetails.isDirectory() || parentDetails.isSymbolicLink()
      || await realpath(input) !== input || await realpath(parent) !== parent) {
      throw new Error("unsafe evidence input");
    }
  } catch {
    throw new AutopilotError("evidence-bundle-invalid", "v3 evidence input is not canonical");
  }
  const bytes = await readStable(input, MAX_BUNDLE_BYTES, "evidence-bundle-invalid", 0o600);
  return verifyAutopilotTransactionEvidenceBytes(bytes, taskId);
}
