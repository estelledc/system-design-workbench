import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants, statSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  AutopilotError,
  assertReloadUnchanged,
  assertAllowedPathsVisibleToGit,
  assertCleanGitRepository,
  assertAllowedPathsHaveNoTrackedSymlinks,
  assertRuntimeIgnored,
  bindInputsToHead,
  loadAutopilotTask,
  loadAutopilotTaskFromBindings,
  safeGitEnvironment,
  sha256,
  validateAllowedPathResolution,
  validateAllowedPathResolutions,
} from "./autopilot.js";
import {
  AUTOPILOT_RESULT_SCHEMA,
  AUTOPILOT_PROJECT_SCHEMA_V1,
  AUTOPILOT_PROJECT_SCHEMA_V2,
  canonicalSha256,
  codexProducerPrompt,
  codexProducerSourceBindingSha256,
  isPortableRepositoryPath,
  parseJsonWithUniqueKeys,
  policyPathKey,
  policyPathsOverlap,
  portableTaskSummary,
  validateCodexProducerReceipt,
  validateProjectConfig,
  validateTaskSpec,
} from "./autopilot-spec.js";
import { VERSION } from "./version.js";

export const AUTOPILOT_ACTIVE_SCHEMA = "system-design-workbench.autopilot-active.v1";
export const AUTOPILOT_ACTIVE_SCHEMA_V2 = "system-design-workbench.autopilot-active.v2";
export const AUTOPILOT_RUNTIME_RECEIPT_SCHEMA = "system-design-workbench.autopilot-runtime-receipt.v1";
export const AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2 = "system-design-workbench.autopilot-runtime-receipt.v2";
export const AUTOPILOT_ARCHIVE_SCHEMA = "system-design-workbench.autopilot-archive.v1";
export const AUTOPILOT_ARCHIVE_SCHEMA_V2 = "system-design-workbench.autopilot-archive.v2";
export const AUTOPILOT_ACCEPTANCE_ARTIFACT_SCHEMA = "system-design-workbench.autopilot-acceptance-artifact.v1";
export const AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA = "system-design-workbench.autopilot-evidence-bundle.v1";
export const AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V2 = "system-design-workbench.autopilot-evidence-bundle.v2";
export const AUTOPILOT_REVIEW_INPUT_SCHEMA = "system-design-workbench.autopilot-review-input.v1";
export const AUTOPILOT_REVIEW_DECISION_SCHEMA = "system-design-workbench.autopilot-review-decision.v1";
export const AUTOPILOT_CONTROLLER_SOURCE_MANIFEST_SCHEMA = "system-design-workbench.autopilot-controller-source-manifest.v1";
export const AUTOPILOT_CONTROLLER_SOURCE_ARTIFACT_SCHEMA = "system-design-workbench.autopilot-controller-source-artifact.v1";
export const AUTOPILOT_REVIEW_INTENT_SCHEMA = "system-design-workbench.autopilot-review-intent.v1";
export const AUTOPILOT_CLOSE_INTENT_SCHEMA = "system-design-workbench.autopilot-close-intent.v1";
export const AUTOPILOT_EXECUTOR_ID = "git-apply-index-v1";

const RUNTIME_DIRECTORY = ".autopilot";
const ACTIVE_FILE = "active.json";
const LOCK_DIRECTORY = "controller.lock";
const MAX_STATE_BYTES = 256 * 1024;
const MAX_ACCEPTANCE_ARTIFACT_BYTES = 4 * 1024 * 1024;
const ACCEPTANCE_ENTRY_OVERHEAD_BYTES = 2 * 1024;
const MAX_EVIDENCE_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_DECODED_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_RECEIPTS = 128;
const MAX_EVIDENCE_ARTIFACTS = 64;
const MAX_EVIDENCE_GIT_BLOBS = 4;
const MAX_RUNTIME_SNAPSHOT_ENTRIES = 4096;
const MAX_RUNTIME_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_REVIEW_INPUT_BYTES = 16 * 1024;
const MAX_CONTROLLER_MANIFEST_BYTES = 64 * 1024;
const MAX_CONTROLLER_SOURCE_FILES = 32;
const MAX_CONTROLLER_SOURCE_FILE_BYTES = 512 * 1024;
const MAX_CONTROLLER_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_CONTROLLER_SOURCE_ARTIFACT_BYTES = 4 * 1024 * 1024;
const CONTROLLER_SOURCE_MANIFEST_PATH = "autopilot/controller-source.json";
const CONTROLLER_ROOT = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
const ACTIVE_STATES = new Set([
  "CLAIMING",
  "RUNNING",
  "EXECUTING",
  "EXECUTED",
  "VERIFYING",
  "REPAIR_AUTHORIZED",
  "REVIEW_READY",
  "NO_DELTA",
  "FAILED",
  "CLOSE_PENDING",
]);
const ACTIVE_V2_STATES = new Set([
  ...ACTIVE_STATES,
  "REVIEW_RECORDING",
  "REVIEW_RECORDED",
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
  "rejectedReviewSnapshotSha256",
  "executorId",
  "patchSha256",
  "patchBytes",
  "candidateSnapshotSha256",
  "stopConditions",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
];
const ACTIVE_V2_FIELDS = [
  ...ACTIVE_FIELDS,
  "pendingOperation",
  "reviewDecisionArtifact",
  "reviewDecisionArtifactSha256",
  "controllerSourceArtifact",
  "controllerSourceArtifactSha256",
  "reviewIntentArtifact",
  "reviewIntentArtifactSha256",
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
  "executorId",
  "patchSha256",
  "patchBytes",
  "candidateSnapshotSha256",
];
const RECEIPT_V2_REVIEW_FIELDS = [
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
];
const RECEIPT_V2_FIELDS = [...RECEIPT_FIELDS, ...RECEIPT_V2_REVIEW_FIELDS];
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
  "executorId",
  "patchSha256",
  "patchBytes",
  "candidateSnapshotSha256",
];
const ARCHIVE_V2_FIELDS = [
  ...ARCHIVE_FIELDS,
  "reviewReceipt",
  "reviewReceiptSha256",
  ...RECEIPT_V2_REVIEW_FIELDS,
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
const EVIDENCE_BUNDLE_FIELDS = [
  "schemaVersion",
  "toolVersion",
  "runId",
  "taskId",
  "terminalState",
  "claimedHead",
  "projectHash",
  "taskHash",
  "archive",
  "receipts",
  "acceptanceArtifacts",
  "gitBlobs",
  "boundaries",
];
const EVIDENCE_BUNDLE_V2_FIELDS = [
  ...EVIDENCE_BUNDLE_FIELDS,
  "reviewDecisions",
  "controllerSources",
  "reviewIntents",
  "closeIntents",
];
const EVIDENCE_JSON_RECORD_FIELDS = ["path", "bytes", "sha256", "base64"];
const EVIDENCE_GIT_BLOB_FIELDS = [
  "commit",
  "path",
  "role",
  "bytes",
  "fileSha256",
  "gitBlobOid",
  "canonicalSha256",
  "base64",
];
const EVIDENCE_BOUNDARY_FIELDS = [
  "activeStatePreimageIncluded",
  "gitCommitGraphIncluded",
  "claimedTreeMembershipProven",
  "checksActuallyExecutedProven",
  "controllerSourceBound",
  "reviewDecisionRecorded",
  "reviewerAccepted",
  "externalOutcomeAchieved",
  "signed",
  "attested",
  "merged",
  "pushed",
  "released",
];
const EVIDENCE_V2_BOUNDARY_FIELDS = [
  "activeStatePreimageIncluded",
  "gitCommitGraphIncluded",
  "claimedTreeMembershipProven",
  "checksActuallyExecutedProven",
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
const REVIEW_INPUT_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "reviewSnapshotSha256",
  "disposition",
  "reasonCodes",
];
const REVIEW_DECISION_FIELDS = [
  ...REVIEW_INPUT_FIELDS,
  "taskHash",
  "projectHash",
  "claimedHead",
];
const CONTROLLER_MANIFEST_FIELDS = ["schemaVersion", "toolVersion", "sourceSetSha256", "sources"];
const CONTROLLER_MANIFEST_SOURCE_FIELDS = ["path", "bytes", "sha256"];
const CONTROLLER_SOURCE_ARTIFACT_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "taskHash",
  "projectHash",
  "claimedHead",
  "manifest",
  "sourceSetSha256",
  "sources",
  "controllerExecutionProven",
  "controllerGitMembershipProven",
];
const FROZEN_FILE_FIELDS = ["path", "bytes", "sha256", "base64"];
const REVIEW_INTENT_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "taskHash",
  "projectHash",
  "claimedHead",
  "reviewSnapshotSha256",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
  "previousReceipt",
  "previousReceiptSha256",
  "reviewDecisionArtifact",
  "reviewDecisionArtifactSha256",
  "controllerSourceArtifact",
  "controllerSourceArtifactSha256",
];
const CLOSE_INTENT_FIELDS = [
  "schemaVersion",
  "runId",
  "taskId",
  "taskHash",
  "projectHash",
  "claimedHead",
  "reviewSnapshotSha256",
  "acceptanceArtifact",
  "acceptanceArtifactSha256",
  "previousReceipt",
  "previousReceiptSha256",
  "reviewDecisionArtifact",
  "reviewDecisionArtifactSha256",
  "controllerSourceArtifact",
  "controllerSourceArtifactSha256",
  "reviewIntentArtifact",
  "reviewIntentArtifactSha256",
];
const REVIEW_PENDING_FIELDS = [
  "kind",
  "at",
  "disposition",
  "reviewInputSha256",
  "reviewDecisionArtifact",
  "reviewDecisionArtifactSha256",
  "controllerSourceArtifact",
  "controllerSourceArtifactSha256",
  "reviewIntentArtifact",
  "reviewIntentArtifactSha256",
  "receipt",
];
const CLOSE_PENDING_FIELDS = [
  "kind",
  "at",
  "reviewDecisionArtifact",
  "reviewDecisionArtifactSha256",
  "controllerSourceArtifact",
  "controllerSourceArtifactSha256",
  "reviewIntentArtifact",
  "reviewIntentArtifactSha256",
  "closeIntentArtifact",
  "closeIntentArtifactSha256",
  "receipt",
];
const LEGACY_FIXED_CHECK_IDS = [
  "syntax-check",
  "transform-cli-test",
  "node-test",
  "project-check",
];
const LEGACY_FIXED_CHECK_RECIPES = {
  "syntax-check": { id: "syntax-check", kind: "allowed-js-syntax-v1", timeoutMs: 15_000 },
  "transform-cli-test": {
    id: "transform-cli-test",
    kind: "argv-v1",
    timeoutMs: 60_000,
    argv: ["node", "--test", "tests/transform-cli.test.mjs"],
  },
  "node-test": { id: "node-test", kind: "argv-v1", timeoutMs: 180_000, argv: ["node", "--test"] },
  "project-check": { id: "project-check", kind: "argv-v1", timeoutMs: 300_000, argv: ["node", "scripts/check.mjs"] },
};
const EVIDENCE_PROJECT_FORMS = new WeakMap();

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

function strictActiveV1(raw) {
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
    || (raw.state === "EXECUTING"
      && raw.generation >= 3 && raw.verificationAttempts === 0 && raw.failureCode === null)
    || (raw.state === "EXECUTED"
      && raw.generation >= 4 && raw.verificationAttempts === 0 && raw.failureCode === null)
    || (raw.state === "VERIFYING"
      && raw.generation >= 3 && raw.verificationAttempts >= 1 && raw.failureCode === null)
    || (raw.state === "REPAIR_AUTHORIZED"
      && raw.verificationAttempts >= 1
      && raw.verificationAttempts < raw.maxVerificationAttempts
      && new Set([
        "acceptance-check-failed",
        "review-rejected",
        "rejected-snapshot-replayed",
      ]).has(raw.failureCode))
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
    && (raw.rejectedReviewSnapshotSha256 === null
      ? true
      : hash.test(raw.rejectedReviewSnapshotSha256)
        && new Set(["VERIFYING", "REPAIR_AUTHORIZED", "NO_DELTA", "FAILED"]).has(raw.state))
    && (raw.failureCode === "review-rejected"
      ? raw.state === "REPAIR_AUTHORIZED" && hash.test(raw.rejectedReviewSnapshotSha256)
      : true)
    && (raw.failureCode === "rejected-snapshot-replayed"
      ? new Set(["REPAIR_AUTHORIZED", "FAILED"]).has(raw.state)
        && hash.test(raw.rejectedReviewSnapshotSha256)
      : true)
    && (raw.failureCode === "verification-attempts-exhausted"
      ? raw.state === "FAILED"
        && raw.verificationAttempts === raw.maxVerificationAttempts
      : true)
    && (raw.failureCode === "budget-exhausted" ? raw.state === "FAILED" : true)
    && (new Set(["EXECUTING", "EXECUTED"]).has(raw.state)
      ? raw.executorId === AUTOPILOT_EXECUTOR_ID
        && hash.test(raw.patchSha256)
        && Number.isInteger(raw.patchBytes) && raw.patchBytes > 0
        && hash.test(raw.candidateSnapshotSha256)
      : (raw.executorId === null
          && raw.patchSha256 === null
          && raw.patchBytes === null
          && raw.candidateSnapshotSha256 === null)
        || (raw.executorId === AUTOPILOT_EXECUTOR_ID
          && hash.test(raw.patchSha256)
          && Number.isInteger(raw.patchBytes) && raw.patchBytes > 0
          && hash.test(raw.candidateSnapshotSha256)))
    && Array.isArray(raw.stopConditions)
    && raw.stopConditions.length > 0
    && raw.stopConditions.length <= 100
    && new Set(raw.stopConditions).size === raw.stopConditions.length
    && raw.stopConditions.every((item) => code.test(item))
    && stateInvariant
    && (raw.state === "CLAIMING"
      ? raw.lastReceipt === null
      : new Set(["VERIFYING", "CLOSE_PENDING", "EXECUTING"]).has(raw.state)
        ? raw.lastReceiptGeneration === raw.generation - 1
        : raw.lastReceiptGeneration === raw.generation);
  if (!valid) throw new AutopilotError("corrupt-active-state", "active runtime state failed strict validation");
  return raw;
}

function exactObject(raw, fields) {
  return isObject(raw)
    && Object.keys(raw).length === fields.length
    && fields.every((field) => Object.hasOwn(raw, field));
}

function contentAddressedRuntimePath(path, hash, directory) {
  return portableRuntimePath(path)
    && path === `${RUNTIME_DIRECTORY}/${directory}/${hash}.json`;
}

function strictPendingOperation(value, state) {
  const hash = /^[0-9a-f]{64}$/u;
  if (state === "REVIEW_RECORDING") {
    return exactObject(value, REVIEW_PENDING_FIELDS)
      && value.kind === "review-record-v1"
      && Number.isFinite(Date.parse(value.at))
      && new Set(["proceed-to-close", "reject-candidate"]).has(value.disposition)
      && hash.test(value.reviewInputSha256)
      && hash.test(value.reviewDecisionArtifactSha256)
      && contentAddressedRuntimePath(
        value.reviewDecisionArtifact,
        value.reviewDecisionArtifactSha256,
        "review-decisions",
      )
      && hash.test(value.controllerSourceArtifactSha256)
      && contentAddressedRuntimePath(
        value.controllerSourceArtifact,
        value.controllerSourceArtifactSha256,
        "controller-sources",
      )
      && hash.test(value.reviewIntentArtifactSha256)
      && contentAddressedRuntimePath(
        value.reviewIntentArtifact,
        value.reviewIntentArtifactSha256,
        "intents",
      )
      && portableRuntimePath(value.receipt);
  }
  if (state === "CLOSE_PENDING") {
    return exactObject(value, CLOSE_PENDING_FIELDS)
      && value.kind === "close-v1"
      && Number.isFinite(Date.parse(value.at))
      && hash.test(value.reviewDecisionArtifactSha256)
      && contentAddressedRuntimePath(
        value.reviewDecisionArtifact,
        value.reviewDecisionArtifactSha256,
        "review-decisions",
      )
      && hash.test(value.controllerSourceArtifactSha256)
      && contentAddressedRuntimePath(
        value.controllerSourceArtifact,
        value.controllerSourceArtifactSha256,
        "controller-sources",
      )
      && hash.test(value.reviewIntentArtifactSha256)
      && contentAddressedRuntimePath(
        value.reviewIntentArtifact,
        value.reviewIntentArtifactSha256,
        "intents",
      )
      && hash.test(value.closeIntentArtifactSha256)
      && contentAddressedRuntimePath(
        value.closeIntentArtifact,
        value.closeIntentArtifactSha256,
        "intents",
      )
      && portableRuntimePath(value.receipt);
  }
  return value === null;
}

function strictActiveV2(raw) {
  if (!exactObject(raw, ACTIVE_V2_FIELDS)
    || raw.schemaVersion !== AUTOPILOT_ACTIVE_SCHEMA_V2
    || !ACTIVE_V2_STATES.has(raw.state)) {
    throw new AutopilotError("corrupt-active-state", "active runtime state failed strict v2 validation");
  }
  const projected = Object.fromEntries(ACTIVE_FIELDS.map((field) => [field, raw[field]]));
  projected.schemaVersion = AUTOPILOT_ACTIVE_SCHEMA;
  if (raw.state === "REVIEW_RECORDING") projected.state = "CLOSE_PENDING";
  if (raw.state === "REVIEW_RECORDED") projected.state = "REVIEW_READY";
  try {
    strictActiveV1(projected);
  } catch {
    throw new AutopilotError("corrupt-active-state", "active runtime state failed strict v2 validation");
  }
  const hash = /^[0-9a-f]{64}$/u;
  const recorded = new Set(["REVIEW_RECORDED", "CLOSE_PENDING"]).has(raw.state);
  const reviewFieldsValid = recorded
    ? hash.test(raw.reviewDecisionArtifactSha256)
      && contentAddressedRuntimePath(
        raw.reviewDecisionArtifact,
        raw.reviewDecisionArtifactSha256,
        "review-decisions",
      )
      && hash.test(raw.controllerSourceArtifactSha256)
      && contentAddressedRuntimePath(
        raw.controllerSourceArtifact,
        raw.controllerSourceArtifactSha256,
        "controller-sources",
      )
      && hash.test(raw.reviewIntentArtifactSha256)
      && contentAddressedRuntimePath(
        raw.reviewIntentArtifact,
        raw.reviewIntentArtifactSha256,
        "intents",
      )
    : raw.reviewDecisionArtifact === null
      && raw.reviewDecisionArtifactSha256 === null
      && raw.controllerSourceArtifact === null
      && raw.controllerSourceArtifactSha256 === null
      && raw.reviewIntentArtifact === null
      && raw.reviewIntentArtifactSha256 === null;
  if (!reviewFieldsValid
    || !strictPendingOperation(raw.pendingOperation, raw.state)
    || (raw.state === "REVIEW_RECORDING" && raw.lastReceiptGeneration !== raw.generation - 1)
    || (raw.state === "REVIEW_RECORDED" && raw.lastReceiptGeneration !== raw.generation)) {
    throw new AutopilotError("corrupt-active-state", "active runtime state failed strict v2 validation");
  }
  return raw;
}

function strictActive(raw) {
  if (raw?.schemaVersion === AUTOPILOT_ACTIVE_SCHEMA) return strictActiveV1(raw);
  if (raw?.schemaVersion === AUTOPILOT_ACTIVE_SCHEMA_V2) return strictActiveV2(raw);
  throw new AutopilotError("corrupt-active-state", "active runtime state schema is not supported");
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
    && /^[a-z][a-z0-9-]{0,63}$/.test(value.id)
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
    && typeof value.passed === "boolean"
    && value.passed === (value.exitCode === 0
      && value.signal === null
      && value.timedOut === false
      && value.outputLimitExceeded === false);
}

function runtimeOutcomeEvidenceValid(receipt) {
  const checks = Array.isArray(receipt?.checks) ? receipt.checks : [];
  const claims = isObject(receipt?.claims) ? receipt.claims : {};
  if (receipt?.operation !== "apply-patch"
    && checks.some((check) => check?.id === "apply-patch")) {
    return false;
  }
  if (receipt?.operation === "claim" && receipt?.state === "RUNNING") {
    return checks.length > 0
      && checks.every((check) => check?.passed === true)
      && claims.gitPreflightExecuted === true
      && claims.worktreeCleanAtLastCheck === true
      && claims.submodulesIncluded === true
      && claims.diffAuditExecuted === false;
  }
  if (receipt?.operation === "verify" && receipt?.state === "REVIEW_READY") {
    return checks.length > 0
      && checks.every((check) => check?.passed === true)
      && claims.diffAuditExecuted === true
      && claims.submodulesIncluded === true;
  }
  return true;
}

function checkRecipeMap(project) {
  return new Map(project.checks.map((recipe) => [recipe.id, recipe]));
}

function checkArgvLabel(recipe) {
  return `${recipe.id} argv-v1 argc=${recipe.argv.length} sha256=${canonicalSha256(recipe.argv)}`;
}

function expectedSuccessfulCheckPlan(project, declaredChecks, syntaxFileCount) {
  const plan = [];
  const recipes = checkRecipeMap(project);
  for (const checkId of declaredChecks) {
    const recipe = recipes.get(checkId);
    if (!recipe) return null;
    if (recipe.kind === "allowed-js-syntax-v1") {
      if (syntaxFileCount === 0) {
        plan.push({
          id: checkId,
          argvLabel: "node --check <no-existing-allowed-js-files>",
        });
      } else {
        for (let index = 0; index < syntaxFileCount; index += 1) {
          plan.push({
            id: checkId,
            argvLabel: `node --check <allowed-js-file:${index + 1}>`,
          });
        }
      }
    } else if (recipe.kind === "argv-v1") {
      plan.push({ id: checkId, argvLabel: checkArgvLabel(recipe) });
    } else return null;
  }
  return plan;
}

function claimedHeadHasRegularBlob(root, active, path) {
  const result = runGit(root, ["ls-tree", active.claimedHead, "--", path]);
  if (result.status !== 0) throw new AutopilotError("head-binding-invalid", "claimed HEAD path could not be inspected");
  const match = /^(100644|100755) blob [0-9a-f]{40,64}\t(.+)$/i.exec(result.stdout.trimEnd());
  return match !== null && match[2] === path;
}

function expectedSyntaxFileCount(root, active, task, changes = []) {
  const changeMap = new Map(changes.map((change) => [change.path, new Set(change.statuses)]));
  let count = 0;
  for (const path of task.allowedPaths) {
    if (![".js", ".mjs"].includes(extname(path).toLowerCase())) continue;
    const statuses = changeMap.get(path);
    const candidateExists = statuses?.has("untracked")
      || statuses?.has("tracked:A")
      || statuses?.has("tracked:M")
      || statuses?.has("tracked:T")
      || (!statuses?.has("tracked:D") && claimedHeadHasRegularBlob(root, active, path));
    if (candidateExists) count += 1;
  }
  return count;
}

function successfulChecksMatchPlan(root, active, project, task, checks, declaredChecks, changes = []) {
  const plan = expectedSuccessfulCheckPlan(
    project,
    declaredChecks,
    expectedSyntaxFileCount(root, active, task, changes),
  );
  return plan !== null
    && checks.length === plan.length
    && checks.every((check, index) => check?.passed === true
      && check.id === plan[index].id
      && check.argvLabel === plan[index].argvLabel);
}

function strictClaims(value, receipt = null) {
  const appliesPatch = receipt?.operation === "apply-patch";
  const taskChangeClaimValid = appliesPatch
    ? receipt.state === "EXECUTED"
      ? value?.controllerAppliedTaskChanges === true
      : typeof value?.controllerAppliedTaskChanges === "boolean"
    : value?.controllerAppliedTaskChanges === false;
  return exactObject(value, CLAIM_FIELDS)
    && CLAIM_FIELDS.every((field) => typeof value[field] === "boolean")
    && value.controllerInvokedAgent === false
    && taskChangeClaimValid
    && value.taskNetworkAuthorized === false
    && value.networkSandboxEnforced === false
    && value.checkMappingFixedInSource === true
    && value.shellUsed === false;
}

function strictRuntimeReceiptV1(raw) {
  const hash = /^[0-9a-f]{64}$/;
  const oid = /^[0-9a-f]{40,64}$/;
  const code = /^[a-z][a-z0-9-]{0,79}$/;
  const operationStates = {
    claim: new Set(["RUNNING", "FAILED"]),
    verify: new Set(["REPAIR_AUTHORIZED", "REVIEW_READY", "NO_DELTA", "FAILED"]),
    "review-reject": new Set(["REPAIR_AUTHORIZED", "FAILED"]),
    close: new Set(["CLOSED_SNAPSHOT", "FAILED"]),
    park: new Set(["PARKED"]),
    "apply-patch": new Set(["EXECUTED", "FAILED"]),
  };
  const artifactEvidenceRequired = raw?.state === "REVIEW_READY"
    || raw?.state === "CLOSED_SNAPSHOT"
    || raw?.operation === "review-reject"
    || (raw?.operation === "verify" && raw?.failureCode === "rejected-snapshot-replayed")
    || (raw?.operation === "close" && raw?.state === "FAILED");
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
    && strictClaims(raw.claims, raw)
    && runtimeOutcomeEvidenceValid(raw)
    && (raw.operation === "apply-patch"
      ? raw.executorId === AUTOPILOT_EXECUTOR_ID
        && hash.test(raw.patchSha256)
        && Number.isInteger(raw.patchBytes) && raw.patchBytes > 0
        && hash.test(raw.candidateSnapshotSha256)
      : (raw.executorId === null
          && raw.patchSha256 === null
          && raw.patchBytes === null
          && raw.candidateSnapshotSha256 === null)
        || (raw.executorId === AUTOPILOT_EXECUTOR_ID
          && hash.test(raw.patchSha256)
          && Number.isInteger(raw.patchBytes) && raw.patchBytes > 0
          && hash.test(raw.candidateSnapshotSha256)))
    && (raw.state === "REVIEW_READY" || raw.state === "CLOSED_SNAPSHOT"
      ? hash.test(raw.reviewSnapshotSha256)
      : true)
    && (artifactEvidenceRequired
      ? hash.test(raw.reviewSnapshotSha256)
        && portableRuntimePath(raw.acceptanceArtifact)
        && hash.test(raw.acceptanceArtifactSha256)
        && raw.acceptanceArtifactSha256 === raw.reviewSnapshotSha256
        && raw.acceptanceArtifact === `${RUNTIME_DIRECTORY}/acceptance/${raw.reviewSnapshotSha256}.json`
      : raw.acceptanceArtifact === null && raw.acceptanceArtifactSha256 === null)
    && (raw.state === "CLOSED_SNAPSHOT"
      ? raw.closureScope === "frozen-acceptance-artifact" && raw.liveWorktreeFrozen === false
      : raw.closureScope === null && raw.liveWorktreeFrozen === false)
    && (raw.operation === "claim" ? raw.previousReceipt === null : true)
    && (raw.operation === "close" ? raw.previousReceipt !== null : true)
    && (raw.operation === "apply-patch"
      ? (raw.state === "EXECUTED" && raw.failureCode === null)
        || (raw.state === "FAILED" && raw.failureCode !== null)
      : true)
    && (raw.operation === "review-reject"
      ? raw.previousReceipt !== null
        && raw.checks.length === 0
        && raw.claims.diffAuditExecuted === false
        && raw.claims.submodulesIncluded === false
        && ((raw.state === "REPAIR_AUTHORIZED" && raw.failureCode === "review-rejected")
          || (raw.state === "FAILED" && new Set([
            "verification-attempts-exhausted",
            "budget-exhausted",
          ]).has(raw.failureCode)))
      : true)
    && (raw.operation === "verify" && raw.failureCode === "rejected-snapshot-replayed"
      ? new Set(["REPAIR_AUTHORIZED", "FAILED"]).has(raw.state)
        && raw.checks.length === 0
      : true);
  if (!valid) throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt failed strict validation");
  return raw;
}

function v2ReceiptReviewFieldsValid(raw) {
  const hash = /^[0-9a-f]{64}$/u;
  const recordsReview = new Set(["review-record", "close"]).has(raw.operation);
  if (!recordsReview) {
    return raw.reviewDecisionRecorded === false
      && raw.reviewDisposition === null
      && RECEIPT_V2_REVIEW_FIELDS.slice(2).every((field) => raw[field] === null);
  }
  const close = raw.operation === "close";
  return raw.reviewDecisionRecorded === true
    && new Set(["proceed-to-close", "reject-candidate"]).has(raw.reviewDisposition)
    && hash.test(raw.reviewDecisionArtifactSha256)
    && contentAddressedRuntimePath(
      raw.reviewDecisionArtifact,
      raw.reviewDecisionArtifactSha256,
      "review-decisions",
    )
    && hash.test(raw.controllerSourceArtifactSha256)
    && contentAddressedRuntimePath(
      raw.controllerSourceArtifact,
      raw.controllerSourceArtifactSha256,
      "controller-sources",
    )
    && hash.test(raw.reviewIntentArtifactSha256)
    && contentAddressedRuntimePath(
      raw.reviewIntentArtifact,
      raw.reviewIntentArtifactSha256,
      "intents",
    )
    && (close
      ? hash.test(raw.closeIntentArtifactSha256)
        && contentAddressedRuntimePath(
          raw.closeIntentArtifact,
          raw.closeIntentArtifactSha256,
          "intents",
        )
      : raw.closeIntentArtifact === null && raw.closeIntentArtifactSha256 === null);
}

function strictRuntimeReceiptV2(raw) {
  if (!exactObject(raw, RECEIPT_V2_FIELDS)
    || raw.schemaVersion !== AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
    || !v2ReceiptReviewFieldsValid(raw)) {
    throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt failed strict v2 validation");
  }
  const projected = Object.fromEntries(RECEIPT_FIELDS.map((field) => [field, raw[field]]));
  projected.schemaVersion = AUTOPILOT_RUNTIME_RECEIPT_SCHEMA;
  if (raw.operation === "review-record") {
    projected.operation = "review-reject";
    projected.state = raw.reviewDisposition === "proceed-to-close" ? "REPAIR_AUTHORIZED" : raw.state;
    projected.failureCode = raw.reviewDisposition === "proceed-to-close" ? "review-rejected" : raw.failureCode;
  }
  try {
    strictRuntimeReceiptV1(projected);
  } catch {
    throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt failed strict v2 validation");
  }
  const reviewValid = raw.operation !== "review-record"
    || raw.previousReceipt !== null
      && raw.checks.length === 0
      && raw.claims.diffAuditExecuted === false
      && raw.claims.submodulesIncluded === false
      && ((raw.reviewDisposition === "proceed-to-close"
        && raw.state === "REVIEW_RECORDED"
        && raw.failureCode === null)
        || (raw.reviewDisposition === "reject-candidate"
          && ((raw.state === "REPAIR_AUTHORIZED" && raw.failureCode === "review-rejected")
            || (raw.state === "FAILED" && new Set([
              "verification-attempts-exhausted",
              "budget-exhausted",
            ]).has(raw.failureCode)))));
  const closeValid = raw.operation !== "close"
    || raw.reviewDisposition === "proceed-to-close";
  if (!reviewValid || !closeValid) {
    throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt failed strict v2 validation");
  }
  return raw;
}

export function strictRuntimeReceipt(raw) {
  if (raw?.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA) {
    return strictRuntimeReceiptV1(raw);
  }
  if (raw?.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2) {
    return strictRuntimeReceiptV2(raw);
  }
  throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt schema is not supported");
}

function strictArchiveV1(raw) {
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
    && ((raw.executorId === null
      && raw.patchSha256 === null
      && raw.patchBytes === null
      && raw.candidateSnapshotSha256 === null)
      || (raw.executorId === AUTOPILOT_EXECUTOR_ID
        && hash.test(raw.patchSha256)
        && Number.isInteger(raw.patchBytes) && raw.patchBytes > 0
        && hash.test(raw.candidateSnapshotSha256)))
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

function strictArchiveV2(raw) {
  const hash = /^[0-9a-f]{64}$/u;
  if (!exactObject(raw, ARCHIVE_V2_FIELDS)
    || raw.schemaVersion !== AUTOPILOT_ARCHIVE_SCHEMA_V2
    || (raw.terminalState === "CLOSED_SNAPSHOT"
      ? !portableRuntimePath(raw.reviewReceipt) || !hash.test(raw.reviewReceiptSha256)
      : raw.reviewReceipt !== null || raw.reviewReceiptSha256 !== null)
    || !v2ReceiptReviewFieldsValid({
      ...raw,
      operation: raw.terminalState === "CLOSED_SNAPSHOT" ? "close" : "park",
    })) {
    throw new AutopilotError("runtime-archive-invalid", "runtime archive failed strict v2 validation");
  }
  const projected = Object.fromEntries(ARCHIVE_FIELDS.map((field) => [field, raw[field]]));
  projected.schemaVersion = AUTOPILOT_ARCHIVE_SCHEMA;
  try {
    strictArchiveV1(projected);
  } catch {
    throw new AutopilotError("runtime-archive-invalid", "runtime archive failed strict v2 validation");
  }
  if (raw.terminalState === "CLOSED_SNAPSHOT" && raw.reviewDisposition !== "proceed-to-close") {
    throw new AutopilotError("runtime-archive-invalid", "runtime archive failed strict v2 validation");
  }
  return raw;
}

function strictArchive(raw) {
  if (raw?.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA) return strictArchiveV1(raw);
  if (raw?.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA_V2) return strictArchiveV2(raw);
  throw new AutopilotError("runtime-archive-invalid", "runtime archive schema is not supported");
}

function strictReviewInput(raw) {
  const code = /^[a-z][a-z0-9-]{0,63}$/u;
  const valid = exactObject(raw, REVIEW_INPUT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_REVIEW_INPUT_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(raw.taskId)
    && /^[0-9a-f]{64}$/u.test(raw.reviewSnapshotSha256)
    && new Set(["proceed-to-close", "reject-candidate"]).has(raw.disposition)
    && Array.isArray(raw.reasonCodes)
    && raw.reasonCodes.length <= 8
    && new Set(raw.reasonCodes).size === raw.reasonCodes.length
    && raw.reasonCodes.every((reason) => code.test(reason))
    && raw.reasonCodes.join("\0") === [...raw.reasonCodes].sort().join("\0")
    && (raw.disposition === "proceed-to-close"
      ? raw.reasonCodes.length === 0
      : raw.reasonCodes.length >= 1);
  if (!valid) throw new AutopilotError("review-input-invalid", "review input failed strict validation");
  return raw;
}

function strictReviewDecisionArtifact(raw) {
  const base = Object.fromEntries(REVIEW_INPUT_FIELDS.map((field) => [field, raw?.[field]]));
  base.schemaVersion = AUTOPILOT_REVIEW_INPUT_SCHEMA;
  const valid = exactObject(raw, REVIEW_DECISION_FIELDS)
    && raw.schemaVersion === AUTOPILOT_REVIEW_DECISION_SCHEMA
    && strictReviewInput(base)
    && /^[0-9a-f]{64}$/u.test(raw.taskHash)
    && /^[0-9a-f]{64}$/u.test(raw.projectHash)
    && strictEvidenceOid(raw.claimedHead);
  if (!valid) {
    throw new AutopilotError("review-decision-invalid", "review decision failed strict validation");
  }
  return raw;
}

function strictControllerSourceManifest(raw) {
  const hash = /^[0-9a-f]{64}$/u;
  const sourcesValid = Array.isArray(raw?.sources)
    && raw.sources.length > 0
    && raw.sources.length <= MAX_CONTROLLER_SOURCE_FILES
    && new Set(raw.sources.map((source) => source.path)).size === raw.sources.length
    && raw.sources.every((source) => exactObject(source, CONTROLLER_MANIFEST_SOURCE_FIELDS)
      && isPortableRepositoryPath(source.path)
      && Number.isInteger(source.bytes)
      && source.bytes >= 0
      && source.bytes <= MAX_CONTROLLER_SOURCE_FILE_BYTES
      && hash.test(source.sha256))
    && raw.sources.every((source, index) => index === 0
      || raw.sources[index - 1].path.localeCompare(source.path) < 0)
    && raw.sources.reduce((sum, source) => sum + source.bytes, 0) <= MAX_CONTROLLER_SOURCE_BYTES;
  const valid = exactObject(raw, CONTROLLER_MANIFEST_FIELDS)
    && raw.schemaVersion === AUTOPILOT_CONTROLLER_SOURCE_MANIFEST_SCHEMA
    && raw.toolVersion === VERSION
    && sourcesValid
    && hash.test(raw.sourceSetSha256)
    && raw.sourceSetSha256 === canonicalSha256(raw.sources);
  if (!valid) {
    throw new AutopilotError("controller-source-invalid", "controller source manifest failed strict validation");
  }
  return raw;
}

function strictFrozenFile(raw, maximum = MAX_CONTROLLER_SOURCE_FILE_BYTES) {
  const bytes = exactObject(raw, FROZEN_FILE_FIELDS) ? decodeCanonicalBase64(raw.base64) : null;
  return exactObject(raw, FROZEN_FILE_FIELDS)
    && isPortableRepositoryPath(raw.path)
    && bytes !== null
    && bytes.length <= maximum
    && raw.bytes === bytes.length
    && /^[0-9a-f]{64}$/u.test(raw.sha256)
    && raw.sha256 === sha256(bytes);
}

function strictControllerSourceArtifact(raw) {
  const manifestBytes = exactObject(raw?.manifest, FROZEN_FILE_FIELDS)
    ? decodeCanonicalBase64(raw.manifest.base64)
    : null;
  let manifest = null;
  if (manifestBytes !== null && manifestBytes.length <= MAX_CONTROLLER_MANIFEST_BYTES) {
    try {
      manifest = strictControllerSourceManifest(parseStrictJsonBytes(manifestBytes));
    } catch {
      manifest = null;
    }
  }
  const sourcesValid = manifest !== null
    && Array.isArray(raw?.sources)
    && raw.sources.length > 0
    && raw.sources.length <= MAX_CONTROLLER_SOURCE_FILES
    && raw.sources.length === manifest.sources.length
    && raw.sources.every((source) => strictFrozenFile(source))
    && raw.sources.reduce((sum, source) => sum + source.bytes, 0) <= MAX_CONTROLLER_SOURCE_BYTES
    && raw.sources.map(({ path, bytes, sha256: digest }) => ({ path, bytes, sha256: digest }))
      .every((source, index) => canonicalSha256(source) === canonicalSha256(manifest?.sources[index]));
  const valid = exactObject(raw, CONTROLLER_SOURCE_ARTIFACT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_CONTROLLER_SOURCE_ARTIFACT_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(raw.taskId)
    && /^[0-9a-f]{64}$/u.test(raw.taskHash)
    && /^[0-9a-f]{64}$/u.test(raw.projectHash)
    && strictEvidenceOid(raw.claimedHead)
    && strictFrozenFile(raw.manifest, MAX_CONTROLLER_MANIFEST_BYTES)
    && raw.manifest.path === CONTROLLER_SOURCE_MANIFEST_PATH
    && manifest !== null
    && raw.sourceSetSha256 === manifest.sourceSetSha256
    && sourcesValid
    && raw.controllerExecutionProven === false
    && raw.controllerGitMembershipProven === false;
  if (!valid) {
    throw new AutopilotError("controller-source-invalid", "controller source artifact failed strict validation");
  }
  return raw;
}

function strictReviewIntentArtifact(raw) {
  const hash = /^[0-9a-f]{64}$/u;
  const valid = exactObject(raw, REVIEW_INTENT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_REVIEW_INTENT_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(raw.taskId)
    && [raw.taskHash, raw.projectHash, raw.reviewSnapshotSha256,
      raw.acceptanceArtifactSha256, raw.previousReceiptSha256,
      raw.reviewDecisionArtifactSha256, raw.controllerSourceArtifactSha256].every((value) => hash.test(value))
    && strictEvidenceOid(raw.claimedHead)
    && contentAddressedRuntimePath(raw.acceptanceArtifact, raw.acceptanceArtifactSha256, "acceptance")
    && portableRuntimePath(raw.previousReceipt)
    && contentAddressedRuntimePath(
      raw.reviewDecisionArtifact,
      raw.reviewDecisionArtifactSha256,
      "review-decisions",
    )
    && contentAddressedRuntimePath(
      raw.controllerSourceArtifact,
      raw.controllerSourceArtifactSha256,
      "controller-sources",
    );
  if (!valid) throw new AutopilotError("review-intent-invalid", "review intent failed strict validation");
  return raw;
}

function strictCloseIntentArtifact(raw) {
  const hash = /^[0-9a-f]{64}$/u;
  const valid = exactObject(raw, CLOSE_INTENT_FIELDS)
    && raw.schemaVersion === AUTOPILOT_CLOSE_INTENT_SCHEMA
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(raw.runId)
    && /^SDW-AUTO-[0-9]{3,}$/u.test(raw.taskId)
    && [raw.taskHash, raw.projectHash, raw.reviewSnapshotSha256,
      raw.acceptanceArtifactSha256, raw.previousReceiptSha256,
      raw.reviewDecisionArtifactSha256, raw.controllerSourceArtifactSha256,
      raw.reviewIntentArtifactSha256].every((value) => hash.test(value))
    && strictEvidenceOid(raw.claimedHead)
    && contentAddressedRuntimePath(raw.acceptanceArtifact, raw.acceptanceArtifactSha256, "acceptance")
    && portableRuntimePath(raw.previousReceipt)
    && contentAddressedRuntimePath(
      raw.reviewDecisionArtifact,
      raw.reviewDecisionArtifactSha256,
      "review-decisions",
    )
    && contentAddressedRuntimePath(
      raw.controllerSourceArtifact,
      raw.controllerSourceArtifactSha256,
      "controller-sources",
    )
    && contentAddressedRuntimePath(
      raw.reviewIntentArtifact,
      raw.reviewIntentArtifactSha256,
      "intents",
    );
  if (!valid) throw new AutopilotError("close-intent-invalid", "close intent failed strict validation");
  return raw;
}

async function readCanonicalStableFile(root, portablePath, maximum, code) {
  const path = join(root, portablePath);
  try {
    const details = await lstat(path);
    if (!details.isFile() || details.isSymbolicLink() || await realpath(path) !== path) {
      throw new Error("not canonical");
    }
  } catch {
    throw new AutopilotError(code, "controller source must be an ordinary canonical file");
  }
  return readStableBytes(path, maximum, code);
}

async function captureControllerSource(project, active = null) {
  if (project.schemaVersion !== AUTOPILOT_PROJECT_SCHEMA_V2
    || project.reviewPolicy.kind !== "record-before-close-v1"
    || project.controllerSourceManifest.toolVersion !== VERSION) {
    throw new AutopilotError("controller-source-pin-invalid", "project v2 controller source pin is invalid");
  }
  const manifestBytes = await readCanonicalStableFile(
    CONTROLLER_ROOT,
    CONTROLLER_SOURCE_MANIFEST_PATH,
    MAX_CONTROLLER_MANIFEST_BYTES,
    "controller-source-invalid",
  );
  let manifest;
  try {
    manifest = strictControllerSourceManifest(parseStrictJsonBytes(manifestBytes));
  } catch {
    throw new AutopilotError("controller-source-invalid", "controller source manifest is invalid");
  }
  const canonicalManifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  if (!manifestBytes.equals(canonicalManifestBytes)
    || sha256(manifestBytes) !== project.controllerSourceManifest.manifestSha256
    || manifest.sourceSetSha256 !== project.controllerSourceManifest.sourceSetSha256) {
    throw new AutopilotError("controller-source-pin-invalid", "controller source manifest does not match project v2 pin");
  }
  const sources = [];
  for (const declared of manifest.sources) {
    const bytes = await readCanonicalStableFile(
      CONTROLLER_ROOT,
      declared.path,
      MAX_CONTROLLER_SOURCE_FILE_BYTES,
      "controller-source-invalid",
    );
    if (bytes.length !== declared.bytes || sha256(bytes) !== declared.sha256) {
      throw new AutopilotError("controller-source-pin-invalid", "controller source bytes do not match manifest");
    }
    sources.push({
      path: declared.path,
      bytes: bytes.length,
      sha256: declared.sha256,
      base64: bytes.toString("base64"),
    });
  }
  const snapshotSha256 = canonicalSha256({
    manifestSha256: sha256(manifestBytes),
    sourceSetSha256: manifest.sourceSetSha256,
    sources: manifest.sources,
  });
  const artifact = active === null ? null : strictControllerSourceArtifact({
    schemaVersion: AUTOPILOT_CONTROLLER_SOURCE_ARTIFACT_SCHEMA,
    runId: active.runId,
    taskId: active.taskId,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    manifest: {
      path: CONTROLLER_SOURCE_MANIFEST_PATH,
      bytes: manifestBytes.length,
      sha256: sha256(manifestBytes),
      base64: manifestBytes.toString("base64"),
    },
    sourceSetSha256: manifest.sourceSetSha256,
    sources,
    controllerExecutionProven: false,
    controllerGitMembershipProven: false,
  });
  return { manifest, snapshotSha256, artifact };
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
    return { raw: parseJsonWithUniqueKeys(text), bytes };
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
    const expectedReceiptSchema = activeUsesV2(active)
      ? AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
      : AUTOPILOT_RUNTIME_RECEIPT_SCHEMA;
    if (raw.runId !== active.runId
      || raw.schemaVersion !== expectedReceiptSchema
      || raw.taskId !== active.taskId
      || raw.generation !== active.lastReceiptGeneration
      || raw.taskHash !== active.taskHash
      || raw.projectHash !== active.projectHash
      || raw.claimedHead !== active.claimedHead) {
      throw new AutopilotError("corrupt-runtime-receipt", "active runtime receipt fields do not match active state");
    }
    if (!new Set(["VERIFYING", "CLOSE_PENDING", "EXECUTING", "REVIEW_RECORDING"]).has(active.state)
      && raw.state !== active.state) {
      throw new AutopilotError("corrupt-runtime-receipt", "active state does not match its latest receipt");
    }
    const expectedReviewReceiptState = active.state === "REVIEW_RECORDED"
      || (active.state === "CLOSE_PENDING" && activeUsesV2(active))
      ? "REVIEW_RECORDED"
      : "REVIEW_READY";
    if (new Set(["REVIEW_READY", "REVIEW_RECORDING", "REVIEW_RECORDED", "CLOSE_PENDING"]).has(active.state)
      && (raw.state !== expectedReviewReceiptState
        || raw.reviewSnapshotSha256 !== active.reviewSnapshotSha256
        || raw.acceptanceArtifact !== active.acceptanceArtifact
        || raw.acceptanceArtifactSha256 !== active.acceptanceArtifactSha256)) {
      throw new AutopilotError("corrupt-runtime-receipt", "review snapshot does not match its acceptance receipt");
    }
    if (activeUsesV2(active) && new Set(["REVIEW_RECORDED", "CLOSE_PENDING"]).has(active.state)) {
      if (raw.operation !== "review-record"
        || raw.reviewDisposition !== "proceed-to-close"
        || raw.reviewDecisionArtifact !== active.reviewDecisionArtifact
        || raw.reviewDecisionArtifactSha256 !== active.reviewDecisionArtifactSha256
        || raw.controllerSourceArtifact !== active.controllerSourceArtifact
        || raw.controllerSourceArtifactSha256 !== active.controllerSourceArtifactSha256
        || raw.reviewIntentArtifact !== active.reviewIntentArtifact
        || raw.reviewIntentArtifactSha256 !== active.reviewIntentArtifactSha256) {
        throw new AutopilotError("corrupt-runtime-receipt", "recorded review does not match active state");
      }
      await readRecordedReviewArtifacts(paths, raw);
      if (active.state === "CLOSE_PENDING") {
        const pending = active.pendingOperation;
        if (pending.reviewDecisionArtifact !== active.reviewDecisionArtifact
          || pending.reviewDecisionArtifactSha256 !== active.reviewDecisionArtifactSha256
          || pending.controllerSourceArtifact !== active.controllerSourceArtifact
          || pending.controllerSourceArtifactSha256 !== active.controllerSourceArtifactSha256
          || pending.reviewIntentArtifact !== active.reviewIntentArtifact
          || pending.reviewIntentArtifactSha256 !== active.reviewIntentArtifactSha256) {
          throw new AutopilotError("corrupt-active-state", "close latch review binding is invalid");
        }
      }
    }
    const rejectedSnapshots = await validateReceiptChain(paths, raw, new Set([active.lastReceipt]));
    const activeExecutorBinding = active.executorId === null ? null : {
      executorId: active.executorId,
      patchSha256: active.patchSha256,
      patchBytes: active.patchBytes,
      candidateSnapshotSha256: active.candidateSnapshotSha256,
    };
    if (active.state === "EXECUTING") {
      if (rejectedSnapshots.executorBinding !== null) {
        throw new AutopilotError("corrupt-runtime-receipt", "EXECUTING latch must precede the executor receipt binding");
      }
    } else if (canonicalSha256(activeExecutorBinding) !== canonicalSha256(rejectedSnapshots.executorBinding)) {
      throw new AutopilotError("corrupt-runtime-receipt", "active executor binding does not match its receipt chain");
    }
    const latestBindsRejectedSnapshot = raw.operation === "review-reject"
      || (raw.operation === "verify" && raw.failureCode === "rejected-snapshot-replayed");
    const expectedReceiptAttempt = active.state === "VERIFYING"
      ? active.verificationAttempts - 1
      : active.verificationAttempts;
    if (latestBindsRejectedSnapshot && raw.verificationAttempt !== expectedReceiptAttempt) {
      throw new AutopilotError(
        "corrupt-runtime-receipt",
        "rejected review receipt attempt does not match active state",
      );
    }
    if (active.rejectedReviewSnapshotSha256 !== null
      && !rejectedSnapshots.has(active.rejectedReviewSnapshotSha256)) {
      throw new AutopilotError(
        "corrupt-runtime-receipt",
        "active rejected review snapshot is not bound by its receipt chain",
      );
    }
  }
  if (new Set(["REVIEW_READY", "REVIEW_RECORDING", "REVIEW_RECORDED", "CLOSE_PENDING"]).has(active.state)) {
    await readBoundAcceptanceArtifact(paths, active);
  }
  if (active.rejectedReviewSnapshotSha256 !== null) {
    await readAcceptanceArtifactByHash(paths, active, active.rejectedReviewSnapshotSha256);
  }
  return active;
}

async function readBoundAcceptanceArtifact(paths, active) {
  const expectedPath = `${RUNTIME_DIRECTORY}/acceptance/${active.reviewSnapshotSha256}.json`;
  if (active.acceptanceArtifact !== expectedPath
    || active.acceptanceArtifactSha256 !== active.reviewSnapshotSha256) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact binding is not content addressed");
  }
  return readAcceptanceArtifactByHash(paths, active, active.reviewSnapshotSha256);
}

async function readAcceptanceArtifactByHash(paths, active, artifactSha256) {
  const portablePath = `${RUNTIME_DIRECTORY}/acceptance/${artifactSha256}.json`;
  const path = join(paths.root, portablePath);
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
  if (canonicalSha256(artifact) !== artifactSha256
    || artifact.runId !== active.runId
    || artifact.taskId !== active.taskId
    || artifact.taskHash !== active.taskHash
    || artifact.projectHash !== active.projectHash
    || artifact.claimedHead !== active.claimedHead) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact does not match active state");
  }
  return artifact;
}

async function readContentAddressedArtifact(
  paths,
  portablePath,
  artifactSha256,
  directory,
  validator,
  code,
  maximum = MAX_STATE_BYTES,
) {
  if (!contentAddressedRuntimePath(portablePath, artifactSha256, directory)) {
    throw new AutopilotError(code, "runtime artifact binding is not content addressed");
  }
  const path = join(paths.root, portablePath);
  let actual;
  try {
    actual = await realpath(path);
  } catch {
    throw new AutopilotError(code, "runtime artifact is missing");
  }
  if (actual !== path || !isInside(paths.runtime, actual)) {
    throw new AutopilotError(code, "runtime artifact path is invalid");
  }
  const source = await readBoundedJson(path, code, maximum);
  if (!source) throw new AutopilotError(code, "runtime artifact is missing");
  let artifact;
  try {
    artifact = validator(source.raw);
  } catch {
    throw new AutopilotError(code, "runtime artifact failed strict validation");
  }
  if (canonicalSha256(artifact) !== artifactSha256) {
    throw new AutopilotError(code, "runtime artifact content hash does not match");
  }
  return artifact;
}

function artifactIdentityMatches(value, binding) {
  return value.runId === binding.runId
    && value.taskId === binding.taskId
    && value.taskHash === binding.taskHash
    && value.projectHash === binding.projectHash
    && value.claimedHead === binding.claimedHead;
}

async function readRecordedReviewArtifacts(paths, binding) {
  const decision = await readContentAddressedArtifact(
    paths,
    binding.reviewDecisionArtifact,
    binding.reviewDecisionArtifactSha256,
    "review-decisions",
    strictReviewDecisionArtifact,
    "review-decision-invalid",
  );
  const source = await readContentAddressedArtifact(
    paths,
    binding.controllerSourceArtifact,
    binding.controllerSourceArtifactSha256,
    "controller-sources",
    strictControllerSourceArtifact,
    "controller-source-invalid",
    MAX_CONTROLLER_SOURCE_ARTIFACT_BYTES,
  );
  const intent = await readContentAddressedArtifact(
    paths,
    binding.reviewIntentArtifact,
    binding.reviewIntentArtifactSha256,
    "intents",
    strictReviewIntentArtifact,
    "review-intent-invalid",
  );
  if (!artifactIdentityMatches(decision, binding)
    || !artifactIdentityMatches(source, binding)
    || !artifactIdentityMatches(intent, binding)
    || decision.reviewSnapshotSha256 !== binding.reviewSnapshotSha256
    || decision.disposition !== binding.reviewDisposition
    || intent.reviewSnapshotSha256 !== binding.reviewSnapshotSha256
    || intent.acceptanceArtifact !== binding.acceptanceArtifact
    || intent.acceptanceArtifactSha256 !== binding.acceptanceArtifactSha256
    || intent.previousReceipt !== binding.previousReceipt
    || intent.previousReceiptSha256 !== binding.previousReceiptSha256
    || intent.reviewDecisionArtifact !== binding.reviewDecisionArtifact
    || intent.reviewDecisionArtifactSha256 !== binding.reviewDecisionArtifactSha256
    || intent.controllerSourceArtifact !== binding.controllerSourceArtifact
    || intent.controllerSourceArtifactSha256 !== binding.controllerSourceArtifactSha256) {
    throw new AutopilotError("review-evidence-invalid", "recorded review artifact closure is invalid");
  }
  return { decision, source, intent };
}

async function readCloseIntentArtifact(paths, binding) {
  const intent = await readContentAddressedArtifact(
    paths,
    binding.closeIntentArtifact,
    binding.closeIntentArtifactSha256,
    "intents",
    strictCloseIntentArtifact,
    "close-intent-invalid",
  );
  if (!artifactIdentityMatches(intent, binding)
    || intent.reviewSnapshotSha256 !== binding.reviewSnapshotSha256
    || intent.acceptanceArtifact !== binding.acceptanceArtifact
    || intent.acceptanceArtifactSha256 !== binding.acceptanceArtifactSha256
    || intent.previousReceipt !== binding.previousReceipt
    || intent.previousReceiptSha256 !== binding.previousReceiptSha256
    || intent.reviewDecisionArtifact !== binding.reviewDecisionArtifact
    || intent.reviewDecisionArtifactSha256 !== binding.reviewDecisionArtifactSha256
    || intent.controllerSourceArtifact !== binding.controllerSourceArtifact
    || intent.controllerSourceArtifactSha256 !== binding.controllerSourceArtifactSha256
    || intent.reviewIntentArtifact !== binding.reviewIntentArtifact
    || intent.reviewIntentArtifactSha256 !== binding.reviewIntentArtifactSha256) {
    throw new AutopilotError("close-intent-invalid", "close intent closure is invalid");
  }
  return intent;
}

async function validateReceiptChain(paths, receipt, seen) {
  const rejectedSnapshots = new Set();
  const bindsRejectedSnapshot = receipt.operation === "review-reject"
    || (receipt.operation === "verify" && receipt.failureCode === "rejected-snapshot-replayed");
  if (bindsRejectedSnapshot) {
    const artifact = await readAcceptanceArtifactByHash(
      paths,
      receipt,
      receipt.reviewSnapshotSha256,
    );
    if (canonicalSha256(receipt.changes) !== canonicalSha256(artifact.changes)) {
      throw new AutopilotError(
        "corrupt-runtime-receipt",
        "rejected review receipt changes do not match the frozen artifact",
      );
    }
    rejectedSnapshots.add(receipt.reviewSnapshotSha256);
  }
  if (receipt.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
    && receipt.operation === "review-record") {
    const artifact = await readAcceptanceArtifactByHash(
      paths,
      receipt,
      receipt.reviewSnapshotSha256,
    );
    if (canonicalSha256(receipt.changes) !== canonicalSha256(artifact.changes)) {
      throw new AutopilotError("corrupt-runtime-receipt", "recorded review changes do not match acceptance artifact");
    }
    await readRecordedReviewArtifacts(paths, receipt);
    if (receipt.reviewDisposition === "reject-candidate") {
      rejectedSnapshots.add(receipt.reviewSnapshotSha256);
    }
  }
  let priorExecutorBinding = null;
  let previousReceipt = null;
  if (receipt.previousReceipt === null) {
    if (receipt.operation === "apply-patch") {
      throw new AutopilotError("corrupt-runtime-receipt", "executor receipt cannot be the receipt-chain root");
    }
  } else {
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
    previousReceipt = previous;
    if (previous.runId !== receipt.runId
      || previous.schemaVersion !== receipt.schemaVersion
      || previous.taskId !== receipt.taskId
      || previous.taskHash !== receipt.taskHash
      || previous.projectHash !== receipt.projectHash
      || previous.claimedHead !== receipt.claimedHead
      || previous.generation >= receipt.generation) {
      throw new AutopilotError("corrupt-runtime-receipt", "previous runtime receipt binding does not match");
    }
    const priorRejectedSnapshots = await validateReceiptChain(paths, previous, seen);
    for (const hash of priorRejectedSnapshots) rejectedSnapshots.add(hash);
    priorExecutorBinding = priorRejectedSnapshots.executorBinding;
  }

  const executorBinding = receipt.executorId === null ? null : {
    executorId: receipt.executorId,
    patchSha256: receipt.patchSha256,
    patchBytes: receipt.patchBytes,
    candidateSnapshotSha256: receipt.candidateSnapshotSha256,
  };
  if (receipt.operation === "apply-patch") {
    if (priorExecutorBinding !== null || executorBinding === null) {
      throw new AutopilotError("corrupt-runtime-receipt", "executor binding must be introduced exactly once by apply-patch");
    }
  } else if (canonicalSha256(executorBinding) !== canonicalSha256(priorExecutorBinding)) {
    throw new AutopilotError("corrupt-runtime-receipt", "executor binding changed outside apply-patch");
  }
  if (receipt.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
    && receipt.operation === "close") {
    if (previousReceipt?.operation !== "review-record"
      || previousReceipt.state !== "REVIEW_RECORDED"
      || previousReceipt.reviewDisposition !== "proceed-to-close"
      || RECEIPT_V2_REVIEW_FIELDS.slice(0, -2).some(
        (field) => receipt[field] !== previousReceipt[field],
      )) {
      throw new AutopilotError("corrupt-runtime-receipt", "v2 close must directly follow its recorded review");
    }
    await readCloseIntentArtifact(paths, {
      ...receipt,
      previousReceipt: receipt.previousReceipt,
      previousReceiptSha256: receipt.previousReceiptSha256,
    });
  }
  rejectedSnapshots.executorBinding = executorBinding ?? priorExecutorBinding;
  return rejectedSnapshots;
}

function runGit(root, args, options = {}) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: options.bytes ? null : "utf8",
    env: safeGitEnvironment(options.env),
    input: options.input,
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    timeout: options.timeoutMs,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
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

function loadClaimBoundDeclaration(root, active) {
  const declared = loadAutopilotTaskFromBindings(
    root,
    active.taskId,
    active.claimedHead,
    active.inputBindings,
    active.projectHash,
    active.taskHash,
  );
  return {
    root,
    project: declared.project,
    projectHash: active.projectHash,
    task: declared.task,
    taskHash: active.taskHash,
  };
}

async function assertActiveBinding(root, active) {
  const head = currentHead(root);
  if (head !== active.claimedHead) throw new AutopilotError("claimed-head-changed", "Git HEAD no longer matches the claimed HEAD");
  const declared = loadClaimBoundDeclaration(root, active);
  const live = await loadAutopilotTask(root, active.taskId);
  if (live.taskHash !== active.taskHash || live.projectHash !== active.projectHash) {
    throw new AutopilotError("task-input-changed", "TaskSpec or project policy changed after claim");
  }
  const bindings = bindInputsToHead(live, head);
  if (canonicalSha256(bindings) !== canonicalSha256(active.inputBindings)) {
    throw new AutopilotError("task-input-changed", "TaskSpec HEAD binding changed after claim");
  }
  return {
    root,
    project: declared.project,
    projectHash: active.projectHash,
    task: declared.task,
    taskHash: active.taskHash,
    inputs: live.inputs,
  };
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

function executeCheck(root, id, argvLabel, command, args, options, timeoutMs) {
  const started = Date.now();
  const result = options.spawnSync(command, args, {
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

export function runFixedChecks(root, project, task, checkIds, overrides = {}) {
  const options = {
    timeoutMs: overrides.timeoutMs ?? Number.POSITIVE_INFINITY,
    maxOutputBytes: Math.min(overrides.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES, DEFAULT_OUTPUT_BYTES),
    deadlineMs: overrides.deadlineMs ?? Number.POSITIVE_INFINITY,
    spawnSync: overrides.spawnSync ?? spawnSync,
  };
  const recipes = checkRecipeMap(project);
  const records = [];
  let budgetExhausted = false;
  function nextTimeout(recipe) {
    const perCheckLimit = Math.min(recipe.timeoutMs, options.timeoutMs);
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
  function runOne(recipe, label, command, args) {
    const timeout = nextTimeout(recipe);
    if (timeout === null) return false;
    const record = executeCheck(
      root,
      recipe.id,
      label,
      command,
      args,
      options,
      timeout.timeoutMs,
    );
    records.push(record);
    if (Date.now() >= options.deadlineMs || (timeout.deadlineBounded && record.timedOut)) {
      budgetExhausted = true;
      return false;
    }
    return true;
  }
  for (const id of checkIds) {
    const recipe = recipes.get(id);
    if (!recipe) throw new AutopilotError("unmapped-check", "TaskSpec references an unmapped check ID");
    if (nextTimeout(recipe) === null) break;
    if (recipe.kind === "allowed-js-syntax-v1") {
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
            recipe,
            `node --check <allowed-js-file:${index + 1}>`,
            process.execPath,
            ["--check", files[index]],
          )) break;
        }
      } else {
        records.push({
          id: recipe.id,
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
    if (recipe.kind !== "argv-v1") {
      throw new AutopilotError("unmapped-check", "TaskSpec references an unmapped check kind");
    }
    if (!runOne(
      recipe,
      checkArgvLabel(recipe),
      recipe.argv[0] === "node" ? process.execPath : recipe.argv[0],
      recipe.argv.slice(1),
    )) break;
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
    controllerAppliedTaskChanges: facts.controllerAppliedTaskChanges ?? false,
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

function activeUsesV2(active) {
  return active.schemaVersion === AUTOPILOT_ACTIVE_SCHEMA_V2;
}

function emptyV2ReviewReceiptFields() {
  return {
    reviewDecisionRecorded: false,
    reviewDisposition: null,
    reviewDecisionArtifact: null,
    reviewDecisionArtifactSha256: null,
    controllerSourceArtifact: null,
    controllerSourceArtifactSha256: null,
    reviewIntentArtifact: null,
    reviewIntentArtifactSha256: null,
    closeIntentArtifact: null,
    closeIntentArtifactSha256: null,
  };
}

function buildRuntimeReceipt(active, options, at = new Date().toISOString()) {
  const generation = active.generation + 1;
  const receipt = {
    schemaVersion: activeUsesV2(active)
      ? AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
      : AUTOPILOT_RUNTIME_RECEIPT_SCHEMA,
    toolVersion: VERSION,
    runId: active.runId,
    taskId: active.taskId,
    generation,
    operation: options.operation,
    state: options.state,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    at,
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
    executorId: options.executorId ?? active.executorId ?? null,
    patchSha256: options.patchSha256 ?? active.patchSha256 ?? null,
    patchBytes: options.patchBytes ?? active.patchBytes ?? null,
    candidateSnapshotSha256: options.candidateSnapshotSha256 ?? active.candidateSnapshotSha256 ?? null,
    ...(activeUsesV2(active)
      ? {
          ...emptyV2ReviewReceiptFields(),
          ...(options.reviewFields ?? {}),
        }
      : {}),
  };
  return strictRuntimeReceipt(receipt);
}

function buildTransitionActive(active, options, portableReceipt, receiptHash) {
  const generation = active.generation + 1;
  const preservesRejectedReview = new Set([
    "VERIFYING",
    "REPAIR_AUTHORIZED",
    "NO_DELTA",
    "FAILED",
  ]).has(options.state);
  const v2 = activeUsesV2(active);
  const holdsAcceptance = v2
    ? new Set(["REVIEW_READY", "REVIEW_RECORDING", "REVIEW_RECORDED", "CLOSE_PENDING"]).has(options.state)
    : new Set(["REVIEW_READY", "CLOSE_PENDING"]).has(options.state);
  const holdsRecordedReview = v2
    && new Set(["REVIEW_RECORDED", "CLOSE_PENDING"]).has(options.state);
  return strictActive({
    ...active,
    state: options.state,
    generation,
    verificationAttempts: options.verificationAttempts ?? active.verificationAttempts,
    lastReceipt: portableReceipt,
    lastReceiptSha256: receiptHash,
    lastReceiptGeneration: generation,
    failureCode: options.failureCode ?? null,
    reviewSnapshotSha256: holdsAcceptance
      ? options.reviewSnapshotSha256 ?? active.reviewSnapshotSha256
      : null,
    rejectedReviewSnapshotSha256: new Set(["REVIEW_READY", "REVIEW_RECORDED"]).has(options.state)
      ? null
      : preservesRejectedReview
        ? options.rejectedReviewSnapshotSha256 ?? active.rejectedReviewSnapshotSha256
        : null,
    acceptanceArtifact: holdsAcceptance
      ? options.acceptanceArtifact ?? active.acceptanceArtifact
      : null,
    acceptanceArtifactSha256: holdsAcceptance
      ? options.acceptanceArtifactSha256 ?? active.acceptanceArtifactSha256
      : null,
    executorId: options.executorId ?? active.executorId,
    patchSha256: options.patchSha256 ?? active.patchSha256,
    patchBytes: options.patchBytes ?? active.patchBytes,
    candidateSnapshotSha256: options.candidateSnapshotSha256 ?? active.candidateSnapshotSha256,
    ...(v2
      ? {
          pendingOperation: options.pendingOperation ?? null,
          reviewDecisionArtifact: holdsRecordedReview
            ? options.reviewDecisionArtifact ?? active.reviewDecisionArtifact
            : null,
          reviewDecisionArtifactSha256: holdsRecordedReview
            ? options.reviewDecisionArtifactSha256 ?? active.reviewDecisionArtifactSha256
            : null,
          controllerSourceArtifact: holdsRecordedReview
            ? options.controllerSourceArtifact ?? active.controllerSourceArtifact
            : null,
          controllerSourceArtifactSha256: holdsRecordedReview
            ? options.controllerSourceArtifactSha256 ?? active.controllerSourceArtifactSha256
            : null,
          reviewIntentArtifact: holdsRecordedReview
            ? options.reviewIntentArtifact ?? active.reviewIntentArtifact
            : null,
          reviewIntentArtifactSha256: holdsRecordedReview
            ? options.reviewIntentArtifactSha256 ?? active.reviewIntentArtifactSha256
            : null,
        }
      : {}),
  });
}

async function transition(paths, active, options, hooks = {}) {
  const generation = active.generation + 1;
  const portableReceipt = receiptPath(active, generation, options.operation);
  const receipt = buildRuntimeReceipt(active, options);
  const receiptHash = await appendJson(paths.runtime, join(paths.root, portableReceipt), receipt);
  await hooks.afterReceiptInstalled?.({ root: paths.root, receiptPath: portableReceipt });
  const next = buildTransitionActive(active, options, portableReceipt, receiptHash);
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
    rejectedReviewSnapshotSha256: active.rejectedReviewSnapshotSha256,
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

async function readReviewInput(root, inputOption) {
  if (typeof inputOption !== "string" || inputOption === "") {
    throw new AutopilotError("missing-input", "review-record requires --input", { usage: true });
  }
  const input = resolve(inputOption);
  const parent = dirname(input);
  try {
    const parentDetails = await lstat(parent);
    const inputDetails = await lstat(input);
    if (!parentDetails.isDirectory()
      || parentDetails.isSymbolicLink()
      || await realpath(parent) !== parent
      || !inputDetails.isFile()
      || inputDetails.isSymbolicLink()
      || await realpath(input) !== input
      || isInside(root, input)) {
      throw new Error("unsafe review input");
    }
  } catch {
    throw new AutopilotError("review-input-invalid", "review input must be an outside-target canonical ordinary file");
  }
  const bytes = await readStableBytes(input, MAX_REVIEW_INPUT_BYTES, "review-input-invalid");
  let value;
  try {
    value = strictReviewInput(parseStrictJsonBytes(bytes));
  } catch {
    throw new AutopilotError("review-input-invalid", "review input failed strict validation");
  }
  const canonicalBytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  if (!bytes.equals(canonicalBytes)) {
    throw new AutopilotError("review-input-invalid", "review input must use canonical 2-space JSON with LF");
  }
  return { value, bytes, sha256: sha256(bytes) };
}

function contentArtifactBinding(artifact, directory) {
  const hash = canonicalSha256(artifact);
  return { path: `${RUNTIME_DIRECTORY}/${directory}/${hash}.json`, hash };
}

function buildReviewDecision(active, input) {
  return strictReviewDecisionArtifact({
    schemaVersion: AUTOPILOT_REVIEW_DECISION_SCHEMA,
    runId: input.runId,
    taskId: input.taskId,
    reviewSnapshotSha256: input.reviewSnapshotSha256,
    disposition: input.disposition,
    reasonCodes: input.reasonCodes,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
  });
}

function buildReviewIntent(active, decisionBinding, sourceBinding) {
  return strictReviewIntentArtifact({
    schemaVersion: AUTOPILOT_REVIEW_INTENT_SCHEMA,
    runId: active.runId,
    taskId: active.taskId,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    reviewSnapshotSha256: active.reviewSnapshotSha256,
    acceptanceArtifact: active.acceptanceArtifact,
    acceptanceArtifactSha256: active.acceptanceArtifactSha256,
    previousReceipt: active.lastReceipt,
    previousReceiptSha256: active.lastReceiptSha256,
    reviewDecisionArtifact: decisionBinding.path,
    reviewDecisionArtifactSha256: decisionBinding.hash,
    controllerSourceArtifact: sourceBinding.path,
    controllerSourceArtifactSha256: sourceBinding.hash,
  });
}

function reviewRecordTransition(active, disposition, at) {
  if (disposition === "proceed-to-close") {
    return { state: "REVIEW_RECORDED", failureCode: null, ok: true };
  }
  const exhaustedByDeadline = Date.parse(at) >= Date.parse(active.deadlineAt);
  const exhaustedByAttempts = active.verificationAttempts >= active.maxVerificationAttempts;
  const repairAuthorized = !exhaustedByDeadline && !exhaustedByAttempts;
  return {
    state: repairAuthorized ? "REPAIR_AUTHORIZED" : "FAILED",
    failureCode: exhaustedByDeadline
      ? "budget-exhausted"
      : exhaustedByAttempts
        ? "verification-attempts-exhausted"
        : "review-rejected",
    ok: false,
  };
}

function reviewReceiptFields(disposition, decisionBinding, sourceBinding, intentBinding) {
  return {
    reviewDecisionRecorded: true,
    reviewDisposition: disposition,
    reviewDecisionArtifact: decisionBinding.path,
    reviewDecisionArtifactSha256: decisionBinding.hash,
    controllerSourceArtifact: sourceBinding.path,
    controllerSourceArtifactSha256: sourceBinding.hash,
    reviewIntentArtifact: intentBinding.path,
    reviewIntentArtifactSha256: intentBinding.hash,
    closeIntentArtifact: null,
    closeIntentArtifactSha256: null,
  };
}

function expectedReviewOperation(active, reviewInput, sourceArtifact, at) {
  const decision = buildReviewDecision(active, reviewInput.value);
  const decisionBinding = contentArtifactBinding(decision, "review-decisions");
  const sourceBinding = contentArtifactBinding(sourceArtifact, "controller-sources");
  const intent = buildReviewIntent(active, decisionBinding, sourceBinding);
  const intentBinding = contentArtifactBinding(intent, "intents");
  const receiptGeneration = active.state === "REVIEW_RECORDING"
    ? active.generation + 1
    : active.generation + 2;
  const receipt = receiptPath(active, receiptGeneration, "review-record");
  const pending = {
    kind: "review-record-v1",
    at,
    disposition: reviewInput.value.disposition,
    reviewInputSha256: reviewInput.sha256,
    reviewDecisionArtifact: decisionBinding.path,
    reviewDecisionArtifactSha256: decisionBinding.hash,
    controllerSourceArtifact: sourceBinding.path,
    controllerSourceArtifactSha256: sourceBinding.hash,
    reviewIntentArtifact: intentBinding.path,
    reviewIntentArtifactSha256: intentBinding.hash,
    receipt,
  };
  return {
    decision,
    decisionBinding,
    sourceArtifact,
    sourceBinding,
    intent,
    intentBinding,
    pending,
  };
}

export async function reviewRecordTask(rootOption, taskId, inputOption, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) {
      throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    }
    if (!activeUsesV2(active)) {
      throw new AutopilotError("review-record-schema-invalid", "review-record requires an active v2 run");
    }
    if (!new Set(["REVIEW_READY", "REVIEW_RECORDING"]).has(active.state)) {
      throw new AutopilotError("review-record-state-invalid", "review-record requires REVIEW_READY or REVIEW_RECORDING");
    }
    const reviewInput = await readReviewInput(root, inputOption);
    await hooks.afterReviewInputRead?.({ root });
    if (reviewInput.value.runId !== active.runId
      || reviewInput.value.taskId !== active.taskId
      || reviewInput.value.reviewSnapshotSha256 !== active.reviewSnapshotSha256) {
      throw new AutopilotError("review-input-mismatch", "review input does not match the active review snapshot");
    }
    const loaded = await assertActiveBinding(root, active);
    const firstSource = await captureControllerSource(loaded.project, active);
    await hooks.afterControllerSourceCaptured?.({ root });
    const at = active.state === "REVIEW_RECORDING"
      ? active.pendingOperation.at
      : new Date().toISOString();
    const expected = expectedReviewOperation(active, reviewInput, firstSource.artifact, at);

    if (active.state === "REVIEW_READY") {
      const secondSource = await captureControllerSource(loaded.project, active);
      if (secondSource.snapshotSha256 !== firstSource.snapshotSha256) {
        throw new AutopilotError("controller-source-changed", "controller source changed before review latch");
      }
      active = strictActive({
        ...active,
        state: "REVIEW_RECORDING",
        generation: active.generation + 1,
        pendingOperation: expected.pending,
      });
      await atomicReplace(paths.active, active);
      await hooks.afterReviewRecordingPersisted?.({ root, active: structuredClone(active) });
    } else if (canonicalSha256(active.pendingOperation) !== canonicalSha256(expected.pending)) {
      throw new AutopilotError("review-operation-mismatch", "review-record retry does not match the latched operation");
    }

    await installOrReuseArtifact(
      paths,
      expected.decisionBinding.path,
      expected.decision,
      strictReviewDecisionArtifact,
    );
    await hooks.afterReviewDecisionInstalled?.({ root, path: expected.decisionBinding.path });
    await installOrReuseArtifact(
      paths,
      expected.sourceBinding.path,
      expected.sourceArtifact,
      strictControllerSourceArtifact,
      false,
      MAX_CONTROLLER_SOURCE_ARTIFACT_BYTES,
    );
    await hooks.afterControllerSourceArtifactInstalled?.({ root, path: expected.sourceBinding.path });
    await installOrReuseArtifact(
      paths,
      expected.intentBinding.path,
      expected.intent,
      strictReviewIntentArtifact,
    );
    await hooks.afterReviewIntentInstalled?.({ root, path: expected.intentBinding.path });

    const afterArtifacts = await captureControllerSource(loaded.project, active);
    if (afterArtifacts.snapshotSha256 !== firstSource.snapshotSha256) {
      throw new AutopilotError("controller-source-changed", "controller source changed during review-record");
    }
    const outcome = reviewRecordTransition(active, reviewInput.value.disposition, at);
    const reviewFields = reviewReceiptFields(
      reviewInput.value.disposition,
      expected.decisionBinding,
      expected.sourceBinding,
      expected.intentBinding,
    );
    const receiptOptions = {
      operation: "review-record",
      state: outcome.state,
      failureCode: outcome.failureCode,
      changes: (await readBoundAcceptanceArtifact(paths, active)).changes,
      receiptReviewSnapshotSha256: active.reviewSnapshotSha256,
      receiptAcceptanceArtifact: active.acceptanceArtifact,
      receiptAcceptanceArtifactSha256: active.acceptanceArtifactSha256,
      rejectedReviewSnapshotSha256: reviewInput.value.disposition === "reject-candidate"
        ? active.reviewSnapshotSha256
        : null,
      reviewFields,
    };
    const receipt = buildRuntimeReceipt(active, receiptOptions, at);
    const installedReceipt = await installOrReuseArtifact(
      paths,
      expected.pending.receipt,
      receipt,
      strictRuntimeReceipt,
      false,
    );
    await hooks.afterReviewReceiptInstalled?.({ root, path: expected.pending.receipt });
    const finalSource = await captureControllerSource(loaded.project, active);
    if (finalSource.snapshotSha256 !== firstSource.snapshotSha256) {
      throw new AutopilotError("controller-source-changed", "controller source changed after review receipt");
    }
    const finalReviewInput = await readReviewInput(root, inputOption);
    if (finalReviewInput.sha256 !== reviewInput.sha256) {
      throw new AutopilotError("review-input-changed", "review input changed during review-record");
    }
    const next = buildTransitionActive(active, {
      ...receiptOptions,
      reviewSnapshotSha256: active.reviewSnapshotSha256,
      acceptanceArtifact: active.acceptanceArtifact,
      acceptanceArtifactSha256: active.acceptanceArtifactSha256,
      rejectedReviewSnapshotSha256: receiptOptions.rejectedReviewSnapshotSha256,
      reviewDecisionArtifact: expected.decisionBinding.path,
      reviewDecisionArtifactSha256: expected.decisionBinding.hash,
      controllerSourceArtifact: expected.sourceBinding.path,
      controllerSourceArtifactSha256: expected.sourceBinding.hash,
      reviewIntentArtifact: expected.intentBinding.path,
      reviewIntentArtifactSha256: expected.intentBinding.hash,
    }, expected.pending.receipt, installedReceipt.fileSha256);
    await atomicReplace(paths.active, next);
    return {
      ...envelope("review-record", next, outcome.ok, {
        receipt: expected.pending.receipt,
        code: outcome.failureCode,
      }),
      disposition: reviewInput.value.disposition,
      reviewDecisionRecorded: true,
      reviewerAccepted: false,
      humanPresenceProven: false,
      reviewAuthorizationProven: false,
      repairAuthorized: next.state === "REPAIR_AUTHORIZED",
    };
  });
}

function reviewRejectOptions(active, frozenArtifact, at) {
  const exhaustedByDeadline = Date.parse(at) >= Date.parse(active.deadlineAt);
  const exhaustedByAttempts = active.verificationAttempts >= active.maxVerificationAttempts;
  const repairAuthorized = !exhaustedByDeadline && !exhaustedByAttempts;
  const failureCode = exhaustedByDeadline
    ? "budget-exhausted"
    : exhaustedByAttempts
      ? "verification-attempts-exhausted"
      : "review-rejected";
  return {
    repairAuthorized,
    transition: {
      operation: "review-reject",
      state: repairAuthorized ? "REPAIR_AUTHORIZED" : "FAILED",
      failureCode,
      changes: frozenArtifact.changes,
      receiptReviewSnapshotSha256: active.reviewSnapshotSha256,
      receiptAcceptanceArtifact: active.acceptanceArtifact,
      receiptAcceptanceArtifactSha256: active.acceptanceArtifactSha256,
      rejectedReviewSnapshotSha256: active.reviewSnapshotSha256,
      verificationAttempt: active.verificationAttempts,
    },
  };
}

async function installOrRecoverReviewRejectReceipt(paths, active, frozenArtifact) {
  const portableReceipt = receiptPath(active, active.generation + 1, "review-reject");
  const absoluteReceipt = join(paths.root, portableReceipt);
  const freshAt = new Date().toISOString();
  const freshDecision = reviewRejectOptions(active, frozenArtifact, freshAt);
  const fresh = buildRuntimeReceipt(active, freshDecision.transition, freshAt);
  try {
    const fileSha256 = await appendJson(paths.runtime, absoluteReceipt, fresh);
    return {
      portableReceipt,
      fileSha256,
      reused: false,
      ...freshDecision,
    };
  } catch (error) {
    if (!(error instanceof AutopilotError) || error.code !== "runtime-receipt-exists") throw error;
  }

  const source = await readBoundedJson(absoluteReceipt, "runtime-artifact-collision");
  if (!source) throw new AutopilotError("runtime-artifact-collision", "review rejection receipt disappeared");
  let existing;
  try {
    existing = strictRuntimeReceipt(source.raw);
  } catch {
    throw new AutopilotError("runtime-artifact-collision", "review rejection receipt failed strict validation");
  }
  const recoveredDecision = reviewRejectOptions(active, frozenArtifact, existing.at);
  const expected = buildRuntimeReceipt(active, recoveredDecision.transition, existing.at);
  if (canonicalSha256(existing) !== canonicalSha256(expected)) {
    throw new AutopilotError("runtime-artifact-collision", "review rejection receipt does not match active review");
  }
  return {
    portableReceipt,
    fileSha256: sha256(source.bytes),
    reused: true,
    ...recoveredDecision,
  };
}

export async function reviewRejectTask(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    const active = await readActive(paths);
    if (active.taskId !== taskId) {
      throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    }
    if (activeUsesV2(active)) {
      throw new AutopilotError("structured-review-required", "v2 runs require review-record input");
    }
    if (active.state !== "REVIEW_READY") {
      throw new AutopilotError("review-reject-state-invalid", "review rejection requires REVIEW_READY");
    }

    const frozenArtifact = await readBoundAcceptanceArtifact(paths, active);
    const installed = await installOrRecoverReviewRejectReceipt(paths, active, frozenArtifact);
    if (!installed.reused) {
      await hooks.afterReviewRejectReceiptInstalled?.({
        root,
        receiptPath: installed.portableReceipt,
      });
    }
    const next = buildTransitionActive(
      active,
      installed.transition,
      installed.portableReceipt,
      installed.fileSha256,
    );
    await atomicReplace(paths.active, next);
    return {
      ...envelope("review-reject", next, installed.repairAuthorized, {
        receipt: installed.portableReceipt,
        code: installed.transition.failureCode,
      }),
      repairAuthorized: installed.repairAuthorized,
    };
  });
}

function claimReceiptRecoveryError() {
  return new AutopilotError(
    "runtime-artifact-collision",
    "installed claim receipt does not match the resumable CLAIMING state",
  );
}

async function recoverInstalledClaimReceipt(paths, active) {
  const portableReceipt = receiptPath(active, active.generation + 1, "claim");
  const source = await readBoundedJson(join(paths.root, portableReceipt), "runtime-artifact-collision");
  if (!source) return null;
  let receipt;
  let declared;
  try {
    receipt = strictRuntimeReceipt(source.raw);
    declared = loadAutopilotTaskFromBindings(
      paths.root,
      active.taskId,
      active.claimedHead,
      active.inputBindings,
      active.projectHash,
      active.taskHash,
    );
  } catch {
    throw claimReceiptRecoveryError();
  }
  const outcomeValid = (receipt.state === "RUNNING" && receipt.failureCode === null)
    || (receipt.state === "FAILED" && receipt.failureCode !== null);
  if (receipt.operation !== "claim"
    || receipt.schemaVersion !== (activeUsesV2(active)
      ? AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
      : AUTOPILOT_RUNTIME_RECEIPT_SCHEMA)
    || receipt.runId !== active.runId
    || receipt.taskId !== active.taskId
    || receipt.generation !== active.generation + 1
    || receipt.taskHash !== active.taskHash
    || receipt.projectHash !== active.projectHash
    || receipt.claimedHead !== active.claimedHead
    || receipt.verificationAttempt !== 0
    || receipt.previousReceipt !== null
    || receipt.previousReceiptSha256 !== null
    || canonicalSha256(receipt.inputBindings) !== canonicalSha256(active.inputBindings)
    || receipt.executorId !== null
    || receipt.patchSha256 !== null
    || receipt.patchBytes !== null
    || receipt.candidateSnapshotSha256 !== null
    || (receipt.state === "RUNNING"
      && (receipt.changes.length !== 0
        || !successfulChecksMatchPlan(
          paths.root,
          active,
          declared.project,
          declared.task,
          receipt.checks,
          declared.task.baselineChecks,
        )))
    || !outcomeValid) {
    throw claimReceiptRecoveryError();
  }
  try {
    await validateReceiptChain(paths, receipt, new Set([portableReceipt]));
  } catch {
    throw claimReceiptRecoveryError();
  }
  const next = buildTransitionActive(active, {
    state: receipt.state,
    failureCode: receipt.failureCode,
  }, portableReceipt, sha256(source.bytes));
  await atomicReplace(paths.active, next);
  return envelope("claim", next, next.state === "RUNNING", {
    receipt: portableReceipt,
    code: receipt.failureCode,
  });
}

export async function claimTask(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths, false);
    let loaded;
    let preCheckError = null;
    if (active) {
      if (active.taskId !== taskId) {
        throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
      }
      if (active.state !== "CLAIMING") {
        throw new AutopilotError("active-run-exists", "the repository already has an active run");
      }
      const recovered = await recoverInstalledClaimReceipt(paths, active);
      if (recovered) return recovered;
      try {
        loaded = await assertActiveBinding(root, active);
        await assertCleanGitRepository(root, active.claimedHead);
      } catch (error) {
        preCheckError = error;
      }
    } else {
      loaded = await loadAutopilotTask(root, taskId);
      if (loaded.task.status !== "READY") throw new AutopilotError("task-not-ready", "claim requires TaskSpec status READY");
      const head = await assertCleanGitRepository(root);
      if (loaded.project.schemaVersion === AUTOPILOT_PROJECT_SCHEMA_V2) {
        await captureControllerSource(loaded.project);
      }
      assertPreparedBoundPatchLineage(root, loaded);
      const inputBindings = bindInputsToHead(loaded, head);
      await validateAllowedPathResolutions(loaded);
      const started = new Date();
      const v2 = loaded.project.schemaVersion === AUTOPILOT_PROJECT_SCHEMA_V2;
      active = strictActive({
        schemaVersion: v2 ? AUTOPILOT_ACTIVE_SCHEMA_V2 : AUTOPILOT_ACTIVE_SCHEMA,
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
        rejectedReviewSnapshotSha256: null,
        executorId: null,
        patchSha256: null,
        patchBytes: null,
        candidateSnapshotSha256: null,
        stopConditions: loaded.task.stopConditions,
        acceptanceArtifact: null,
        acceptanceArtifactSha256: null,
        ...(v2
          ? {
              pendingOperation: null,
              reviewDecisionArtifact: null,
              reviewDecisionArtifactSha256: null,
              controllerSourceArtifact: null,
              controllerSourceArtifactSha256: null,
              reviewIntentArtifact: null,
              reviewIntentArtifactSha256: null,
            }
          : {}),
      });
      await atomicReplace(paths.active, active);
      await hooks.afterClaimingPersisted?.({ root });
    }

    let checks;
    if (preCheckError) {
      checks = { records: [], passed: false, budgetExhausted: false };
    } else {
      try {
        checks = runFixedChecks(root, loaded.project, loaded.task, loaded.task.baselineChecks, {
          deadlineMs: Date.parse(active.deadlineAt),
        });
      } catch {
        checks = { records: [], passed: false, budgetExhausted: false };
      }
    }
    let postCheckError = preCheckError;
    let worktreeCleanAtLastCheck = false;
    if (!postCheckError) {
      try {
        await assertCleanGitRepository(root, active.claimedHead);
        await assertActiveBinding(root, active);
        worktreeCleanAtLastCheck = true;
      } catch (error) {
        postCheckError = error;
      }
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
    }, {
      afterReceiptInstalled: hooks.afterClaimReceiptInstalled,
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

const MAX_PATCH_BYTES = 4 * 1024 * 1024;

async function readBoundPatch(path, maximum) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new AutopilotError("patch-size-mismatch", "bound patch is not a bounded regular file");
    }
    if (before.size > BigInt(maximum)) {
      throw new AutopilotError("patch-too-large", "bound patch exceeds maxPatchBytes");
    }
    const buffer = Buffer.allocUnsafe(maximum + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maximum) throw new AutopilotError("patch-too-large", "bound patch exceeds maxPatchBytes");
    }
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode
      || before.size !== after.size || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs || BigInt(offset) !== after.size) {
      throw new AutopilotError("patch-changed", "bound patch changed while being read");
    }
    return buffer.subarray(0, offset);
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("patch-not-readable", "bound patch is missing or unreadable");
  } finally {
    await handle?.close();
  }
}

function gitWithEnvironment(root, args, environment, options = {}) {
  return runGit(root, args, { ...options, env: environment });
}

function patchCommandRecord(result, durationMs) {
  const stdout = Buffer.from(result.stdout ?? "");
  const stderr = Buffer.from(result.stderr ?? "");
  return {
    id: "apply-patch",
    argvLabel: "git apply --index --whitespace=error-all <digest-bound-patch>",
    exitCode: Number.isInteger(result.status) ? result.status : null,
    signal: result.signal ?? null,
    timedOut: result.error?.code === "ETIMEDOUT",
    outputLimitExceeded: result.error?.code === "ENOBUFS",
    durationMs,
    stdout: outputSummary(stdout, result.error?.code === "ENOBUFS", DEFAULT_OUTPUT_BYTES),
    stderr: outputSummary(stderr, result.error?.code === "ENOBUFS", DEFAULT_OUTPUT_BYTES),
    passed: result.status === 0 && !result.error,
  };
}

async function previewBoundPatch(root, loaded, bytes, baseHead = "HEAD") {
  const directory = await mkdtemp(join(tmpdir(), "sdw-bound-patch-"));
  const index = join(directory, "index");
  const objectDirectory = join(directory, "objects");
  try {
    await mkdir(objectDirectory);
    const sourceObjectsResult = runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    if (sourceObjectsResult.status !== 0 || sourceObjectsResult.stdout.trim() === "") {
      throw new AutopilotError("patch-preview-failed", "repository object directory could not be resolved");
    }
    let sourceObjectDirectory;
    try {
      sourceObjectDirectory = await realpath(sourceObjectsResult.stdout.trim());
    } catch {
      throw new AutopilotError("patch-preview-failed", "repository object directory could not be inspected");
    }
    const environment = {
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjectDirectory,
    };
    let result = gitWithEnvironment(root, ["read-tree", baseHead], environment);
    if (result.status !== 0) throw new AutopilotError("patch-preview-failed", "temporary index could not be initialized");
    result = gitWithEnvironment(root, ["apply", "--cached", "--check", "--whitespace=error-all"], environment, { input: bytes, timeoutMs: 30_000 });
    if (result.status !== 0) throw new AutopilotError("patch-invalid", "bound patch failed fixed git apply check");
    result = gitWithEnvironment(root, ["apply", "--cached", "--whitespace=error-all"], environment, { input: bytes, timeoutMs: 30_000 });
    if (result.status !== 0) throw new AutopilotError("patch-invalid", "bound patch could not be staged in temporary index");
    const names = gitWithEnvironment(root, ["diff", "--cached", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseHead, "--"], environment, { bytes: true });
    if (names.status !== 0) throw new AutopilotError("patch-preview-failed", "candidate paths could not be inspected");
    const fields = nulFields(names.stdout);
    if (fields.length % 2 !== 0) throw new AutopilotError("patch-preview-failed", "candidate path metadata is invalid");
    const identities = new Set();
    const changes = [];
    for (let index = 0; index < fields.length; index += 2) {
      const status = new TextDecoder("ascii", { fatal: true }).decode(fields[index]);
      const path = decodePath(fields[index + 1]);
      if (!/^[AMDT]$/.test(status)) throw new AutopilotError("patch-preview-failed", "candidate status is invalid");
      const identity = policyPathKey(path);
      if (identities.has(identity)) throw new AutopilotError("path-alias-collision", "candidate contains path aliases");
      identities.add(identity);
      changes.push({ path, statuses: [`tracked:${status}`] });
    }
    changes.sort((left, right) => left.path.localeCompare(right.path));
    assertAllowedPathsVisibleToGit(root, loaded.task.allowedPaths);
    if (changes.length > loaded.task.budget.maxChangedFiles) {
      throw new AutopilotError("changed-file-budget-exceeded", "bound patch exceeds maxChangedFiles");
    }
    if (changes.length === 0) {
      throw new AutopilotError("patch-no-delta", "bound patch must produce a candidate change");
    }
    for (const change of changes) {
      const ignored = runGit(root, ["check-ignore", "-q", "--no-index", "--", change.path]);
      if (ignored.status === 0) throw new AutopilotError("allowed-path-ignored", "candidate path is ignored");
      if (ignored.status !== 1) throw new AutopilotError("git-ignore-check-failed", "candidate ignore policy could not be verified");
      const oldMode = runGit(root, ["--literal-pathspecs", "ls-tree", "-z", baseHead, "--", change.path], { bytes: true });
      const newMode = gitWithEnvironment(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", change.path], environment, { bytes: true });
      if (oldMode.status !== 0 || newMode.status !== 0) throw new AutopilotError("patch-mode-invalid", "candidate modes could not be inspected");
      for (const record of [...nulFields(oldMode.stdout), ...nulFields(newMode.stdout)]) {
        const mode = record.subarray(0, 6).toString("ascii");
        if (!new Set(["100644", "100755"]).has(mode)) {
          throw new AutopilotError("patch-mode-invalid", "bound patch may change only regular blobs");
        }
      }
      if (loaded.project.protectedPaths.some((path) => policyPathsOverlap(change.path, path))) {
        throw new AutopilotError("protected-path-change", "bound patch changes a protected path");
      }
      if (loaded.task.forbiddenPaths.some((path) => policyPathsOverlap(change.path, path))) {
        throw new AutopilotError("forbidden-path-change", "bound patch changes a forbidden path");
      }
      if (!loaded.task.allowedPaths.some((path) => {
        const key = policyPathKey(path);
        const candidate = policyPathKey(change.path);
        return candidate === key || candidate.startsWith(`${key}/`);
      })) throw new AutopilotError("out-of-scope-change", "bound patch changes a path outside allowedPaths");
      await validateAllowedPathResolution(
        root,
        change.path,
        loaded.project.protectedPaths,
        loaded.task.allowedPaths,
        loaded.task.forbiddenPaths,
      );
    }
    const diff = gitWithEnvironment(root, ["diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", baseHead, "--"], environment, { bytes: true });
    if (diff.status !== 0) throw new AutopilotError("patch-preview-failed", "candidate diff could not be captured");
    return { changes, snapshot: sha256(Buffer.concat([diff.stdout, Buffer.from(JSON.stringify(changes))])) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const PREPARED_BOUND_PATCH_KIND = "prepared-bound-patch-v1";
const BOUND_PATCH_KINDS = new Set(["bound-patch-v1", PREPARED_BOUND_PATCH_KIND]);
const PREPARED_PRESERVED_FIELDS = [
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
];

function usesBoundPatchExecutor(task) {
  return BOUND_PATCH_KINDS.has(task.execution.kind);
}

function assertClosedPreparedTransformation(intent, candidate, execution) {
  for (const field of PREPARED_PRESERVED_FIELDS) {
    if (canonicalSha256(intent[field]) !== canonicalSha256(candidate[field])) {
      throw new AutopilotError("candidate-compile-drift", "prepared TaskSpec changed a preserved field");
    }
  }
  for (const field of ["write", "commit", "push", "release"]) {
    if (intent.authority[field] !== candidate.authority[field]) {
      throw new AutopilotError("candidate-compile-drift", "prepared TaskSpec changed preserved authority");
    }
  }
  if (candidate.status !== "READY"
    || candidate.authority.invokeAgent !== false
    || candidate.authority.applyPatch !== true
    || candidate.authority.network !== false
    || canonicalSha256(candidate.execution) !== canonicalSha256(execution)) {
    throw new AutopilotError("candidate-compile-drift", "prepared TaskSpec exceeded the closed transformation");
  }
}

function compileBoundPatchTask(intent, project, patchSha256, patchBytes, preparation) {
  const candidate = structuredClone(intent);
  candidate.status = "READY";
  const execution = {
    kind: PREPARED_BOUND_PATCH_KIND,
    patchSha256,
    patchBytes,
    preparation: structuredClone(preparation),
  };
  candidate.execution = execution;
  candidate.authority = {
    ...candidate.authority,
    invokeAgent: false,
    applyPatch: true,
    network: false,
  };
  const result = validateTaskSpec(candidate, project);
  if (!result.valid) {
    throw new AutopilotError(
      "candidate-compile-failed",
      "prepared TaskSpec failed strict validation",
      {
        details: result.errors.map(({ code, path, message }) => ({ code, path, message })),
      },
    );
  }
  assertClosedPreparedTransformation(intent, result.task, execution);
  return result.task;
}

function assertPatchIntent(loaded, expectedKind) {
  const codex = expectedKind === "codex-patch-intent-v1";
  if (loaded.task.status !== "DRAFT"
    || loaded.task.execution.kind !== expectedKind
    || loaded.task.authority.invokeAgent !== codex
    || loaded.task.authority.applyPatch !== false
    || loaded.task.authority.network !== codex) {
    throw new AutopilotError(
      "bound-patch-intent-required",
      `prepare requires an explicit DRAFT ${expectedKind} TaskSpec with exact authority`,
    );
  }
}

async function preparePatchTask(rootOption, taskId, patchPath, options, hooks = {}) {
  const { intentKind, producerEvidence } = options;
  const root = await resolveRepositoryRoot(rootOption);
  const loaded = await loadAutopilotTask(root, taskId);
  assertPatchIntent(loaded, intentKind);

  if ((intentKind === "codex-patch-intent-v1") !== (producerEvidence !== null)) {
    throw new AutopilotError(
      "producer-receipt-required",
      "Codex patch preparation requires producer evidence and manual preparation must not provide it",
    );
  }

  const gitHead = await assertCleanGitRepository(root);
  const firstBindings = bindInputsToHead(loaded, gitHead);
  await validateAllowedPathResolutions(loaded);

  const maximum = Math.min(loaded.project.hardLimits.maxPatchBytes, MAX_PATCH_BYTES);
  const bytes = await readBoundPatch(patchPath, maximum);
  if (bytes.length === 0) {
    throw new AutopilotError("patch-size-mismatch", "candidate patch must not be empty");
  }
  const digest = sha256(bytes);
  const preview = await previewBoundPatch(root, loaded, bytes, gitHead);
  let producer = null;
  await hooks.afterPreview?.({ root });

  await assertCleanGitRepository(root, gitHead);
  const reloaded = await loadAutopilotTask(root, taskId);
  assertPatchIntent(reloaded, intentKind);
  assertReloadUnchanged(loaded, reloaded);
  const secondBindings = bindInputsToHead(reloaded, gitHead);
  if (canonicalSha256(firstBindings) !== canonicalSha256(secondBindings)) {
    throw new AutopilotError("input-binding-changed", "candidate source binding changed during preparation");
  }
  await validateAllowedPathResolutions(reloaded);
  const projectBinding = {
    ...secondBindings[0],
    canonicalSha256: reloaded.projectHash,
  };
  const taskBinding = {
    ...secondBindings[1],
    canonicalSha256: reloaded.taskHash,
  };
  if (producerEvidence !== null) {
    const sourceBindingSha256 = codexProducerSourceBindingSha256(
      gitHead,
      projectBinding,
      taskBinding,
    );
    const promptSha256 = sha256(codexProducerPrompt(
      reloaded.project,
      reloaded.task,
      sourceBindingSha256,
    ));
    const producerResult = validateCodexProducerReceipt(producerEvidence, reloaded.project, {
      sourceBindingSha256,
      promptSha256,
      patchSha256: digest,
      patchBytes: bytes.length,
      candidateSnapshotSha256: preview.snapshot,
    });
    if (!producerResult.valid) {
      throw new AutopilotError(
        "producer-receipt-invalid",
        "Codex producer evidence failed strict structural and source-binding validation",
        { details: producerResult.errors.map(({ code, path, message }) => ({ code, path, message })) },
      );
    }
    producer = producerResult.receipt;
  }
  const preparation = {
    sourceHead: gitHead,
    project: projectBinding,
    task: taskBinding,
    candidateSnapshotSha256: preview.snapshot,
    producer,
  };
  const finalReadyTask = compileBoundPatchTask(
    reloaded.task,
    reloaded.project,
    digest,
    bytes.length,
    preparation,
  );
  const readyTaskHash = canonicalSha256(finalReadyTask);

  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "prepare",
    state: "PREPARED_NOT_AUTHORIZED",
    execution: "not-attempted",
    taskId,
    gitHead,
    sourceTask: portableTaskSummary(reloaded.task),
    readyTask: finalReadyTask,
    hashes: {
      projectSha256: reloaded.projectHash,
      sourceTaskSha256: reloaded.taskHash,
      readyTaskSha256: readyTaskHash,
      patchSha256: digest,
      candidateSnapshotSha256: preview.snapshot,
    },
    patchBytes: bytes.length,
    inputs: secondBindings,
    changes: preview.changes,
    transformation: {
      changedFields: [
        "status",
        "execution.kind",
        "execution.patchSha256",
        "execution.patchBytes",
        "execution.preparation",
        "authority.applyPatch",
        ...(intentKind === "codex-patch-intent-v1"
          ? ["authority.invokeAgent", "authority.network"]
          : []),
      ],
      installationRequired: true,
    },
    claims: {
      sourceIntentBoundToHead: true,
      worktreeCleanAtLastCheck: true,
      patchReadBoundedAndStable: true,
      patchPolicyPreviewExecuted: true,
      readyTaskStrictlyValidated: true,
      producerReceiptValidated: producer !== null,
      executionAuthorizedByPreparation: false,
      repositoryWrites: false,
      runtimeWrites: false,
      taskInstalled: false,
      taskExecuted: false,
      runtimeStateCreated: false,
      controllerInvokedAgent: false,
      taskNetworkAuthorized: false,
      shellUsed: false,
    },
  };
}

export function prepareBoundPatchTask(rootOption, taskId, patchPath, hooks = {}) {
  return preparePatchTask(
    rootOption,
    taskId,
    patchPath,
    { intentKind: "bound-patch-intent-v1", producerEvidence: null },
    hooks,
  );
}

export function prepareCodexPatchTask(rootOption, taskId, patchPath, producerEvidence, hooks = {}) {
  return preparePatchTask(
    rootOption,
    taskId,
    patchPath,
    { intentKind: "codex-patch-intent-v1", producerEvidence },
    hooks,
  );
}

function lineageFailure() {
  return new AutopilotError(
    "prepared-task-lineage-invalid",
    "prepared TaskSpec is not the exact reviewed successor of its bound intent",
  );
}

function sourceBinding(binding) {
  return {
    path: binding.path,
    fileSha256: binding.fileSha256,
    gitBlobOid: binding.gitBlobOid,
  };
}

function assertPreparedBoundPatchLineage(root, loaded) {
  if (loaded.task.execution.kind !== PREPARED_BOUND_PATCH_KIND) return;
  const preparation = loaded.task.execution.preparation;
  const head = currentHead(root);
  const parents = runGit(root, ["rev-list", "--parents", "-n", "1", head]);
  const parentFields = parents.stdout.trim().split(/\s+/u);
  if (parents.status !== 0
    || parentFields.length !== 2
    || parentFields[0] !== head
    || parentFields[1] !== preparation.sourceHead) {
    throw lineageFailure();
  }

  const changed = runGit(root, [
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--name-status",
    "-z",
    "--no-renames",
    preparation.sourceHead,
    head,
    "--",
  ], { bytes: true });
  if (changed.status !== 0) throw lineageFailure();
  const fields = nulFields(changed.stdout);
  const taskPath = `${loaded.project.taskDirectory}/${loaded.task.id}.json`;
  if (fields.length !== 2
    || fields[0].toString("ascii") !== "M"
    || decodePath(fields[1]) !== taskPath
    || preparation.project.path !== "autopilot/project.json"
    || preparation.task.path !== taskPath) {
    throw lineageFailure();
  }

  let source;
  try {
    source = loadAutopilotTaskFromBindings(
      root,
      loaded.task.id,
      preparation.sourceHead,
      [sourceBinding(preparation.project), sourceBinding(preparation.task)],
      preparation.project.canonicalSha256,
      preparation.task.canonicalSha256,
    );
  } catch {
    throw lineageFailure();
  }
  if (source.task.status !== "DRAFT"
    || !new Set(["bound-patch-intent-v1", "codex-patch-intent-v1"]).has(source.task.execution.kind)
    || (source.task.execution.kind === "codex-patch-intent-v1") !== (preparation.producer !== null)
    || loaded.projectHash !== preparation.project.canonicalSha256) {
    throw lineageFailure();
  }
  if (source.task.execution.kind === "codex-patch-intent-v1") {
    const sourceBindingSha256 = codexProducerSourceBindingSha256(
      preparation.sourceHead,
      preparation.project,
      preparation.task,
    );
    const promptSha256 = sha256(codexProducerPrompt(
      source.project,
      source.task,
      sourceBindingSha256,
    ));
    const producerResult = validateCodexProducerReceipt(
      preparation.producer,
      source.project,
      {
        sourceBindingSha256,
        promptSha256,
        patchSha256: loaded.task.execution.patchSha256,
        patchBytes: loaded.task.execution.patchBytes,
        candidateSnapshotSha256: preparation.candidateSnapshotSha256,
      },
    );
    if (!producerResult.valid
      || canonicalSha256(producerResult.receipt) !== canonicalSha256(preparation.producer)) {
      throw lineageFailure();
    }
  }
  const expected = compileBoundPatchTask(
    source.task,
    source.project,
    loaded.task.execution.patchSha256,
    loaded.task.execution.patchBytes,
    preparation,
  );
  if (canonicalSha256(expected) !== loaded.taskHash) throw lineageFailure();
}

function liveSnapshot(root, changes) {
  const diff = runGit(root, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "HEAD", "--"], { bytes: true });
  if (diff.status !== 0) throw new AutopilotError("git-diff-failed", "live diff could not be captured");
  return sha256(Buffer.concat([diff.stdout, Buffer.from(JSON.stringify(changes))]));
}

async function loadBoundPatchCandidate(root, taskId, patchPath, options = {}) {
  if (typeof patchPath !== "string" || patchPath === "") {
    throw new AutopilotError("missing-patch", "bounded patch execution requires a local patch file", {
      usage: true,
    });
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(patchPath)) {
    throw new AutopilotError("invalid-patch-path", "bound patch must be a local filesystem path", {
      usage: true,
    });
  }
  const loaded = options.loaded ?? await loadAutopilotTask(root, taskId);
  if (loaded.task.status !== "READY") {
    throw new AutopilotError("task-not-ready", "bound patch execution requires TaskSpec status READY");
  }
  if (!usesBoundPatchExecutor(loaded.task) || loaded.task.authority.applyPatch !== true) {
    throw new AutopilotError("apply-patch-not-authorized", "TaskSpec does not authorize the fixed patch executor");
  }
  assertPreparedBoundPatchLineage(root, loaded);
  const maximum = Math.min(loaded.project.hardLimits.maxPatchBytes, MAX_PATCH_BYTES);
  const bytes = await readBoundPatch(patchPath, maximum);
  if (bytes.length !== loaded.task.execution.patchBytes) {
    throw new AutopilotError("patch-size-mismatch", "bound patch byte count does not match TaskSpec");
  }
  const digest = sha256(bytes);
  if (digest !== loaded.task.execution.patchSha256) {
    throw new AutopilotError("patch-digest-mismatch", "bound patch digest does not match TaskSpec");
  }
  const preview = await previewBoundPatch(root, loaded, bytes, currentHead(root));
  if (loaded.task.execution.kind === PREPARED_BOUND_PATCH_KIND
    && preview.snapshot !== loaded.task.execution.preparation.candidateSnapshotSha256) {
    throw new AutopilotError(
      "prepared-candidate-snapshot-mismatch",
      "prepared patch no longer matches the reviewed source candidate snapshot",
    );
  }
  return { loaded, bytes, digest, preview };
}

export async function preflightBoundPatchTask(rootOption, taskId, patchPath) {
  const root = await resolveRepositoryRoot(rootOption);
  const candidate = await loadBoundPatchCandidate(root, taskId, patchPath);
  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "preflight-patch",
    state: "PATCH_READY",
    taskId,
    executorId: AUTOPILOT_EXECUTOR_ID,
    patchSha256: candidate.digest,
    patchBytes: candidate.bytes.length,
    candidateSnapshotSha256: candidate.preview.snapshot,
  };
}

export async function executeBoundPatchTask(rootOption, taskId, patchPath, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (!new Set(["RUNNING", "EXECUTING"]).has(active.state)) {
      throw new AutopilotError("apply-patch-state-invalid", "bound patch requires RUNNING or recoverable EXECUTING");
    }
    const loaded = await assertActiveBinding(root, active);
    const { bytes, digest, preview } = await loadBoundPatchCandidate(root, taskId, patchPath, { loaded });
    if (active.state === "RUNNING") {
      await assertCleanGitRepository(root, active.claimedHead);
      active = strictActive({
        ...active,
        state: "EXECUTING",
        generation: active.generation + 1,
        executorId: AUTOPILOT_EXECUTOR_ID,
        patchSha256: digest,
        patchBytes: bytes.length,
        candidateSnapshotSha256: preview.snapshot,
      });
      await atomicReplace(paths.active, active);
      await hooks.afterExecutingPersisted?.({ root });
    } else if (active.patchSha256 !== digest
      || active.patchBytes !== bytes.length
      || active.candidateSnapshotSha256 !== preview.snapshot) {
      throw new AutopilotError("executing-binding-mismatch", "EXECUTING state does not match the supplied patch");
    }

    const portableReceipt = receiptPath(active, active.generation + 1, "apply-patch");
    const absoluteReceipt = join(root, portableReceipt);
    let changes = [];
    let command = null;
    const auditEvidence = {};
    let installed;
    let next;
    try {
      await assertActiveBinding(root, active);
      let alreadyApplied = false;
      try {
        await assertCleanGitRepository(root, active.claimedHead);
      } catch {
        changes = await auditDiff(root, loaded.task, loaded.project, auditEvidence);
        if (liveSnapshot(root, changes) !== preview.snapshot) {
          throw new AutopilotError("partial-patch-state", "live diff is neither clean nor the complete candidate");
        }
        alreadyApplied = true;
      }
      const receiptAlreadyExists = await artifactExists(absoluteReceipt);
      if (!alreadyApplied && receiptAlreadyExists) {
        throw new AutopilotError("runtime-artifact-collision", "apply receipt exists while the candidate is not applied");
      }
      if (!alreadyApplied) {
        if (deadlineExceeded(active)) throw new AutopilotError("budget-exhausted", "patch execution deadline was exceeded");
        await assertActiveBinding(root, active);
        await hooks.beforeActualApply?.({ root });
        if (deadlineExceeded(active)) throw new AutopilotError("budget-exhausted", "patch execution deadline was exceeded");
        await assertCleanGitRepository(root, active.claimedHead);
        await assertActiveBinding(root, active);
        const remainingMs = Math.max(1, Math.min(30_000, Date.parse(active.deadlineAt) - Date.now()));
        const started = Date.now();
        const result = hooks.runApply
          ? await hooks.runApply({ root, bytes, timeoutMs: remainingMs })
          : runGit(root, ["apply", "--index", "--whitespace=error-all"], {
            input: bytes,
            maxBuffer: DEFAULT_OUTPUT_BYTES,
            timeoutMs: remainingMs,
          });
        command = patchCommandRecord(result, Date.now() - started);
        if (!command.passed) throw new AutopilotError("patch-apply-failed", "fixed git apply --index failed");
        await assertActiveBinding(root, active);
        if (deadlineExceeded(active)) throw new AutopilotError("budget-exhausted", "patch execution deadline was exceeded");
        changes = await auditDiff(root, loaded.task, loaded.project, auditEvidence);
        if (liveSnapshot(root, changes) !== preview.snapshot) {
          throw new AutopilotError("patch-postcondition-failed", "applied diff does not match the preview candidate");
        }
        await hooks.afterActualApply?.({ root });
      }
      const options = {
        operation: "apply-patch",
        state: "EXECUTED",
        checks: command ? [command] : [],
        changes,
        claims: { controllerAppliedTaskChanges: true, diffAuditExecuted: true, submodulesIncluded: true },
        executorId: AUTOPILOT_EXECUTOR_ID,
        patchSha256: digest,
        patchBytes: bytes.length,
        candidateSnapshotSha256: preview.snapshot,
      };
      if (alreadyApplied && receiptAlreadyExists) {
        const existing = await readBoundedJson(absoluteReceipt, "runtime-artifact-collision");
        if (!existing) throw new AutopilotError("runtime-artifact-collision", "apply receipt disappeared");
        let prior;
        try {
          prior = strictRuntimeReceipt(existing.raw);
        } catch {
          throw new AutopilotError("runtime-artifact-collision", "apply receipt failed strict validation");
        }
        options.checks = prior.checks;
      }
      const receipt = buildRuntimeReceipt(active, options);
      installed = await installOrReuseArtifact(
        paths,
        portableReceipt,
        receipt,
        strictRuntimeReceipt,
        true,
      );
      next = buildTransitionActive(active, options, portableReceipt, installed.fileSha256);
    } catch (error) {
      if (error instanceof AutopilotError
        && new Set(["runtime-artifact-collision", "runtime-receipt-exists"]).has(error.code)) throw error;
      const failureCode = error instanceof AutopilotError ? error.code : "patch-executor-failed";
      if (changes.length === 0) {
        try {
          changes = await auditDiff(root, loaded.task, loaded.project, auditEvidence);
        } catch {
          changes = [];
        }
      }
      const failed = await transition(paths, active, {
        operation: "apply-patch",
        state: "FAILED",
        failureCode,
        checks: command ? [command] : [],
        changes,
        claims: {
          controllerAppliedTaskChanges: changes.length > 0,
          diffAuditExecuted: auditEvidence.diffAuditExecuted === true,
          submodulesIncluded: auditEvidence.submodulesIncluded === true,
        },
        executorId: AUTOPILOT_EXECUTOR_ID,
        patchSha256: digest,
        patchBytes: bytes.length,
        candidateSnapshotSha256: preview.snapshot,
      });
      return envelope("apply-patch", failed.active, false, {
        receipt: failed.receipt,
        code: failureCode,
      });
    }
    await hooks.afterApplyReceiptInstalled?.({ root, receiptPath: portableReceipt });
    await atomicReplace(paths.active, next);
    return {
      ...envelope("apply-patch", next, true, { receipt: portableReceipt }),
      executorId: AUTOPILOT_EXECUTOR_ID,
      patchSha256: digest,
      patchBytes: bytes.length,
      candidateSnapshotSha256: preview.snapshot,
    };
  });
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

function verifyReceiptRecoveryError() {
  return new AutopilotError(
    "runtime-artifact-collision",
    "installed verify receipt does not match the resumable VERIFYING state",
  );
}

async function recoverInstalledVerifyReceipt(paths, active) {
  const portableReceipt = receiptPath(active, active.generation + 1, "verify");
  const source = await readBoundedJson(join(paths.root, portableReceipt), "runtime-artifact-collision");
  if (!source) return null;
  let receipt;
  let declared;
  try {
    receipt = strictRuntimeReceipt(source.raw);
    declared = loadAutopilotTaskFromBindings(
      paths.root,
      active.taskId,
      active.claimedHead,
      active.inputBindings,
      active.projectHash,
      active.taskHash,
    );
  } catch {
    throw verifyReceiptRecoveryError();
  }
  const receiptExecutor = receipt.executorId === null ? null : {
    executorId: receipt.executorId,
    patchSha256: receipt.patchSha256,
    patchBytes: receipt.patchBytes,
    candidateSnapshotSha256: receipt.candidateSnapshotSha256,
  };
  const activeExecutor = active.executorId === null ? null : {
    executorId: active.executorId,
    patchSha256: active.patchSha256,
    patchBytes: active.patchBytes,
    candidateSnapshotSha256: active.candidateSnapshotSha256,
  };
  const outcomeValid = (receipt.state === "REVIEW_READY" && receipt.failureCode === null)
    || (receipt.state === "NO_DELTA" && receipt.failureCode === "no-delta")
    || (receipt.state === "REPAIR_AUTHORIZED" && receipt.failureCode !== null)
    || (receipt.state === "FAILED" && receipt.failureCode !== null);
  if (receipt.operation !== "verify"
    || receipt.runId !== active.runId
    || receipt.taskId !== active.taskId
    || receipt.generation !== active.generation + 1
    || receipt.taskHash !== active.taskHash
    || receipt.projectHash !== active.projectHash
    || receipt.claimedHead !== active.claimedHead
    || receipt.verificationAttempt !== active.verificationAttempts
    || receipt.previousReceipt !== active.lastReceipt
    || receipt.previousReceiptSha256 !== active.lastReceiptSha256
    || canonicalSha256(receipt.inputBindings) !== canonicalSha256(active.inputBindings)
    || canonicalSha256(receiptExecutor) !== canonicalSha256(activeExecutor)
    || (receipt.state === "REVIEW_READY"
      && !successfulChecksMatchPlan(
        paths.root,
        active,
        declared.project,
        declared.task,
        receipt.checks,
        declared.task.acceptanceChecks,
        receipt.changes,
      ))
    || !outcomeValid) {
    throw verifyReceiptRecoveryError();
  }
  let chain;
  try {
    chain = await validateReceiptChain(paths, receipt, new Set([portableReceipt]));
  } catch {
    throw verifyReceiptRecoveryError();
  }
  if (active.rejectedReviewSnapshotSha256 !== null
    && !chain.has(active.rejectedReviewSnapshotSha256)) {
    throw verifyReceiptRecoveryError();
  }
  if (receipt.acceptanceArtifact !== null) {
    let artifact;
    try {
      artifact = await readAcceptanceArtifactByHash(paths, active, receipt.reviewSnapshotSha256);
    } catch {
      throw verifyReceiptRecoveryError();
    }
    if (canonicalSha256(artifact.changes) !== canonicalSha256(receipt.changes)) {
      throw verifyReceiptRecoveryError();
    }
  }
  const next = buildTransitionActive(active, {
    state: receipt.state,
    failureCode: receipt.failureCode,
    reviewSnapshotSha256: receipt.reviewSnapshotSha256,
    acceptanceArtifact: receipt.acceptanceArtifact,
    acceptanceArtifactSha256: receipt.acceptanceArtifactSha256,
    executorId: receipt.executorId,
    patchSha256: receipt.patchSha256,
    patchBytes: receipt.patchBytes,
    candidateSnapshotSha256: receipt.candidateSnapshotSha256,
  }, portableReceipt, sha256(source.bytes));
  await atomicReplace(paths.active, next);
  if (next.state === "REVIEW_READY") await readBoundAcceptanceArtifact(paths, next);
  return envelope("verify", next, next.state === "REVIEW_READY", {
    receipt: portableReceipt,
    code: receipt.failureCode,
  });
}

export async function verifyTask(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (!new Set(["RUNNING", "REPAIR_AUTHORIZED", "EXECUTED", "VERIFYING"]).has(active.state)) {
      throw new AutopilotError("verify-state-invalid", "active run is not eligible for verify");
    }
    const recovering = active.state === "VERIFYING";
    if (recovering) {
      const recovered = await recoverInstalledVerifyReceipt(paths, active);
      if (recovered) return recovered;
    }
    const declared = loadClaimBoundDeclaration(root, active);
    const activeUsesBoundExecutor = active.executorId === AUTOPILOT_EXECUTOR_ID;
    if (usesBoundPatchExecutor(declared.task) !== activeUsesBoundExecutor
      || (!recovering
        && usesBoundPatchExecutor(declared.task) !== (active.state === "EXECUTED"))) {
      throw new AutopilotError("verify-state-invalid", "bound patch verify requires EXECUTED");
    }
    if (!recovering && active.verificationAttempts >= active.maxVerificationAttempts) {
      const failed = await failedTransition(paths, active, new AutopilotError(
        "verification-attempts-exhausted",
        "verification attempt budget is exhausted",
      ));
      return envelope("verify", failed.active, false, { receipt: failed.receipt });
    }

    if (!recovering) {
      active = strictActive({
        ...active,
        state: "VERIFYING",
        generation: active.generation + 1,
        verificationAttempts: active.verificationAttempts + 1,
        failureCode: null,
      });
      await atomicReplace(paths.active, active);
      await hooks.afterVerifyingPersisted?.({ root });
    }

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
      if (active.rejectedReviewSnapshotSha256 !== null
        && reviewSnapshotSha256 === active.rejectedReviewSnapshotSha256) {
        const repairAllowed = active.verificationAttempts < active.maxVerificationAttempts;
        const rejectedArtifactPath = `${RUNTIME_DIRECTORY}/acceptance/${reviewSnapshotSha256}.json`;
        const replayed = await transition(paths, active, {
          operation: "verify",
          state: repairAllowed ? "REPAIR_AUTHORIZED" : "FAILED",
          failureCode: "rejected-snapshot-replayed",
          checks: [],
          changes,
          claims: verificationEvidence,
          receiptReviewSnapshotSha256: reviewSnapshotSha256,
          receiptAcceptanceArtifact: rejectedArtifactPath,
          receiptAcceptanceArtifactSha256: reviewSnapshotSha256,
          verificationAttempt: active.verificationAttempts,
        });
        return envelope("verify", replayed.active, false, {
          receipt: replayed.receipt,
          code: "rejected-snapshot-replayed",
        });
      }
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
      checks = runFixedChecks(root, loaded.project, loaded.task, loaded.task.acceptanceChecks, {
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
      }, {
        afterReceiptInstalled: hooks.afterVerifyReceiptInstalled,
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
    executorId: active.executorId,
    patchSha256: active.patchSha256,
    patchBytes: active.patchBytes,
    candidateSnapshotSha256: active.candidateSnapshotSha256,
    reviewSnapshotSha256: active.reviewSnapshotSha256,
  };
}

function advanceTransition(result) {
  const transition = {
    operation: result.operation,
    state: result.state,
    ok: result.ok,
  };
  if (result.receipt) transition.receipt = result.receipt;
  if (result.error?.code) transition.code = result.error.code;
  return transition;
}

function advanceEnvelope(result, transitions, stopReason, ok = result.ok) {
  const output = {
    ...result,
    ok,
    operation: "advance",
    transitions,
    stopReason,
  };
  if (!ok && !output.error) {
    output.error = {
      code: stopReason,
      message: "bounded advance stopped before REVIEW_READY",
    };
  }
  return output;
}

export async function advanceBoundPatchTask(rootOption, taskId, patchPath, hooks = {}) {
  let current = await statusTask(rootOption, taskId);
  const transitions = [];
  let patchPreflighted = false;

  for (let step = 0; step < 5; step += 1) {
    if (current.state === "REVIEW_READY") {
      const status = current.operation === "status"
        ? current
        : await statusTask(rootOption, taskId);
      return advanceEnvelope(status, transitions, "review-required", true);
    }
    if (new Set(["FAILED", "NO_DELTA", "REPAIR_AUTHORIZED", "CLOSE_PENDING"]).has(current.state)) {
      const code = current.failureCode
        ?? current.error?.code
        ?? ({
          CLOSE_PENDING: "close-recovery-required",
          REPAIR_AUTHORIZED: "external-repair-required",
          NO_DELTA: "no-delta",
          FAILED: "runtime-failed",
        }[current.state]);
      return advanceEnvelope(current, transitions, code, false);
    }
    if (new Set(["IDLE", "CLAIMING", "RUNNING", "EXECUTING"]).has(current.state) && !patchPreflighted) {
      const preflight = await preflightBoundPatchTask(rootOption, taskId, patchPath);
      transitions.push(advanceTransition(preflight));
      patchPreflighted = true;
    }
    let result;
    if (new Set(["IDLE", "CLAIMING"]).has(current.state)) {
      result = await claimTask(rootOption, taskId, hooks.claim);
    } else if (new Set(["RUNNING", "EXECUTING"]).has(current.state)) {
      result = await executeBoundPatchTask(rootOption, taskId, patchPath, hooks.apply);
    } else if (new Set(["EXECUTED", "VERIFYING"]).has(current.state)) {
      result = await verifyTask(rootOption, taskId, hooks.verify);
    } else {
      return advanceEnvelope(current, transitions, "advance-state-invalid", false);
    }
    transitions.push(advanceTransition(result));
    if (!result.ok) {
      return advanceEnvelope(
        result,
        transitions,
        result.error?.code ?? result.failureCode ?? "advance-step-failed",
        false,
      );
    }
    current = result;
  }
  throw new AutopilotError("advance-step-limit", "bounded advance exceeded its fixed transition limit");
}

function terminalReceiptPath(active, operation) {
  return receiptPath(active, active.generation + 1, operation);
}

export function buildTerminalReceipt(active, operation, reason, changes, at = new Date().toISOString()) {
  const terminalState = operation === "close" ? "CLOSED_SNAPSHOT" : "PARKED";
  const v2 = activeUsesV2(active);
  const closeReviewFields = v2 && operation === "close"
    ? {
        reviewDecisionRecorded: true,
        reviewDisposition: "proceed-to-close",
        reviewDecisionArtifact: active.reviewDecisionArtifact,
        reviewDecisionArtifactSha256: active.reviewDecisionArtifactSha256,
        controllerSourceArtifact: active.controllerSourceArtifact,
        controllerSourceArtifactSha256: active.controllerSourceArtifactSha256,
        reviewIntentArtifact: active.reviewIntentArtifact,
        reviewIntentArtifactSha256: active.reviewIntentArtifactSha256,
        closeIntentArtifact: active.pendingOperation.closeIntentArtifact,
        closeIntentArtifactSha256: active.pendingOperation.closeIntentArtifactSha256,
      }
    : emptyV2ReviewReceiptFields();
  const receipt = {
    schemaVersion: v2 ? AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2 : AUTOPILOT_RUNTIME_RECEIPT_SCHEMA,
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
    executorId: active.executorId,
    patchSha256: active.patchSha256,
    patchBytes: active.patchBytes,
    candidateSnapshotSha256: active.candidateSnapshotSha256,
    ...(v2 ? closeReviewFields : {}),
  };
  return strictRuntimeReceipt(receipt);
}

export function buildTerminalArchive(
  active,
  operation,
  reason,
  changes,
  terminalReceipt,
  terminalReceiptSha256,
  v2ReceiptLineage = null,
) {
  const generation = active.generation + 1;
  const terminalState = operation === "close" ? "CLOSED_SNAPSHOT" : "PARKED";
  const v2 = activeUsesV2(active);
  const closeReviewFields = v2 && operation === "close"
    ? {
        reviewDecisionRecorded: true,
        reviewDisposition: "proceed-to-close",
        reviewDecisionArtifact: active.reviewDecisionArtifact,
        reviewDecisionArtifactSha256: active.reviewDecisionArtifactSha256,
        controllerSourceArtifact: active.controllerSourceArtifact,
        controllerSourceArtifactSha256: active.controllerSourceArtifactSha256,
        reviewIntentArtifact: active.reviewIntentArtifact,
        reviewIntentArtifactSha256: active.reviewIntentArtifactSha256,
        closeIntentArtifact: active.pendingOperation.closeIntentArtifact,
        closeIntentArtifactSha256: active.pendingOperation.closeIntentArtifactSha256,
      }
    : emptyV2ReviewReceiptFields();
  const archive = {
    schemaVersion: v2 ? AUTOPILOT_ARCHIVE_SCHEMA_V2 : AUTOPILOT_ARCHIVE_SCHEMA,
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
    acceptanceReceipt: operation === "close"
      ? v2 ? v2ReceiptLineage?.acceptanceReceipt ?? null : active.lastReceipt
      : null,
    acceptanceReceiptSha256: operation === "close"
      ? v2 ? v2ReceiptLineage?.acceptanceReceiptSha256 ?? null : active.lastReceiptSha256
      : null,
    reviewSnapshotSha256: operation === "close" ? active.reviewSnapshotSha256 : null,
    changes,
    acceptanceArtifact: operation === "close" ? active.acceptanceArtifact : null,
    acceptanceArtifactSha256: operation === "close" ? active.acceptanceArtifactSha256 : null,
    closureScope: operation === "close" ? "frozen-acceptance-artifact" : null,
    liveWorktreeFrozen: false,
    executorId: active.executorId,
    patchSha256: active.patchSha256,
    patchBytes: active.patchBytes,
    candidateSnapshotSha256: active.candidateSnapshotSha256,
    ...(v2 ? {
      reviewReceipt: operation === "close" ? v2ReceiptLineage?.reviewReceipt ?? null : null,
      reviewReceiptSha256: operation === "close" ? v2ReceiptLineage?.reviewReceiptSha256 ?? null : null,
      ...closeReviewFields,
    } : {}),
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

function buildCloseIntent(active) {
  return strictCloseIntentArtifact({
    schemaVersion: AUTOPILOT_CLOSE_INTENT_SCHEMA,
    runId: active.runId,
    taskId: active.taskId,
    taskHash: active.taskHash,
    projectHash: active.projectHash,
    claimedHead: active.claimedHead,
    reviewSnapshotSha256: active.reviewSnapshotSha256,
    acceptanceArtifact: active.acceptanceArtifact,
    acceptanceArtifactSha256: active.acceptanceArtifactSha256,
    previousReceipt: active.lastReceipt,
    previousReceiptSha256: active.lastReceiptSha256,
    reviewDecisionArtifact: active.reviewDecisionArtifact,
    reviewDecisionArtifactSha256: active.reviewDecisionArtifactSha256,
    controllerSourceArtifact: active.controllerSourceArtifact,
    controllerSourceArtifactSha256: active.controllerSourceArtifactSha256,
    reviewIntentArtifact: active.reviewIntentArtifact,
    reviewIntentArtifactSha256: active.reviewIntentArtifactSha256,
  });
}

function expectedCloseOperation(active, at) {
  const intent = buildCloseIntent(active);
  const intentBinding = contentArtifactBinding(intent, "intents");
  const receiptGeneration = active.state === "CLOSE_PENDING"
    ? active.generation + 1
    : active.generation + 2;
  return {
    intent,
    intentBinding,
    pending: {
      kind: "close-v1",
      at,
      reviewDecisionArtifact: active.reviewDecisionArtifact,
      reviewDecisionArtifactSha256: active.reviewDecisionArtifactSha256,
      controllerSourceArtifact: active.controllerSourceArtifact,
      controllerSourceArtifactSha256: active.controllerSourceArtifactSha256,
      reviewIntentArtifact: active.reviewIntentArtifact,
      reviewIntentArtifactSha256: active.reviewIntentArtifactSha256,
      closeIntentArtifact: intentBinding.path,
      closeIntentArtifactSha256: intentBinding.hash,
      receipt: receiptPath(active, receiptGeneration, "close"),
    },
  };
}

async function assertV2CloseEvidence(root, paths, active, loaded) {
  const frozenArtifact = await readBoundAcceptanceArtifact(paths, active);
  const reviewReceiptSource = await readBoundedJson(
    join(root, active.lastReceipt),
    "corrupt-runtime-receipt",
  );
  if (!reviewReceiptSource || sha256(reviewReceiptSource.bytes) !== active.lastReceiptSha256) {
    throw new AutopilotError("corrupt-runtime-receipt", "recorded review receipt binding is invalid");
  }
  const reviewReceipt = strictRuntimeReceipt(reviewReceiptSource.raw);
  if (reviewReceipt.schemaVersion !== AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
    || reviewReceipt.operation !== "review-record"
    || reviewReceipt.state !== "REVIEW_RECORDED"
    || reviewReceipt.reviewDisposition !== "proceed-to-close") {
    throw new AutopilotError("structured-review-required", "close requires a proceed-to-close v2 review receipt");
  }
  const recorded = await readRecordedReviewArtifacts(paths, reviewReceipt);
  const currentSource = await captureControllerSource(loaded.project, active);
  if (contentArtifactBinding(currentSource.artifact, "controller-sources").hash
      !== active.controllerSourceArtifactSha256
    || canonicalSha256(recorded.source) !== active.controllerSourceArtifactSha256) {
    throw new AutopilotError("controller-source-changed", "close controller source differs from recorded review source");
  }
  const evidence = {};
  const liveChanges = await auditDiff(root, loaded.task, loaded.project, evidence);
  const liveArtifact = await buildAcceptanceArtifact(root, active, liveChanges);
  if (canonicalSha256(liveArtifact) !== active.reviewSnapshotSha256) {
    throw new AutopilotError("close-snapshot-changed", "live worktree no longer matches the frozen acceptance artifact");
  }
  return { frozenArtifact, currentSource, reviewReceipt, recorded };
}

async function closeV2Operation(root, paths, initialActive, hooks) {
  let active = initialActive;
  if (active.state === "REVIEW_READY") {
    throw new AutopilotError("structured-review-required", "v2 close requires a recorded proceed-to-close decision");
  }
  if (!new Set(["REVIEW_RECORDED", "CLOSE_PENDING"]).has(active.state)) {
    throw new AutopilotError("close-state-invalid", "v2 close requires REVIEW_RECORDED");
  }
  const loaded = await assertActiveBinding(root, active);
  const before = await assertV2CloseEvidence(root, paths, active, loaded);
  const at = active.state === "CLOSE_PENDING"
    ? active.pendingOperation.at
    : new Date().toISOString();
  const expected = expectedCloseOperation(active, at);
  if (active.state === "REVIEW_RECORDED") {
    active = strictActive({
      ...active,
      state: "CLOSE_PENDING",
      generation: active.generation + 1,
      pendingOperation: expected.pending,
    });
    await atomicReplace(paths.active, active);
    await hooks.afterClosePending?.({ root, active: structuredClone(active) });
  } else if (canonicalSha256(active.pendingOperation) !== canonicalSha256(expected.pending)) {
    throw new AutopilotError("close-operation-mismatch", "close retry does not match the latched operation");
  }

  await installOrReuseArtifact(
    paths,
    expected.intentBinding.path,
    expected.intent,
    strictCloseIntentArtifact,
  );
  await hooks.afterCloseIntentInstalled?.({ root, path: expected.intentBinding.path });
  await readCloseIntentArtifact(paths, {
    ...active,
    previousReceipt: active.lastReceipt,
    previousReceiptSha256: active.lastReceiptSha256,
    closeIntentArtifact: expected.intentBinding.path,
    closeIntentArtifactSha256: expected.intentBinding.hash,
  });
  const afterIntent = await assertV2CloseEvidence(root, paths, active, loaded);
  if (afterIntent.currentSource.snapshotSha256 !== before.currentSource.snapshotSha256) {
    throw new AutopilotError("controller-source-changed", "controller source changed during close");
  }
  await hooks.afterFinalLiveValidation?.({
    root,
    artifactPath: active.acceptanceArtifact,
    artifactSha256: active.acceptanceArtifactSha256,
  });

  const changes = before.frozenArtifact.changes;
  const terminalReceipt = buildTerminalReceipt(active, "close", null, changes, at);
  const installedReceipt = await installOrReuseArtifact(
    paths,
    expected.pending.receipt,
    terminalReceipt,
    strictRuntimeReceipt,
    false,
  );
  await hooks.afterTerminalReceiptInstalled?.({ root, receiptPath: expected.pending.receipt });
  const generation = active.generation + 1;
  const archivePath = `${RUNTIME_DIRECTORY}/archive/${active.runId}-g${String(generation).padStart(6, "0")}-close.json`;
  const archive = buildTerminalArchive(
    active,
    "close",
    null,
    changes,
    expected.pending.receipt,
    installedReceipt.fileSha256,
    {
      acceptanceReceipt: before.recorded.intent.previousReceipt,
      acceptanceReceiptSha256: before.recorded.intent.previousReceiptSha256,
      reviewReceipt: active.lastReceipt,
      reviewReceiptSha256: active.lastReceiptSha256,
    },
  );
  await installOrReuseArtifact(paths, archivePath, archive, strictArchive);
  await hooks.afterArchiveInstalled?.({ root, archivePath });
  const finalEvidence = await assertV2CloseEvidence(root, paths, active, loaded);
  if (finalEvidence.currentSource.snapshotSha256 !== before.currentSource.snapshotSha256) {
    throw new AutopilotError("controller-source-changed", "controller source changed after close artifacts");
  }
  await rm(paths.active);
  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "close",
    state: "CLOSED_SNAPSHOT",
    runId: active.runId,
    taskId: active.taskId,
    generation,
    receipt: expected.pending.receipt,
    archive: archivePath,
    reviewDecisionRecorded: true,
    reviewGateControllerSourceManifestBound: true,
    reviewerAccepted: false,
    humanPresenceProven: false,
    reviewAuthorizationProven: false,
    externalOutcomeAchieved: false,
    merged: false,
    closureScope: "frozen-acceptance-artifact",
    liveWorktreeFrozen: false,
    acceptanceArtifact: active.acceptanceArtifact,
    acceptanceArtifactSha256: active.acceptanceArtifactSha256,
    rejectedReviewSnapshotSha256: active.rejectedReviewSnapshotSha256,
  };
}

async function closeOperation(rootOption, taskId, hooks = {}) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    let active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    if (activeUsesV2(active)) return closeV2Operation(root, paths, active, hooks);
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
      rejectedReviewSnapshotSha256: active.rejectedReviewSnapshotSha256,
    };
  });
}

async function parkOperation(rootOption, taskId, reason) {
  const root = await resolveRepositoryRoot(rootOption);
  return withControllerLock(root, async (paths) => {
    const active = await readActive(paths);
    if (active.taskId !== taskId) throw new AutopilotError("active-task-mismatch", "active run belongs to a different task");
    const unparkableStates = activeUsesV2(active)
      ? new Set(["REVIEW_READY", "REVIEW_RECORDING", "REVIEW_RECORDED", "CLOSE_PENDING"])
      : new Set(["REVIEW_READY", "CLOSE_PENDING"]);
    if (unparkableStates.has(active.state)) {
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
      rejectedReviewSnapshotSha256: active.rejectedReviewSnapshotSha256,
    };
  });
}

export function closeTask(rootOption, taskId, hooks = {}) {
  return closeOperation(rootOption, taskId, hooks);
}

export function parkTask(rootOption, taskId, reason) {
  return parkOperation(rootOption, taskId, reason);
}

function evidenceFailure(code = "evidence-bundle-invalid", message = "evidence bundle failed strict validation") {
  return new AutopilotError(code, message);
}

function strictEvidenceOid(value) {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
}

function parseStrictJsonBytes(bytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return parseJsonWithUniqueKeys(text);
  } catch {
    throw evidenceFailure();
  }
}

async function readStableBytes(path, maximum, code) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) {
      throw new AutopilotError(code, "bounded evidence input is invalid");
    }
    const chunks = [];
    let length = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximum + 1 - length));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > maximum) throw new AutopilotError(code, "bounded evidence input is too large");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, length);
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev
      || before.ino !== after.ino
      || before.mode !== after.mode
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
      || BigInt(bytes.length) !== after.size) {
      throw new AutopilotError(code, "bounded evidence input changed while it was read");
    }
    return bytes;
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError(code, "bounded evidence input is missing or unreadable");
  } finally {
    await handle?.close();
  }
}

function evidenceJsonRecord(path, bytes) {
  return {
    path,
    bytes: bytes.length,
    sha256: sha256(bytes),
    base64: bytes.toString("base64"),
  };
}

function evidenceBoundaries() {
  return Object.fromEntries(EVIDENCE_BOUNDARY_FIELDS.map((field) => [field, false]));
}

function evidenceV2Boundaries() {
  return Object.fromEntries(EVIDENCE_V2_BOUNDARY_FIELDS.map((field) => [field, new Set([
    "reviewDecisionRecorded",
    "reviewGateControllerSourceManifestBound",
  ]).has(field)]));
}

function decodeEvidenceJsonRecord(record, maximum) {
  if (!exactObject(record, EVIDENCE_JSON_RECORD_FIELDS)
    || !portableRuntimePath(record.path)
    || !Number.isInteger(record.bytes)
    || record.bytes < 0
    || record.bytes > maximum
    || !/^[0-9a-f]{64}$/u.test(record.sha256)) {
    throw evidenceFailure();
  }
  const bytes = decodeCanonicalBase64(record.base64);
  if (bytes === null
    || bytes.length !== record.bytes
    || sha256(bytes) !== record.sha256) {
    throw evidenceFailure();
  }
  return { bytes, raw: parseStrictJsonBytes(bytes) };
}

function gitBlobOid(bytes, expectedOid) {
  const algorithm = expectedOid.length === 40 ? "sha1" : expectedOid.length === 64 ? "sha256" : null;
  if (algorithm === null) return null;
  return createHash(algorithm)
    .update(Buffer.from(`blob ${bytes.length}\0`))
    .update(bytes)
    .digest("hex");
}

function decodeEvidenceGitBlob(record) {
  if (!exactObject(record, EVIDENCE_GIT_BLOB_FIELDS)
    || !strictEvidenceOid(record.commit)
    || !isPortableRepositoryPath(record.path)
    || !new Set(["project", "task"]).has(record.role)
    || !Number.isInteger(record.bytes)
    || record.bytes < 0
    || record.bytes > MAX_STATE_BYTES
    || !/^[0-9a-f]{64}$/u.test(record.fileSha256)
    || !strictEvidenceOid(record.gitBlobOid)
    || record.commit.length !== record.gitBlobOid.length
    || !/^[0-9a-f]{64}$/u.test(record.canonicalSha256)) {
    throw evidenceFailure();
  }
  const bytes = decodeCanonicalBase64(record.base64);
  if (bytes === null
    || bytes.length !== record.bytes
    || sha256(bytes) !== record.fileSha256
    || gitBlobOid(bytes, record.gitBlobOid) !== record.gitBlobOid) {
    throw evidenceFailure();
  }
  return { bytes, raw: parseStrictJsonBytes(bytes) };
}

function receiptPortablePath(receipt) {
  return `${RUNTIME_DIRECTORY}/receipts/${receipt.runId}/${String(receipt.generation).padStart(6, "0")}-${receipt.operation}.json`;
}

function evidenceRecordKey(record) {
  return `${record.commit}\0${record.path}`;
}

function checkPlanInternallyConsistent(project, declaredChecks, checks) {
  const recipes = checkRecipeMap(project);
  let cursor = 0;
  for (const id of declaredChecks) {
    const recipe = recipes.get(id);
    if (!recipe) return false;
    if (recipe.kind === "argv-v1") {
      const check = checks[cursor];
      const expectedLabel = EVIDENCE_PROJECT_FORMS.get(project)?.legacy === true
        ? recipe.argv.join(" ")
        : checkArgvLabel(recipe);
      if (!check?.passed || check.id !== id || check.argvLabel !== expectedLabel) return false;
      cursor += 1;
      continue;
    }
    if (recipe.kind !== "allowed-js-syntax-v1") return false;
    const first = checks[cursor];
    if (!first?.passed || first.id !== id) return false;
    if (first.argvLabel === "node --check <no-existing-allowed-js-files>") {
      cursor += 1;
      continue;
    }
    let index = 1;
    while (cursor < checks.length && checks[cursor].id === id) {
      const check = checks[cursor];
      if (!check.passed || check.argvLabel !== `node --check <allowed-js-file:${index}>`) return false;
      cursor += 1;
      index += 1;
    }
    if (index === 1) return false;
  }
  return cursor === checks.length;
}

function executorBinding(value) {
  return value.executorId === null ? null : {
    executorId: value.executorId,
    patchSha256: value.patchSha256,
    patchBytes: value.patchBytes,
    candidateSnapshotSha256: value.candidateSnapshotSha256,
  };
}

function receiptTransitionValid(previous, current) {
  if (previous.schemaVersion !== current.schemaVersion) return false;
  const v2 = current.schemaVersion === AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2;
  const generationDelta = current.operation === "review-reject" ? 1 : 2;
  if (current.generation !== previous.generation + generationDelta) return false;
  if (current.operation === "apply-patch") {
    return previous.operation === "claim"
      && previous.state === "RUNNING"
      && current.state === "EXECUTED"
      && current.verificationAttempt === 0;
  }
  if (current.operation === "verify") {
    return new Set(["RUNNING", "EXECUTED", "REPAIR_AUTHORIZED"]).has(previous.state)
      && current.verificationAttempt === previous.verificationAttempt + 1;
  }
  if (current.operation === "review-reject") {
    return !v2
      && previous.operation === "verify"
      && previous.state === "REVIEW_READY"
      && current.verificationAttempt === previous.verificationAttempt
      && current.reviewSnapshotSha256 === previous.reviewSnapshotSha256
      && current.acceptanceArtifact === previous.acceptanceArtifact
      && current.acceptanceArtifactSha256 === previous.acceptanceArtifactSha256
      && canonicalSha256(current.changes) === canonicalSha256(previous.changes);
  }
  if (current.operation === "review-record") {
    return v2
      && previous.operation === "verify"
      && previous.state === "REVIEW_READY"
      && current.verificationAttempt === previous.verificationAttempt
      && current.reviewSnapshotSha256 === previous.reviewSnapshotSha256
      && current.acceptanceArtifact === previous.acceptanceArtifact
      && current.acceptanceArtifactSha256 === previous.acceptanceArtifactSha256
      && canonicalSha256(current.changes) === canonicalSha256(previous.changes)
      && ((current.reviewDisposition === "proceed-to-close"
        && current.state === "REVIEW_RECORDED"
        && current.failureCode === null)
        || (current.reviewDisposition === "reject-candidate"
          && new Set(["REPAIR_AUTHORIZED", "FAILED"]).has(current.state)));
  }
  if (current.operation === "close") {
    return previous.operation === (v2 ? "review-record" : "verify")
      && previous.state === (v2 ? "REVIEW_RECORDED" : "REVIEW_READY")
      && current.state === "CLOSED_SNAPSHOT"
      && current.verificationAttempt === previous.verificationAttempt;
  }
  return false;
}

function validateReceiptSequence(archive, entries, project, task) {
  const v2 = archive.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA_V2;
  const receiptSchema = v2
    ? AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2
    : AUTOPILOT_RUNTIME_RECEIPT_SCHEMA;
  if (entries.length === 0
    || entries.length > MAX_EVIDENCE_RECEIPTS
    || task.status !== "READY"
    || project.schemaVersion !== (v2 ? AUTOPILOT_PROJECT_SCHEMA_V2 : AUTOPILOT_PROJECT_SCHEMA_V1)) {
    throw evidenceFailure();
  }
  const first = entries[0].receipt;
  if (first.operation !== "claim"
    || first.state !== "RUNNING"
    || first.generation !== 2
    || first.failureCode !== null
    || first.previousReceipt !== null
    || first.previousReceiptSha256 !== null
    || first.verificationAttempt !== 0
    || !checkPlanInternallyConsistent(project, task.baselineChecks, first.checks)) {
    throw evidenceFailure();
  }
  const inputBindings = first.inputBindings;
  if (inputBindings[0].path !== "autopilot/project.json"
    || inputBindings[1].path !== `autopilot/tasks/${archive.taskId}.json`) {
    throw evidenceFailure();
  }
  let boundExecutor = null;
  let latestRejectedSnapshot = null;
  for (let index = 0; index < entries.length; index += 1) {
    const { record, receipt } = entries[index];
    if (record.path !== receiptPortablePath(receipt)
      || receipt.schemaVersion !== receiptSchema
      || receipt.runId !== archive.runId
      || receipt.taskId !== archive.taskId
      || receipt.taskHash !== archive.taskHash
      || receipt.projectHash !== archive.projectHash
      || receipt.claimedHead !== archive.claimedHead
      || receipt.verificationAttempt > task.budget.maxVerificationAttempts
      || canonicalSha256(receipt.inputBindings) !== canonicalSha256(inputBindings)) {
      throw evidenceFailure();
    }
    if (receipt.operation === "claim") {
      if (index !== 0 || executorBinding(receipt) !== null) throw evidenceFailure();
    } else if (receipt.operation === "apply-patch") {
      if (boundExecutor !== null || executorBinding(receipt) === null) throw evidenceFailure();
      boundExecutor = executorBinding(receipt);
    } else if (canonicalSha256(executorBinding(receipt)) !== canonicalSha256(boundExecutor)) {
      throw evidenceFailure();
    }
    if (receipt.operation === "verify"
      && receipt.state === "REVIEW_READY"
      && !checkPlanInternallyConsistent(project, task.acceptanceChecks, receipt.checks)) {
      throw evidenceFailure();
    }
    if (receipt.operation === "review-reject") {
      if (v2) throw evidenceFailure();
      if (latestRejectedSnapshot !== null) throw evidenceFailure();
      latestRejectedSnapshot = receipt.reviewSnapshotSha256;
    } else if (receipt.operation === "review-record"
      && receipt.reviewDisposition === "reject-candidate") {
      if (!v2 || latestRejectedSnapshot !== null) throw evidenceFailure();
      latestRejectedSnapshot = receipt.reviewSnapshotSha256;
    } else if (receipt.operation === "verify"
      && receipt.failureCode === "rejected-snapshot-replayed") {
      const repairAllowed = receipt.verificationAttempt < task.budget.maxVerificationAttempts;
      if (latestRejectedSnapshot === null
        || receipt.reviewSnapshotSha256 !== latestRejectedSnapshot
        || receipt.acceptanceArtifactSha256 !== latestRejectedSnapshot
        || receipt.state !== (repairAllowed ? "REPAIR_AUTHORIZED" : "FAILED")) {
        throw evidenceFailure();
      }
    } else if (receipt.operation === "verify" && receipt.state === "REVIEW_READY") {
      if (latestRejectedSnapshot !== null
        && receipt.reviewSnapshotSha256 === latestRejectedSnapshot) {
        throw evidenceFailure();
      }
      latestRejectedSnapshot = null;
    }
    if (index === 0) continue;
    const previous = entries[index - 1];
    if (receipt.previousReceipt !== previous.record.path
      || receipt.previousReceiptSha256 !== previous.record.sha256
      || receipt.generation <= previous.receipt.generation
      || !receiptTransitionValid(previous.receipt, receipt)) {
      throw evidenceFailure();
    }
  }
  const terminal = entries.at(-1);
  const review = v2 ? entries.at(-2) : null;
  const acceptance = v2 ? entries.at(-3) : entries.at(-2);
  if (terminal.receipt.operation !== "close"
    || terminal.receipt.state !== "CLOSED_SNAPSHOT"
    || terminal.receipt.failureCode !== null
    || terminal.record.path !== archive.terminalReceipt
    || terminal.record.sha256 !== archive.terminalReceiptSha256
    || terminal.receipt.generation !== archive.generation
    || acceptance?.record.path !== archive.acceptanceReceipt
    || acceptance?.record.sha256 !== archive.acceptanceReceiptSha256
    || (v2 && (review?.record.path !== archive.reviewReceipt
      || review?.record.sha256 !== archive.reviewReceiptSha256))
    || acceptance?.receipt.operation !== "verify"
    || acceptance?.receipt.state !== "REVIEW_READY"
    || (v2 && (review?.receipt.operation !== "review-record"
      || review.receipt.state !== "REVIEW_RECORDED"
      || review.receipt.reviewDisposition !== "proceed-to-close"
      || archive.reviewDecisionArtifact !== review.receipt.reviewDecisionArtifact
      || archive.reviewDecisionArtifactSha256 !== review.receipt.reviewDecisionArtifactSha256
      || archive.controllerSourceArtifact !== review.receipt.controllerSourceArtifact
      || archive.controllerSourceArtifactSha256 !== review.receipt.controllerSourceArtifactSha256
      || archive.reviewIntentArtifact !== review.receipt.reviewIntentArtifact
      || archive.reviewIntentArtifactSha256 !== review.receipt.reviewIntentArtifactSha256))
    || latestRejectedSnapshot !== null
    || canonicalSha256(executorBinding(archive)) !== canonicalSha256(boundExecutor)) {
    throw evidenceFailure();
  }
  const expectsExecutor = usesBoundPatchExecutor(task);
  if (expectsExecutor !== (boundExecutor !== null)) throw evidenceFailure();
  return {
    inputBindings,
    terminal: terminal.receipt,
    acceptance: acceptance.receipt,
    review: review?.receipt ?? null,
  };
}

function validateArtifactClosure(archive, receiptEntries, artifactEntries) {
  const expected = new Map();
  const add = (path, hash, changes) => {
    if (!portableRuntimePath(path) || !/^[0-9a-f]{64}$/u.test(hash)) throw evidenceFailure();
    const prior = expected.get(path);
    if (prior && (prior.hash !== hash || canonicalSha256(prior.changes) !== canonicalSha256(changes))) {
      throw evidenceFailure();
    }
    expected.set(path, { hash, changes });
  };
  add(archive.acceptanceArtifact, archive.acceptanceArtifactSha256, archive.changes);
  const rejected = new Set();
  for (const { receipt } of receiptEntries) {
    if (receipt.acceptanceArtifact !== null) {
      add(receipt.acceptanceArtifact, receipt.acceptanceArtifactSha256, receipt.changes);
    }
    if (receipt.operation === "review-reject"
      || (receipt.operation === "review-record" && receipt.reviewDisposition === "reject-candidate")
      || (receipt.operation === "verify" && receipt.failureCode === "rejected-snapshot-replayed")) {
      rejected.add(receipt.reviewSnapshotSha256);
    }
  }
  if (rejected.has(archive.acceptanceArtifactSha256)
    || artifactEntries.length !== expected.size
    || artifactEntries.length === 0
    || artifactEntries.length > MAX_EVIDENCE_ARTIFACTS) {
    throw evidenceFailure();
  }
  const actualPaths = artifactEntries.map(({ record }) => record.path);
  if (new Set(actualPaths).size !== actualPaths.length
    || actualPaths.join("\0") !== [...actualPaths].sort().join("\0")) {
    throw evidenceFailure();
  }
  for (const { record, artifact } of artifactEntries) {
    const binding = expected.get(record.path);
    if (!binding
      || canonicalSha256(artifact) !== binding.hash
      || record.path !== `${RUNTIME_DIRECTORY}/acceptance/${binding.hash}.json`
      || artifact.runId !== archive.runId
      || artifact.taskId !== archive.taskId
      || artifact.taskHash !== archive.taskHash
      || artifact.projectHash !== archive.projectHash
      || artifact.claimedHead !== archive.claimedHead
      || canonicalSha256(artifact.changes) !== canonicalSha256(binding.changes)) {
      throw evidenceFailure();
    }
  }
}

function validateClosedChangeScope(project, task, changes) {
  if (!strictChanges(changes)
    || changes.length > task.budget.maxChangedFiles
    || (task.requiresChanges ? changes.length === 0 : changes.length !== 0)) {
    throw evidenceFailure();
  }
  const identities = new Set();
  for (const change of changes) {
    const identity = policyPathKey(change.path);
    if (identities.has(identity)
      || project.protectedPaths.some((path) => policyPathsOverlap(change.path, path))
      || task.forbiddenPaths.some((path) => policyPathsOverlap(change.path, path))) {
      throw evidenceFailure();
    }
    identities.add(identity);
    const allowed = task.allowedPaths.some((path) => {
      const key = policyPathKey(path);
      return identity === key || identity.startsWith(`${key}/`);
    });
    if (!allowed) throw evidenceFailure();
  }
}

function validateBoundPatchClosure(archive, receiptEntries, artifactEntries, task) {
  const applyReceipts = receiptEntries.filter(({ receipt }) => receipt.operation === "apply-patch");
  if (!usesBoundPatchExecutor(task)) {
    if (applyReceipts.length !== 0 || executorBinding(archive) !== null) throw evidenceFailure();
    return;
  }
  const finalArtifact = artifactEntries.find(({ record }) => record.path === archive.acceptanceArtifact)?.artifact;
  if (!finalArtifact || applyReceipts.length !== 1 || finalArtifact.untrackedFiles.length !== 0) {
    throw evidenceFailure();
  }
  const apply = applyReceipts[0].receipt;
  const trackedPatchBytes = decodeCanonicalBase64(finalArtifact.trackedPatch.base64);
  if (trackedPatchBytes === null
    || task.execution.patchSha256 !== archive.patchSha256
    || task.execution.patchBytes !== archive.patchBytes
    || apply.patchSha256 !== task.execution.patchSha256
    || apply.patchBytes !== task.execution.patchBytes
    || canonicalSha256(apply.changes) !== canonicalSha256(archive.changes)
    || canonicalSha256(finalArtifact.changes) !== canonicalSha256(archive.changes)) {
    throw evidenceFailure();
  }
  const candidateSnapshotSha256 = sha256(Buffer.concat([
    trackedPatchBytes,
    Buffer.from(JSON.stringify(finalArtifact.changes)),
  ]));
  if (archive.candidateSnapshotSha256 !== candidateSnapshotSha256
    || apply.candidateSnapshotSha256 !== candidateSnapshotSha256
    || (task.execution.kind === PREPARED_BOUND_PATCH_KIND
      && task.execution.preparation.candidateSnapshotSha256 !== candidateSnapshotSha256)) {
    throw evidenceFailure();
  }
}

function validatedProject(raw, expectedHash) {
  const result = validateProjectConfig(raw);
  if (result.valid && canonicalSha256(result.project) === expectedHash) {
    EVIDENCE_PROJECT_FORMS.set(result.project, { canonical: result.project, legacy: false });
    return result.project;
  }
  const legacy = Array.isArray(raw?.checks)
    && raw.checks.length === LEGACY_FIXED_CHECK_IDS.length
    && raw.checks.every((id, index) => id === LEGACY_FIXED_CHECK_IDS[index]);
  if (!legacy) throw evidenceFailure();
  const adaptedRaw = {
    ...raw,
    checks: raw.checks.map((id) => structuredClone(LEGACY_FIXED_CHECK_RECIPES[id])),
  };
  const adapted = validateProjectConfig(adaptedRaw);
  if (!adapted.valid) throw evidenceFailure();
  const canonical = { ...adapted.project, checks: [...raw.checks] };
  if (canonicalSha256(canonical) !== expectedHash) throw evidenceFailure();
  EVIDENCE_PROJECT_FORMS.set(adapted.project, { canonical, legacy: true });
  return adapted.project;
}

function evidenceProjectCanonical(project) {
  return EVIDENCE_PROJECT_FORMS.get(project)?.canonical ?? project;
}

function validatedTask(raw, project, taskId, expectedHash) {
  const result = validateTaskSpec(raw, project);
  if (!result.valid
    || result.task.id !== taskId
    || canonicalSha256(result.task) !== expectedHash) {
    throw evidenceFailure();
  }
  return result.task;
}

function validateGitBlobClosure(archive, inputBindings, entries) {
  if (entries.length < 2 || entries.length > MAX_EVIDENCE_GIT_BLOBS) throw evidenceFailure();
  if (!strictEvidenceOid(archive.claimedHead)
    || entries.some(({ record }) => record.commit.length !== archive.claimedHead.length
      || record.gitBlobOid.length !== archive.claimedHead.length)) {
    throw evidenceFailure();
  }
  const keys = entries.map(({ record }) => evidenceRecordKey(record));
  if (new Set(keys).size !== keys.length || keys.join("\0") !== [...keys].sort().join("\0")) {
    throw evidenceFailure();
  }
  const map = new Map(entries.map((entry) => [evidenceRecordKey(entry.record), entry]));
  const expectedKeys = new Set();
  const requireBlob = (commit, role, binding, canonicalHash) => {
    const key = `${commit}\0${binding.path}`;
    const entry = map.get(key);
    expectedKeys.add(key);
    if (!entry
      || entry.record.role !== role
      || entry.record.fileSha256 !== binding.fileSha256
      || entry.record.gitBlobOid !== binding.gitBlobOid
      || entry.record.canonicalSha256 !== canonicalHash) {
      throw evidenceFailure();
    }
    return entry.raw;
  };
  const projectRaw = requireBlob(archive.claimedHead, "project", inputBindings[0], archive.projectHash);
  const project = validatedProject(projectRaw, archive.projectHash);
  const taskRaw = requireBlob(archive.claimedHead, "task", inputBindings[1], archive.taskHash);
  const task = validatedTask(taskRaw, project, archive.taskId, archive.taskHash);
  if (task.execution.kind === PREPARED_BOUND_PATCH_KIND) {
    const preparation = task.execution.preparation;
    const sourceProjectRaw = requireBlob(
      preparation.sourceHead,
      "project",
      preparation.project,
      preparation.project.canonicalSha256,
    );
    const sourceProject = validatedProject(sourceProjectRaw, preparation.project.canonicalSha256);
    const sourceTaskRaw = requireBlob(
      preparation.sourceHead,
      "task",
      preparation.task,
      preparation.task.canonicalSha256,
    );
    const sourceTask = validatedTask(
      sourceTaskRaw,
      sourceProject,
      archive.taskId,
      preparation.task.canonicalSha256,
    );
    if (sourceTask.status !== "DRAFT"
      || !new Set(["bound-patch-intent-v1", "codex-patch-intent-v1"]).has(sourceTask.execution.kind)
      || (sourceTask.execution.kind === "codex-patch-intent-v1") !== (preparation.producer !== null)
      || canonicalSha256(evidenceProjectCanonical(sourceProject)) !== archive.projectHash) {
      throw evidenceFailure();
    }
    if (preparation.producer !== null) {
      const sourceBindingSha256 = codexProducerSourceBindingSha256(
        preparation.sourceHead,
        preparation.project,
        preparation.task,
      );
      const promptSha256 = sha256(codexProducerPrompt(
        evidenceProjectCanonical(sourceProject),
        sourceTask,
        sourceBindingSha256,
      ));
      const producer = validateCodexProducerReceipt(preparation.producer, sourceProject, {
        sourceBindingSha256,
        promptSha256,
        patchSha256: task.execution.patchSha256,
        patchBytes: task.execution.patchBytes,
        candidateSnapshotSha256: preparation.candidateSnapshotSha256,
      });
      if (!producer.valid
        || canonicalSha256(producer.receipt) !== canonicalSha256(preparation.producer)) {
        throw evidenceFailure();
      }
    }
    const rebuilt = compileBoundPatchTask(
      sourceTask,
      sourceProject,
      task.execution.patchSha256,
      task.execution.patchBytes,
      preparation,
    );
    if (canonicalSha256(rebuilt) !== archive.taskHash) throw evidenceFailure();
  }
  if (expectedKeys.size !== map.size) throw evidenceFailure();
  return { project, task };
}

function validateEvidenceBundleV1(bundle) {
  if (!exactObject(bundle, EVIDENCE_BUNDLE_FIELDS)
    || bundle.schemaVersion !== AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA
    || bundle.toolVersion !== VERSION
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(bundle.runId)
    || !/^SDW-AUTO-[0-9]{3,}$/u.test(bundle.taskId)
    || bundle.terminalState !== "CLOSED_SNAPSHOT"
    || !strictEvidenceOid(bundle.claimedHead)
    || !/^[0-9a-f]{64}$/u.test(bundle.projectHash)
    || !/^[0-9a-f]{64}$/u.test(bundle.taskHash)
    || !exactObject(bundle.boundaries, EVIDENCE_BOUNDARY_FIELDS)
    || EVIDENCE_BOUNDARY_FIELDS.some((field) => bundle.boundaries[field] !== false)
    || !Array.isArray(bundle.receipts)
    || !Array.isArray(bundle.acceptanceArtifacts)
    || !Array.isArray(bundle.gitBlobs)
    || bundle.receipts.length === 0
    || bundle.receipts.length > MAX_EVIDENCE_RECEIPTS
    || bundle.acceptanceArtifacts.length === 0
    || bundle.acceptanceArtifacts.length > MAX_EVIDENCE_ARTIFACTS
    || bundle.gitBlobs.length < 2
    || bundle.gitBlobs.length > MAX_EVIDENCE_GIT_BLOBS) {
    throw evidenceFailure();
  }
  let decodedBytes = 0;
  const archiveSource = decodeEvidenceJsonRecord(bundle.archive, MAX_STATE_BYTES);
  decodedBytes += archiveSource.bytes.length;
  const archive = strictArchive(archiveSource.raw);
  const receiptEntries = bundle.receipts.map((record) => {
    const source = decodeEvidenceJsonRecord(record, MAX_STATE_BYTES);
    decodedBytes += source.bytes.length;
    return { record, receipt: strictRuntimeReceipt(source.raw) };
  });
  const artifactEntries = bundle.acceptanceArtifacts.map((record) => {
    const source = decodeEvidenceJsonRecord(record, MAX_ACCEPTANCE_ARTIFACT_BYTES);
    decodedBytes += source.bytes.length;
    return { record, artifact: strictAcceptanceArtifact(source.raw) };
  });
  const gitBlobEntries = bundle.gitBlobs.map((record) => {
    const source = decodeEvidenceGitBlob(record);
    decodedBytes += source.bytes.length;
    return { record, raw: source.raw };
  });
  if (decodedBytes > MAX_EVIDENCE_DECODED_BYTES
    || archive.schemaVersion !== AUTOPILOT_ARCHIVE_SCHEMA
    || receiptEntries.some(({ receipt }) => receipt.schemaVersion !== AUTOPILOT_RUNTIME_RECEIPT_SCHEMA)
    || archive.runId !== bundle.runId
    || archive.taskId !== bundle.taskId
    || archive.terminalState !== bundle.terminalState
    || archive.claimedHead !== bundle.claimedHead
    || archive.projectHash !== bundle.projectHash
    || archive.taskHash !== bundle.taskHash
    || archive.terminalState !== "CLOSED_SNAPSHOT"
    || bundle.archive.path !== `${RUNTIME_DIRECTORY}/archive/${archive.runId}-g${String(archive.generation).padStart(6, "0")}-close.json`) {
    throw evidenceFailure();
  }
  const preliminaryBindings = receiptEntries[0]?.receipt.inputBindings;
  if (!strictBindingList(preliminaryBindings)) throw evidenceFailure();
  const declared = validateGitBlobClosure(archive, preliminaryBindings, gitBlobEntries);
  const sequence = validateReceiptSequence(archive, receiptEntries, declared.project, declared.task);
  if (canonicalSha256(sequence.inputBindings) !== canonicalSha256(preliminaryBindings)
    || archive.acceptanceArtifact !== sequence.terminal.acceptanceArtifact
    || archive.acceptanceArtifactSha256 !== sequence.terminal.acceptanceArtifactSha256
    || archive.reviewSnapshotSha256 !== sequence.terminal.reviewSnapshotSha256
    || canonicalSha256(archive.changes) !== canonicalSha256(sequence.terminal.changes)
    || archive.acceptanceArtifact !== sequence.acceptance.acceptanceArtifact
    || archive.acceptanceArtifactSha256 !== sequence.acceptance.acceptanceArtifactSha256
    || archive.reviewSnapshotSha256 !== sequence.acceptance.reviewSnapshotSha256
    || canonicalSha256(archive.changes) !== canonicalSha256(sequence.acceptance.changes)) {
    throw evidenceFailure();
  }
  validateArtifactClosure(archive, receiptEntries, artifactEntries);
  validateClosedChangeScope(declared.project, declared.task, archive.changes);
  for (const { artifact } of artifactEntries) {
    validateClosedChangeScope(declared.project, declared.task, artifact.changes);
  }
  validateBoundPatchClosure(archive, receiptEntries, artifactEntries, declared.task);
  return { archive, receiptEntries, artifactEntries, gitBlobEntries, ...declared };
}

function evidenceArtifactMap(entries, expected, directory) {
  const paths = entries.map(({ record }) => record.path);
  if (entries.length !== expected.size
    || new Set(paths).size !== paths.length
    || paths.join("\0") !== [...paths].sort().join("\0")) {
    throw evidenceFailure();
  }
  const map = new Map();
  for (const entry of entries) {
    const hash = expected.get(entry.record.path);
    if (hash === undefined
      || canonicalSha256(entry.artifact) !== hash
      || !contentAddressedRuntimePath(entry.record.path, hash, directory)) {
      throw evidenceFailure();
    }
    map.set(entry.record.path, entry.artifact);
  }
  return map;
}

function validateV2ReviewArtifactClosure(
  archive,
  receiptEntries,
  decisionEntries,
  sourceEntries,
  reviewIntentEntries,
  closeIntentEntries,
  project,
) {
  const expectedDecisions = new Map();
  const expectedSources = new Map();
  const expectedReviewIntents = new Map();
  const expectedCloseIntents = new Map();
  const add = (map, path, hash) => {
    if (!portableRuntimePath(path) || !/^[0-9a-f]{64}$/u.test(hash)) throw evidenceFailure();
    if (map.has(path) && map.get(path) !== hash) throw evidenceFailure();
    map.set(path, hash);
  };
  for (const { receipt } of receiptEntries) {
    if (receipt.operation === "review-record") {
      add(expectedDecisions, receipt.reviewDecisionArtifact, receipt.reviewDecisionArtifactSha256);
      add(expectedSources, receipt.controllerSourceArtifact, receipt.controllerSourceArtifactSha256);
      add(expectedReviewIntents, receipt.reviewIntentArtifact, receipt.reviewIntentArtifactSha256);
    }
    if (receipt.operation === "close") {
      add(expectedCloseIntents, receipt.closeIntentArtifact, receipt.closeIntentArtifactSha256);
    }
  }
  add(expectedDecisions, archive.reviewDecisionArtifact, archive.reviewDecisionArtifactSha256);
  add(expectedSources, archive.controllerSourceArtifact, archive.controllerSourceArtifactSha256);
  add(expectedReviewIntents, archive.reviewIntentArtifact, archive.reviewIntentArtifactSha256);
  add(expectedCloseIntents, archive.closeIntentArtifact, archive.closeIntentArtifactSha256);

  const decisions = evidenceArtifactMap(decisionEntries, expectedDecisions, "review-decisions");
  const sources = evidenceArtifactMap(sourceEntries, expectedSources, "controller-sources");
  const reviewIntents = evidenceArtifactMap(reviewIntentEntries, expectedReviewIntents, "intents");
  const closeIntents = evidenceArtifactMap(closeIntentEntries, expectedCloseIntents, "intents");
  for (const { receipt } of receiptEntries) {
    if (receipt.operation !== "review-record") continue;
    const decision = decisions.get(receipt.reviewDecisionArtifact);
    const source = sources.get(receipt.controllerSourceArtifact);
    const intent = reviewIntents.get(receipt.reviewIntentArtifact);
    const manifest = strictControllerSourceManifest(parseStrictJsonBytes(
      decodeCanonicalBase64(source.manifest.base64),
    ));
    if (!artifactIdentityMatches(decision, receipt)
      || !artifactIdentityMatches(source, receipt)
      || !artifactIdentityMatches(intent, receipt)
      || decision.reviewSnapshotSha256 !== receipt.reviewSnapshotSha256
      || decision.disposition !== receipt.reviewDisposition
      || intent.reviewSnapshotSha256 !== receipt.reviewSnapshotSha256
      || intent.acceptanceArtifact !== receipt.acceptanceArtifact
      || intent.acceptanceArtifactSha256 !== receipt.acceptanceArtifactSha256
      || intent.previousReceipt !== receipt.previousReceipt
      || intent.previousReceiptSha256 !== receipt.previousReceiptSha256
      || intent.reviewDecisionArtifact !== receipt.reviewDecisionArtifact
      || intent.reviewDecisionArtifactSha256 !== receipt.reviewDecisionArtifactSha256
      || intent.controllerSourceArtifact !== receipt.controllerSourceArtifact
      || intent.controllerSourceArtifactSha256 !== receipt.controllerSourceArtifactSha256
      || source.manifest.sha256 !== project.controllerSourceManifest.manifestSha256
      || source.sourceSetSha256 !== project.controllerSourceManifest.sourceSetSha256
      || manifest.toolVersion !== project.controllerSourceManifest.toolVersion) {
      throw evidenceFailure();
    }
  }
  const terminalEntry = receiptEntries.at(-1);
  const previousEntry = receiptEntries.at(-2);
  const terminal = terminalEntry.receipt;
  const previous = previousEntry.receipt;
  const terminalReviewIntent = reviewIntents.get(previous.reviewIntentArtifact);
  const closeIntent = closeIntents.get(terminal.closeIntentArtifact);
  if (!artifactIdentityMatches(closeIntent, terminal)
    || terminal.previousReceipt !== previousEntry.record.path
    || terminal.previousReceiptSha256 !== previousEntry.record.sha256
    || previous.operation !== "review-record"
    || previous.state !== "REVIEW_RECORDED"
    || archive.reviewReceipt !== previousEntry.record.path
    || archive.reviewReceiptSha256 !== previousEntry.record.sha256
    || archive.acceptanceReceipt !== terminalReviewIntent?.previousReceipt
    || archive.acceptanceReceiptSha256 !== terminalReviewIntent?.previousReceiptSha256
    || RECEIPT_V2_REVIEW_FIELDS.slice(0, -2).some((field) => terminal[field] !== previous[field])
    || closeIntent.reviewSnapshotSha256 !== terminal.reviewSnapshotSha256
    || closeIntent.acceptanceArtifact !== terminal.acceptanceArtifact
    || closeIntent.acceptanceArtifactSha256 !== terminal.acceptanceArtifactSha256
    || closeIntent.previousReceipt !== terminal.previousReceipt
    || closeIntent.previousReceiptSha256 !== terminal.previousReceiptSha256
    || closeIntent.reviewDecisionArtifact !== terminal.reviewDecisionArtifact
    || closeIntent.reviewDecisionArtifactSha256 !== terminal.reviewDecisionArtifactSha256
    || closeIntent.controllerSourceArtifact !== terminal.controllerSourceArtifact
    || closeIntent.controllerSourceArtifactSha256 !== terminal.controllerSourceArtifactSha256
    || closeIntent.reviewIntentArtifact !== terminal.reviewIntentArtifact
    || closeIntent.reviewIntentArtifactSha256 !== terminal.reviewIntentArtifactSha256
    || RECEIPT_V2_REVIEW_FIELDS.some((field) => archive[field] !== terminal[field])) {
    throw evidenceFailure();
  }
}

function validateEvidenceBundleV2(bundle) {
  const expectedBoundaries = evidenceV2Boundaries();
  if (!exactObject(bundle, EVIDENCE_BUNDLE_V2_FIELDS)
    || bundle.schemaVersion !== AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V2
    || bundle.toolVersion !== VERSION
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(bundle.runId)
    || !/^SDW-AUTO-[0-9]{3,}$/u.test(bundle.taskId)
    || bundle.terminalState !== "CLOSED_SNAPSHOT"
    || !strictEvidenceOid(bundle.claimedHead)
    || !/^[0-9a-f]{64}$/u.test(bundle.projectHash)
    || !/^[0-9a-f]{64}$/u.test(bundle.taskHash)
    || canonicalSha256(bundle.boundaries) !== canonicalSha256(expectedBoundaries)
    || !Array.isArray(bundle.receipts)
    || !Array.isArray(bundle.acceptanceArtifacts)
    || !Array.isArray(bundle.gitBlobs)
    || !Array.isArray(bundle.reviewDecisions)
    || !Array.isArray(bundle.controllerSources)
    || !Array.isArray(bundle.reviewIntents)
    || !Array.isArray(bundle.closeIntents)
    || bundle.receipts.length < 4
    || bundle.receipts.length > MAX_EVIDENCE_RECEIPTS
    || bundle.acceptanceArtifacts.length === 0
    || bundle.acceptanceArtifacts.length > MAX_EVIDENCE_ARTIFACTS
    || bundle.reviewDecisions.length === 0
    || bundle.reviewDecisions.length > MAX_EVIDENCE_ARTIFACTS
    || bundle.controllerSources.length === 0
    || bundle.controllerSources.length > MAX_EVIDENCE_ARTIFACTS
    || bundle.reviewIntents.length === 0
    || bundle.reviewIntents.length > MAX_EVIDENCE_ARTIFACTS
    || bundle.closeIntents.length !== 1
    || bundle.gitBlobs.length < 2
    || bundle.gitBlobs.length > MAX_EVIDENCE_GIT_BLOBS) {
    throw evidenceFailure();
  }
  let decodedBytes = 0;
  const decodeJsonEntries = (records, maximum, validator) => records.map((record) => {
    const source = decodeEvidenceJsonRecord(record, maximum);
    decodedBytes += source.bytes.length;
    return { record, artifact: validator(source.raw) };
  });
  const archiveSource = decodeEvidenceJsonRecord(bundle.archive, MAX_STATE_BYTES);
  decodedBytes += archiveSource.bytes.length;
  const archive = strictArchive(archiveSource.raw);
  const receiptEntries = bundle.receipts.map((record) => {
    const source = decodeEvidenceJsonRecord(record, MAX_STATE_BYTES);
    decodedBytes += source.bytes.length;
    return { record, receipt: strictRuntimeReceipt(source.raw) };
  });
  const artifactEntries = decodeJsonEntries(
    bundle.acceptanceArtifacts,
    MAX_ACCEPTANCE_ARTIFACT_BYTES,
    strictAcceptanceArtifact,
  );
  const decisionEntries = decodeJsonEntries(
    bundle.reviewDecisions,
    MAX_STATE_BYTES,
    strictReviewDecisionArtifact,
  );
  const sourceEntries = decodeJsonEntries(
    bundle.controllerSources,
    MAX_CONTROLLER_SOURCE_ARTIFACT_BYTES,
    strictControllerSourceArtifact,
  );
  const reviewIntentEntries = decodeJsonEntries(
    bundle.reviewIntents,
    MAX_STATE_BYTES,
    strictReviewIntentArtifact,
  );
  const closeIntentEntries = decodeJsonEntries(
    bundle.closeIntents,
    MAX_STATE_BYTES,
    strictCloseIntentArtifact,
  );
  const gitBlobEntries = bundle.gitBlobs.map((record) => {
    const source = decodeEvidenceGitBlob(record);
    decodedBytes += source.bytes.length;
    return { record, raw: source.raw };
  });
  if (decodedBytes > MAX_EVIDENCE_DECODED_BYTES
    || archive.schemaVersion !== AUTOPILOT_ARCHIVE_SCHEMA_V2
    || receiptEntries.some(({ receipt }) => receipt.schemaVersion !== AUTOPILOT_RUNTIME_RECEIPT_SCHEMA_V2)
    || archive.runId !== bundle.runId
    || archive.taskId !== bundle.taskId
    || archive.terminalState !== bundle.terminalState
    || archive.claimedHead !== bundle.claimedHead
    || archive.projectHash !== bundle.projectHash
    || archive.taskHash !== bundle.taskHash
    || bundle.archive.path !== `${RUNTIME_DIRECTORY}/archive/${archive.runId}-g${String(archive.generation).padStart(6, "0")}-close.json`) {
    throw evidenceFailure();
  }
  const preliminaryBindings = receiptEntries[0]?.receipt.inputBindings;
  if (!strictBindingList(preliminaryBindings)) throw evidenceFailure();
  const declared = validateGitBlobClosure(archive, preliminaryBindings, gitBlobEntries);
  const sequence = validateReceiptSequence(archive, receiptEntries, declared.project, declared.task);
  if (declared.project.schemaVersion !== AUTOPILOT_PROJECT_SCHEMA_V2
    || canonicalSha256(sequence.inputBindings) !== canonicalSha256(preliminaryBindings)
    || archive.acceptanceArtifact !== sequence.terminal.acceptanceArtifact
    || archive.acceptanceArtifactSha256 !== sequence.terminal.acceptanceArtifactSha256
    || archive.reviewSnapshotSha256 !== sequence.terminal.reviewSnapshotSha256
    || canonicalSha256(archive.changes) !== canonicalSha256(sequence.terminal.changes)
    || archive.acceptanceArtifact !== sequence.review.acceptanceArtifact
    || archive.acceptanceArtifactSha256 !== sequence.review.acceptanceArtifactSha256
    || archive.reviewSnapshotSha256 !== sequence.review.reviewSnapshotSha256
    || canonicalSha256(archive.changes) !== canonicalSha256(sequence.review.changes)
    || archive.acceptanceArtifact !== sequence.acceptance.acceptanceArtifact
    || archive.acceptanceArtifactSha256 !== sequence.acceptance.acceptanceArtifactSha256
    || archive.reviewSnapshotSha256 !== sequence.acceptance.reviewSnapshotSha256
    || canonicalSha256(archive.changes) !== canonicalSha256(sequence.acceptance.changes)) {
    throw evidenceFailure();
  }
  validateArtifactClosure(archive, receiptEntries, artifactEntries);
  validateClosedChangeScope(declared.project, declared.task, archive.changes);
  for (const { artifact } of artifactEntries) {
    validateClosedChangeScope(declared.project, declared.task, artifact.changes);
  }
  validateBoundPatchClosure(archive, receiptEntries, artifactEntries, declared.task);
  validateV2ReviewArtifactClosure(
    archive,
    receiptEntries,
    decisionEntries,
    sourceEntries,
    reviewIntentEntries,
    closeIntentEntries,
    declared.project,
  );
  return { archive, receiptEntries, artifactEntries, gitBlobEntries, ...declared };
}

function validateEvidenceBundleObject(bundle) {
  if (bundle?.schemaVersion === AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA) {
    return validateEvidenceBundleV1(bundle);
  }
  if (bundle?.schemaVersion === AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V2) {
    return validateEvidenceBundleV2(bundle);
  }
  throw evidenceFailure();
}

async function readRuntimeEvidenceJson(paths, portablePath, code, maximum) {
  if (!portableRuntimePath(portablePath)) throw new AutopilotError(code, "runtime evidence path is invalid");
  const path = join(paths.root, portablePath);
  let actual;
  try {
    actual = await realpath(path);
  } catch {
    throw new AutopilotError(code, "runtime evidence is missing");
  }
  if (actual !== path || !isInside(paths.runtime, actual)) {
    throw new AutopilotError(code, "runtime evidence path is invalid");
  }
  const source = await readBoundedJson(path, code, maximum);
  if (!source) throw new AutopilotError(code, "runtime evidence is missing");
  return source;
}

async function ordinaryDirectory(path, containingRoot, code) {
  try {
    const details = await lstat(path);
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("not ordinary");
    const actual = await realpath(path);
    if (actual !== path || !isInside(containingRoot, actual)) throw new Error("not contained");
  } catch {
    throw new AutopilotError(code, "evidence directory is missing or invalid");
  }
}

async function locateClosedArchive(paths, taskId, runId) {
  await ordinaryDirectory(paths.archive, paths.runtime, "closed-archive-not-found");
  let entries;
  try {
    entries = await readdir(paths.archive, { withFileTypes: true });
  } catch {
    throw new AutopilotError("closed-archive-not-found", "closed archive could not be listed");
  }
  if (entries.length > MAX_RUNTIME_SNAPSHOT_ENTRIES) {
    throw new AutopilotError("closed-archive-not-found", "closed archive directory exceeds its entry limit");
  }
  const pattern = new RegExp(`^${runId}-g[0-9]{6,}-close\\.json$`, "u");
  const matches = entries
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (matches.length !== 1) {
    throw new AutopilotError("closed-archive-not-found", "exactly one closed archive is required");
  }
  const portablePath = `${RUNTIME_DIRECTORY}/archive/${matches[0]}`;
  const source = await readRuntimeEvidenceJson(
    paths,
    portablePath,
    "runtime-archive-invalid",
    MAX_STATE_BYTES,
  );
  const archive = strictArchive(source.raw);
  if (archive.terminalState !== "CLOSED_SNAPSHOT"
    || archive.taskId !== taskId
    || archive.runId !== runId) {
    throw new AutopilotError("closed-archive-mismatch", "closed archive identity does not match the request");
  }
  return { archive, record: evidenceJsonRecord(portablePath, source.bytes) };
}

async function collectReceiptRecords(paths, archive) {
  const reverseEntries = [];
  const seen = new Set();
  let portablePath = archive.terminalReceipt;
  let expectedSha256 = archive.terminalReceiptSha256;
  while (portablePath !== null) {
    if (reverseEntries.length >= MAX_EVIDENCE_RECEIPTS || seen.has(portablePath)) {
      throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt chain is cyclic or too long");
    }
    seen.add(portablePath);
    const source = await readRuntimeEvidenceJson(
      paths,
      portablePath,
      "corrupt-runtime-receipt",
      MAX_STATE_BYTES,
    );
    const record = evidenceJsonRecord(portablePath, source.bytes);
    if (record.sha256 !== expectedSha256) {
      throw new AutopilotError("corrupt-runtime-receipt", "runtime receipt hash does not match its link");
    }
    const receipt = strictRuntimeReceipt(source.raw);
    reverseEntries.push({ record, receipt });
    portablePath = receipt.previousReceipt;
    expectedSha256 = receipt.previousReceiptSha256;
  }
  const entries = reverseEntries.reverse();
  const recordsByPath = new Map(entries.map(({ record }) => [record.path, record]));
  const acceptance = recordsByPath.get(archive.acceptanceReceipt);
  if (!acceptance || acceptance.sha256 !== archive.acceptanceReceiptSha256) {
    throw new AutopilotError("corrupt-runtime-receipt", "archive acceptance receipt binding is invalid");
  }
  if (archive.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA_V2) {
    const review = recordsByPath.get(archive.reviewReceipt);
    if (!review || review.sha256 !== archive.reviewReceiptSha256) {
      throw new AutopilotError("corrupt-runtime-receipt", "archive review receipt binding is invalid");
    }
  }
  return entries;
}

function referencedArtifacts(archive, receiptEntries) {
  const references = new Map();
  const add = (path, hash) => {
    if (!portableRuntimePath(path) || !/^[0-9a-f]{64}$/u.test(hash)) {
      throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact reference is invalid");
    }
    const existing = references.get(path);
    if (existing !== undefined && existing !== hash) {
      throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact reference conflicts");
    }
    references.set(path, hash);
  };
  add(archive.acceptanceArtifact, archive.acceptanceArtifactSha256);
  for (const { receipt } of receiptEntries) {
    if (receipt.acceptanceArtifact !== null) {
      add(receipt.acceptanceArtifact, receipt.acceptanceArtifactSha256);
    }
  }
  if (references.size > MAX_EVIDENCE_ARTIFACTS) {
    throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact closure is too large");
  }
  return references;
}

async function collectArtifactRecords(paths, archive, receiptEntries) {
  const references = referencedArtifacts(archive, receiptEntries);
  const records = [];
  for (const [portablePath, expectedHash] of [...references.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const source = await readRuntimeEvidenceJson(
      paths,
      portablePath,
      "acceptance-artifact-invalid",
      MAX_ACCEPTANCE_ARTIFACT_BYTES,
    );
    const artifact = strictAcceptanceArtifact(source.raw);
    if (canonicalSha256(artifact) !== expectedHash) {
      throw new AutopilotError("acceptance-artifact-invalid", "acceptance artifact content hash does not match");
    }
    records.push(evidenceJsonRecord(portablePath, source.bytes));
  }
  return records;
}

function referencedV2ReviewArtifacts(archive, receiptEntries) {
  const references = {
    reviewDecisions: new Map(),
    controllerSources: new Map(),
    reviewIntents: new Map(),
    closeIntents: new Map(),
  };
  const add = (map, path, hash) => {
    if (!portableRuntimePath(path) || !/^[0-9a-f]{64}$/u.test(hash)) {
      throw new AutopilotError("review-evidence-invalid", "v2 review artifact reference is invalid");
    }
    if (map.has(path) && map.get(path) !== hash) {
      throw new AutopilotError("review-evidence-invalid", "v2 review artifact reference conflicts");
    }
    map.set(path, hash);
  };
  for (const { receipt } of receiptEntries) {
    if (receipt.operation === "review-record") {
      add(references.reviewDecisions, receipt.reviewDecisionArtifact, receipt.reviewDecisionArtifactSha256);
      add(references.controllerSources, receipt.controllerSourceArtifact, receipt.controllerSourceArtifactSha256);
      add(references.reviewIntents, receipt.reviewIntentArtifact, receipt.reviewIntentArtifactSha256);
    }
    if (receipt.operation === "close") {
      add(references.closeIntents, receipt.closeIntentArtifact, receipt.closeIntentArtifactSha256);
    }
  }
  add(references.reviewDecisions, archive.reviewDecisionArtifact, archive.reviewDecisionArtifactSha256);
  add(references.controllerSources, archive.controllerSourceArtifact, archive.controllerSourceArtifactSha256);
  add(references.reviewIntents, archive.reviewIntentArtifact, archive.reviewIntentArtifactSha256);
  add(references.closeIntents, archive.closeIntentArtifact, archive.closeIntentArtifactSha256);
  return references;
}

async function collectContentArtifactRecords(paths, references, validator, code, maximum) {
  const records = [];
  for (const [portablePath, expectedHash] of [...references.entries()].sort(([left], [right]) => (
    left.localeCompare(right)
  ))) {
    const source = await readRuntimeEvidenceJson(paths, portablePath, code, maximum);
    let artifact;
    try {
      artifact = validator(source.raw);
    } catch {
      throw new AutopilotError(code, "v2 review artifact failed strict validation");
    }
    if (canonicalSha256(artifact) !== expectedHash) {
      throw new AutopilotError(code, "v2 review artifact content hash does not match");
    }
    records.push(evidenceJsonRecord(portablePath, source.bytes));
  }
  return records;
}

async function collectV2ReviewArtifactRecords(paths, archive, receiptEntries) {
  const references = referencedV2ReviewArtifacts(archive, receiptEntries);
  return {
    reviewDecisions: await collectContentArtifactRecords(
      paths,
      references.reviewDecisions,
      strictReviewDecisionArtifact,
      "review-decision-invalid",
      MAX_STATE_BYTES,
    ),
    controllerSources: await collectContentArtifactRecords(
      paths,
      references.controllerSources,
      strictControllerSourceArtifact,
      "controller-source-invalid",
      MAX_CONTROLLER_SOURCE_ARTIFACT_BYTES,
    ),
    reviewIntents: await collectContentArtifactRecords(
      paths,
      references.reviewIntents,
      strictReviewIntentArtifact,
      "review-intent-invalid",
      MAX_STATE_BYTES,
    ),
    closeIntents: await collectContentArtifactRecords(
      paths,
      references.closeIntents,
      strictCloseIntentArtifact,
      "close-intent-invalid",
      MAX_STATE_BYTES,
    ),
  };
}

async function readCommittedGitBlob(root, commit, role, binding, canonicalHash) {
  const tree = runGit(
    root,
    ["--literal-pathspecs", "ls-tree", "-z", commit, "--", binding.path],
    { bytes: true, maxBuffer: MAX_STATE_BYTES + 1 },
  );
  if (tree.status !== 0 || !Buffer.isBuffer(tree.stdout) || tree.error) {
    throw new AutopilotError("head-binding-invalid", "committed JSON blob binding could not be inspected");
  }
  let decoded;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(tree.stdout);
  } catch {
    throw new AutopilotError("head-binding-invalid", "committed JSON blob binding is invalid");
  }
  const match = /^(100644|100755) blob ((?:[0-9a-f]{40}|[0-9a-f]{64}))\t([^\0]+)\0$/iu.exec(decoded);
  if (!match || match[2] !== binding.gitBlobOid || match[3] !== binding.path) {
    throw new AutopilotError("head-binding-invalid", "committed JSON blob binding does not match");
  }
  const blob = runGit(
    root,
    ["cat-file", "blob", binding.gitBlobOid],
    { bytes: true, maxBuffer: MAX_STATE_BYTES + 1 },
  );
  if (blob.status !== 0
    || !Buffer.isBuffer(blob.stdout)
    || blob.error
    || blob.stdout.length > MAX_STATE_BYTES
    || sha256(blob.stdout) !== binding.fileSha256
    || gitBlobOid(blob.stdout, binding.gitBlobOid) !== binding.gitBlobOid) {
    throw new AutopilotError("head-binding-invalid", "committed JSON blob bytes do not match");
  }
  return {
    record: {
      commit,
      path: binding.path,
      role,
      bytes: blob.stdout.length,
      fileSha256: binding.fileSha256,
      gitBlobOid: binding.gitBlobOid,
      canonicalSha256: canonicalHash,
      base64: blob.stdout.toString("base64"),
    },
    raw: parseStrictJsonBytes(blob.stdout),
  };
}

async function collectGitBlobRecords(root, archive, inputBindings) {
  if (!strictBindingList(inputBindings)
    || inputBindings[0].path !== "autopilot/project.json"
    || inputBindings[1].path !== `autopilot/tasks/${archive.taskId}.json`) {
    throw new AutopilotError("head-binding-invalid", "closed input bindings are invalid");
  }
  const projectEntry = await readCommittedGitBlob(
    root,
    archive.claimedHead,
    "project",
    inputBindings[0],
    archive.projectHash,
  );
  const project = validatedProject(projectEntry.raw, archive.projectHash);
  const taskEntry = await readCommittedGitBlob(
    root,
    archive.claimedHead,
    "task",
    inputBindings[1],
    archive.taskHash,
  );
  const task = validatedTask(taskEntry.raw, project, archive.taskId, archive.taskHash);
  const entries = [projectEntry, taskEntry];
  if (task.execution.kind === PREPARED_BOUND_PATCH_KIND) {
    const preparation = task.execution.preparation;
    entries.push(await readCommittedGitBlob(
      root,
      preparation.sourceHead,
      "project",
      preparation.project,
      preparation.project.canonicalSha256,
    ));
    entries.push(await readCommittedGitBlob(
      root,
      preparation.sourceHead,
      "task",
      preparation.task,
      preparation.task.canonicalSha256,
    ));
  }
  return entries.map(({ record }) => record).sort((left, right) => (
    evidenceRecordKey(left).localeCompare(evidenceRecordKey(right))
  ));
}

async function snapshotRuntimeTree(runtime) {
  const rows = [];
  let entryCount = 0;
  let totalBytes = 0;
  async function walk(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      throw new AutopilotError("target-state-changed", "runtime evidence tree could not be listed");
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      entryCount += 1;
      if (entryCount > MAX_RUNTIME_SNAPSHOT_ENTRIES) {
        throw new AutopilotError("target-state-changed", "runtime evidence tree exceeds its entry limit");
      }
      const path = join(directory, entry.name);
      const portablePath = relative(runtime, path).split(sep).join("/");
      let details;
      try {
        details = await lstat(path);
      } catch {
        throw new AutopilotError("target-state-changed", "runtime evidence tree changed while inspected");
      }
      if (details.isSymbolicLink()) {
        throw new AutopilotError("target-state-changed", "runtime evidence tree contains a symbolic link");
      }
      if (details.isDirectory()) {
        if (await realpath(path) !== path || !isInside(runtime, path)) {
          throw new AutopilotError("target-state-changed", "runtime evidence directory is invalid");
        }
        rows.push({ path: portablePath, kind: "directory", mode: details.mode & 0o777 });
        await walk(path);
        continue;
      }
      if (!details.isFile()) {
        throw new AutopilotError("target-state-changed", "runtime evidence tree contains a special file");
      }
      const remaining = MAX_RUNTIME_SNAPSHOT_BYTES - totalBytes;
      if (remaining <= 0) {
        throw new AutopilotError("target-state-changed", "runtime evidence tree exceeds its byte limit");
      }
      const bytes = await readStableBytes(
        path,
        Math.min(MAX_ACCEPTANCE_ARTIFACT_BYTES, remaining),
        "target-state-changed",
      );
      totalBytes += bytes.length;
      rows.push({
        path: portablePath,
        kind: "file",
        mode: details.mode & 0o777,
        bytes: bytes.length,
        sha256: sha256(bytes),
      });
    }
  }
  await walk(runtime);
  return rows;
}

async function targetEvidenceSnapshot(root) {
  const head = currentHead(root);
  const status = runGit(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ], { bytes: true, maxBuffer: MAX_EVIDENCE_BUNDLE_BYTES });
  if (status.status !== 0 || !Buffer.isBuffer(status.stdout) || status.error) {
    throw new AutopilotError("target-state-changed", "target Git status could not be captured");
  }
  const runtime = await ensureRuntimeRoot(root, false);
  if (!runtime.exists) throw new AutopilotError("closed-archive-not-found", "runtime evidence root is missing");
  return canonicalSha256({
    head,
    statusSha256: sha256(status.stdout),
    runtime: await snapshotRuntimeTree(runtime.paths.runtime),
  });
}

async function resolveEvidenceOutput(root, outputOption) {
  if (typeof outputOption !== "string" || outputOption === "") {
    throw new AutopilotError("missing-output", "export-closed requires --output", { usage: true });
  }
  const requested = resolve(outputOption);
  const name = basename(requested);
  const parent = dirname(requested);
  let realParent;
  try {
    const details = await lstat(parent);
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("invalid parent");
    realParent = await realpath(parent);
    const realDetails = await lstat(realParent);
    if (realParent !== parent || !realDetails.isDirectory() || realDetails.isSymbolicLink()) {
      throw new Error("invalid parent");
    }
  } catch {
    throw new AutopilotError("unsafe-export-output", "evidence output parent must be an existing ordinary directory");
  }
  const output = join(realParent, name);
  if (name === "" || isInside(root, output)) {
    throw new AutopilotError("unsafe-export-output", "evidence output must be a file outside the target repository");
  }
  try {
    await lstat(output);
    throw new AutopilotError("evidence-output-exists", "evidence output already exists");
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    if (error.code !== "ENOENT") {
      throw new AutopilotError("unsafe-export-output", "evidence output could not be inspected safely");
    }
  }
  return output;
}

async function writeEvidenceNoClobber(output, bytes) {
  const temporary = `${output}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    try {
      await link(temporary, output);
    } catch (error) {
      if (error.code === "EEXIST") {
        throw new AutopilotError("evidence-output-exists", "evidence output already exists");
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("evidence-output-write-failed", "evidence output could not be installed atomically");
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function exportClosedEvidence(rootOption, taskId, runId, outputOption) {
  if (!/^SDW-AUTO-[0-9]{3,}$/u.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(runId ?? "")) {
    throw new AutopilotError("invalid-run-id", "run id must be a UUID", { usage: true });
  }
  const root = await resolveRepositoryRoot(rootOption);
  const output = await resolveEvidenceOutput(root, outputOption);
  const before = await targetEvidenceSnapshot(root);
  const runtime = await ensureRuntimeRoot(root, false);
  const archiveEntry = await locateClosedArchive(runtime.paths, taskId, runId);
  const receiptEntries = await collectReceiptRecords(runtime.paths, archiveEntry.archive);
  const artifactRecords = await collectArtifactRecords(runtime.paths, archiveEntry.archive, receiptEntries);
  const v2 = archiveEntry.archive.schemaVersion === AUTOPILOT_ARCHIVE_SCHEMA_V2;
  const reviewRecords = v2
    ? await collectV2ReviewArtifactRecords(runtime.paths, archiveEntry.archive, receiptEntries)
    : null;
  const inputBindings = receiptEntries[0]?.receipt.inputBindings;
  const gitBlobs = await collectGitBlobRecords(root, archiveEntry.archive, inputBindings);
  const bundle = v2
    ? {
        schemaVersion: AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V2,
        toolVersion: VERSION,
        runId: archiveEntry.archive.runId,
        taskId: archiveEntry.archive.taskId,
        terminalState: archiveEntry.archive.terminalState,
        claimedHead: archiveEntry.archive.claimedHead,
        projectHash: archiveEntry.archive.projectHash,
        taskHash: archiveEntry.archive.taskHash,
        archive: archiveEntry.record,
        receipts: receiptEntries.map(({ record }) => record),
        acceptanceArtifacts: artifactRecords,
        gitBlobs,
        boundaries: evidenceV2Boundaries(),
        ...reviewRecords,
      }
    : {
        schemaVersion: AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA,
        toolVersion: VERSION,
        runId: archiveEntry.archive.runId,
        taskId: archiveEntry.archive.taskId,
        terminalState: archiveEntry.archive.terminalState,
        claimedHead: archiveEntry.archive.claimedHead,
        projectHash: archiveEntry.archive.projectHash,
        taskHash: archiveEntry.archive.taskHash,
        archive: archiveEntry.record,
        receipts: receiptEntries.map(({ record }) => record),
        acceptanceArtifacts: artifactRecords,
        gitBlobs,
        boundaries: evidenceBoundaries(),
      };
  validateEvidenceBundleObject(bundle);
  const bytes = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`);
  if (bytes.length > MAX_EVIDENCE_BUNDLE_BYTES) {
    throw new AutopilotError("evidence-bundle-too-large", "evidence bundle exceeds the 8 MiB limit");
  }
  if (await targetEvidenceSnapshot(root) !== before) {
    throw new AutopilotError("target-state-changed", "target HEAD, status, or runtime evidence changed during export");
  }
  await resolveEvidenceOutput(root, output);
  let installed = false;
  try {
    await writeEvidenceNoClobber(output, bytes);
    installed = true;
    if (await targetEvidenceSnapshot(root) !== before) {
      throw new AutopilotError("target-state-changed", "target HEAD, status, or runtime evidence changed during export");
    }
  } catch (error) {
    if (installed) await rm(output, { force: true });
    throw error;
  }
  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "export-closed",
    state: "CLOSED_SNAPSHOT_EXPORTED",
    runId,
    taskId,
    bundleBytes: bytes.length,
    bundleSha256: sha256(bytes),
    boundaries: v2 ? evidenceV2Boundaries() : evidenceBoundaries(),
  };
}

export function verifyExportedEvidenceBytes(taskId, bytes) {
  if (!/^SDW-AUTO-[0-9]{3,}$/u.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_EVIDENCE_BUNDLE_BYTES) throw evidenceFailure();
  let bundle;
  try {
    bundle = parseStrictJsonBytes(bytes);
    const canonicalBytes = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`);
    if (!bytes.equals(canonicalBytes) || bundle.taskId !== taskId) throw evidenceFailure();
    validateEvidenceBundleObject(bundle);
  } catch {
    throw evidenceFailure();
  }
  return {
    schemaVersion: AUTOPILOT_RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "verify-export",
    state: "CLOSED_SNAPSHOT_EVIDENCE_VERIFIED",
    runId: bundle.runId,
    taskId: bundle.taskId,
    bundleBytes: bytes.length,
    bundleSha256: sha256(bytes),
    boundaries: bundle.schemaVersion === AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V2
      ? evidenceV2Boundaries()
      : evidenceBoundaries(),
  };
}

export async function verifyExportedEvidence(taskId, inputOption) {
  if (typeof inputOption !== "string" || inputOption === "") {
    throw new AutopilotError("missing-input", "verify-export requires --input", { usage: true });
  }
  const bytes = await readStableBytes(
    resolve(inputOption),
    MAX_EVIDENCE_BUNDLE_BYTES,
    "evidence-bundle-invalid",
  );
  return verifyExportedEvidenceBytes(taskId, bytes);
}
