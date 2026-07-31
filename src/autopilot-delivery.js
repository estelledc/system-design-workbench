import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  open,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import {
  assertCleanGitRepository,
  AutopilotError,
  safeGitEnvironment,
  sha256,
} from "./autopilot.js";
import { parseJsonWithUniqueKeys } from "./autopilot-spec.js";
import { verifyExportedEvidenceBytes } from "./autopilot-runtime.js";
import {
  AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3,
  verifyAutopilotTransactionEvidenceBytes,
} from "./autopilot-transaction.js";
import { VERSION } from "./version.js";

export const AUTOPILOT_DELIVERY_SCHEMA = "system-design-workbench.autopilot-delivery.v1";

const RESULT_SCHEMA = "system-design-workbench.autopilot-result.v1";
const CLOSED_V2_SCHEMA = "system-design-workbench.autopilot-evidence-bundle.v2";
const CLOSED_V1_SCHEMA = "system-design-workbench.autopilot-evidence-bundle.v1";
const ACCEPTANCE_SCHEMA = "system-design-workbench.autopilot-acceptance-artifact.v1";
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_DELIVERY_BYTES = 24 * 1024 * 1024;
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_COMMIT_BYTES = 1024 * 1024;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
const LS_REMOTE_TIMEOUT_MS = 5_000;
const HASH = /^[0-9a-f]{64}$/u;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const TASK_ID = /^SDW-AUTO-[0-9]{3,}$/u;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const OBSERVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const DELIVERY_FIELDS = [
  "schemaVersion",
  "toolVersion",
  "taskId",
  "sourceEvidence",
  "productCommit",
  "diffObservation",
  "remoteRefObservation",
  "observedAt",
  "boundaries",
];
const SOURCE_FIELDS = ["schemaVersion", "bytes", "sha256", "base64"];
const COMMIT_FIELDS = ["oid", "parentOid", "objectFormat", "rawCommit"];
const RECORD_FIELDS = ["bytes", "sha256", "base64"];
const DIFF_FIELDS = ["argvLabel", "parentOid", "headOid", "trackedPatch"];
const REMOTE_FIELDS = [
  "remoteName",
  "remoteConfigSha256",
  "fetchPushUrlSha256",
  "exactRef",
  "headOid",
  "argvLabel",
  "stdout",
];
const BOUNDARY_FIELDS = [
  "sourceEvidenceVerified",
  "productCommitObjectBound",
  "productCommitDirectSuccessorBound",
  "productDiffMatchObservationRecorded",
  "remoteRefMatchObservationRecorded",
  "productCommitTreeMembershipProven",
  "deliveryObserverExecutionProven",
  "remoteServiceIdentityAttested",
  "trustedObservationTimeProven",
  "pushCommandExecutedProven",
  "pushActorIdentityProven",
  "remoteRefStillCurrentProven",
  "pushed",
  "prCreated",
  "merged",
  "released",
  "externalOutcomeAchieved",
  "signed",
  "attested",
];

function exactObject(value, fields) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function canonicalBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function parseCanonicalJson(bytes, code = "delivery-evidence-invalid") {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = parseJsonWithUniqueKeys(text);
    if (!bytes.equals(canonicalBytes(value))) throw new Error("not canonical");
    return value;
  } catch {
    throw new AutopilotError(code, "delivery evidence must be unique-key canonical JSON");
  }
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

async function readStable(path, maximum, code, requiredMode = null) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)
      || (requiredMode !== null && Number(before.mode & 0o777n) !== requiredMode)) {
      throw new Error("unsafe file");
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("short read");
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!sameFileIdentity(before, after)) throw new Error("changed file");
    return bytes;
  } catch {
    throw new AutopilotError(code, "delivery artifact failed bounded stable-file validation");
  } finally {
    await handle?.close();
  }
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`));
}

async function canonicalRoot(rootOption) {
  try {
    const root = resolve(rootOption ?? "");
    const details = await lstat(root);
    if (!details.isDirectory() || details.isSymbolicLink() || await realpath(root) !== root) {
      throw new Error("unsafe root");
    }
    return root;
  } catch {
    throw new AutopilotError("root-not-readable", "delivery target root must be a canonical ordinary directory");
  }
}

async function outsideInput(root, inputOption, maximum, code) {
  const input = resolve(inputOption ?? "");
  const parent = dirname(input);
  try {
    const parentDetails = await lstat(parent);
    const details = await lstat(input);
    if (!parentDetails.isDirectory() || parentDetails.isSymbolicLink()
      || await realpath(parent) !== parent
      || !details.isFile() || details.isSymbolicLink()
      || await realpath(input) !== input || isInside(root, input)) {
      throw new Error("unsafe input");
    }
  } catch {
    throw new AutopilotError(code, "delivery input must be an outside-target canonical ordinary file");
  }
  return { path: input, bytes: await readStable(input, maximum, code) };
}

async function newOutsideOutput(root, outputOption) {
  if (typeof outputOption !== "string" || outputOption === "") {
    throw new AutopilotError("missing-output", "record-delivery requires --output", { usage: true });
  }
  const output = resolve(outputOption);
  const parent = dirname(output);
  try {
    const parentDetails = await lstat(parent, { bigint: true });
    if (!parentDetails.isDirectory() || parentDetails.isSymbolicLink()
      || await realpath(parent) !== parent || isInside(root, output)) {
      throw new Error("unsafe output");
    }
    try {
      await lstat(output);
      throw new AutopilotError("delivery-output-exists", "delivery evidence output already exists");
    } catch (error) {
      if (error instanceof AutopilotError) throw error;
      if (error.code !== "ENOENT") throw error;
    }
    return { path: output, parent, parentDetails };
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    throw new AutopilotError("unsafe-delivery-output", "delivery output must be a new outside-target canonical file");
  }
}

async function installNoClobber(output, bytes) {
  const refreshed = await newOutsideOutput(output.root, output.path);
  if (!sameDirectoryIdentity(output.parentDetails, refreshed.parentDetails)) {
    throw new AutopilotError("unsafe-delivery-output", "delivery output parent changed before installation");
  }
  const temporary = `${output.path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await chmod(temporary, 0o600);
    const beforeLink = await lstat(output.parent, { bigint: true });
    if (!sameDirectoryIdentity(output.parentDetails, beforeLink) || await realpath(output.parent) !== output.parent) {
      throw new AutopilotError("unsafe-delivery-output", "delivery output parent changed before installation");
    }
    await link(temporary, output.path);
    const afterLink = await lstat(output.parent, { bigint: true });
    if (!sameDirectoryIdentity(output.parentDetails, afterLink) || await realpath(output.parent) !== output.parent) {
      throw new AutopilotError("unsafe-delivery-output", "delivery output parent changed during installation");
    }
    const installed = await readStable(output.path, Math.max(bytes.length, 1), "delivery-output-invalid", 0o600);
    if (!installed.equals(bytes)) {
      throw new AutopilotError("delivery-output-invalid", "installed delivery evidence bytes differ");
    }
  } catch (error) {
    if (error instanceof AutopilotError) throw error;
    if (error.code === "EEXIST") {
      throw new AutopilotError("delivery-output-exists", "delivery evidence output already exists");
    }
    throw new AutopilotError("delivery-output-write-failed", "delivery evidence could not be installed");
  } finally {
    await rm(temporary, { force: true });
  }
}

function record(bytes) {
  return { bytes: bytes.length, sha256: sha256(bytes), base64: bytes.toString("base64") };
}

function decodeRecord(value, maximum = MAX_SOURCE_BYTES) {
  if (!exactObject(value, RECORD_FIELDS) || !Number.isInteger(value.bytes)
    || value.bytes < 0 || value.bytes > maximum || !HASH.test(value.sha256)
    || typeof value.base64 !== "string") {
    throw new AutopilotError("delivery-evidence-invalid", "delivery embedded byte record is invalid");
  }
  const bytes = Buffer.from(value.base64, "base64");
  if (bytes.length !== value.bytes || bytes.toString("base64") !== value.base64
    || sha256(bytes) !== value.sha256) {
    throw new AutopilotError("delivery-evidence-invalid", "delivery embedded byte record binding is invalid");
  }
  return bytes;
}

function deliveryBoundaries() {
  return {
    sourceEvidenceVerified: true,
    productCommitObjectBound: true,
    productCommitDirectSuccessorBound: true,
    productDiffMatchObservationRecorded: true,
    remoteRefMatchObservationRecorded: true,
    productCommitTreeMembershipProven: false,
    deliveryObserverExecutionProven: false,
    remoteServiceIdentityAttested: false,
    trustedObservationTimeProven: false,
    pushCommandExecutedProven: false,
    pushActorIdentityProven: false,
    remoteRefStillCurrentProven: false,
    pushed: false,
    prCreated: false,
    merged: false,
    released: false,
    externalOutcomeAchieved: false,
    signed: false,
    attested: false,
  };
}

function decodeEvidenceJsonRecord(value) {
  if (!exactObject(value, ["path", "bytes", "sha256", "base64"])) {
    throw new AutopilotError("delivery-source-invalid", "source evidence record is invalid");
  }
  const bytes = decodeRecord({ bytes: value.bytes, sha256: value.sha256, base64: value.base64 });
  return { bytes, value: parseCanonicalJson(bytes, "delivery-source-invalid") };
}

function sourceAcceptance(taskId, bytes) {
  const source = parseCanonicalJson(bytes, "delivery-source-invalid");
  let closed;
  if (source.schemaVersion === CLOSED_V2_SCHEMA) {
    verifyExportedEvidenceBytes(taskId, bytes);
    closed = source;
  } else if (source.schemaVersion === AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3) {
    verifyAutopilotTransactionEvidenceBytes(bytes, taskId);
    closed = source.closedEvidence;
  } else if (source.schemaVersion === CLOSED_V1_SCHEMA) {
    throw new AutopilotError("delivery-source-v1-rejected", "delivery observation requires v2 or v3 source evidence");
  } else {
    throw new AutopilotError("delivery-source-invalid", "delivery source evidence schema is not supported");
  }
  if (closed.schemaVersion !== CLOSED_V2_SCHEMA || closed.taskId !== taskId) {
    throw new AutopilotError("delivery-source-invalid", "nested closed evidence identity is invalid");
  }
  const archive = decodeEvidenceJsonRecord(closed.archive).value;
  const artifactRecord = closed.acceptanceArtifacts.find((candidate) => candidate.path === archive.acceptanceArtifact);
  if (!artifactRecord) {
    throw new AutopilotError("delivery-source-invalid", "final acceptance artifact is missing");
  }
  const artifact = decodeEvidenceJsonRecord(artifactRecord).value;
  if (artifact.schemaVersion !== ACCEPTANCE_SCHEMA || artifact.taskId !== taskId
    || artifact.claimedHead !== closed.claimedHead || artifact.untrackedFiles.length !== 0) {
    if (Array.isArray(artifact.untrackedFiles) && artifact.untrackedFiles.length !== 0) {
      throw new AutopilotError("delivery-untracked-files-rejected", "delivery v1 cannot bind acceptance with untracked files");
    }
    throw new AutopilotError("delivery-source-invalid", "final acceptance artifact identity is invalid");
  }
  const trackedPatch = decodeRecord(artifact.trackedPatch, MAX_PATCH_BYTES);
  return { source, closed, trackedPatch };
}

function validateRemoteName(remote) {
  if (!REMOTE.test(remote ?? "") || remote === "." || remote === ".." || remote.includes("..")) {
    throw new AutopilotError("invalid-delivery-remote", "remote must be a safe existing remote name", { usage: true });
  }
}

function validateBranchSyntax(branch) {
  const invalid = !BRANCH.test(branch ?? "")
    || branch.startsWith("-") || branch.startsWith("refs/")
    || branch.includes("..") || branch.includes("//") || branch.includes("@{")
    || branch.endsWith("/") || branch.endsWith(".")
    || branch.split("/").some((part) => part === "" || part === "." || part === ".." || part.endsWith(".lock"));
  if (invalid) {
    throw new AutopilotError("invalid-delivery-branch", "branch must be a safe short branch name", { usage: true });
  }
  return `refs/heads/${branch}`;
}

function git(root, args, options = {}) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: options.bytes ? null : "utf8",
    env: options.network
      ? { ...safeGitEnvironment(), GIT_ALLOW_PROTOCOL: "file:https:ssh", GIT_PROTOCOL_FROM_USER: "0" }
      : safeGitEnvironment(),
    timeout: options.timeout,
    maxBuffer: options.maxBuffer ?? MAX_GIT_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function successfulGit(result, code, message) {
  if (result.status !== 0 || result.error || result.signal !== null) {
    throw new AutopilotError(code, message);
  }
  return result;
}

function lineValue(result, code, message) {
  successfulGit(result, code, message);
  if (typeof result.stdout !== "string" || !/^[^\0\r\n]+\n$/u.test(result.stdout)) {
    throw new AutopilotError(code, message);
  }
  return result.stdout.slice(0, -1);
}

function safeTransportUrl(url) {
  if (typeof url !== "string" || url === "" || /[\0-\x20\x7f]/u.test(url)
    || url.startsWith("-") || /^ext::/iu.test(url) || url.includes("::")) return false;
  return url.startsWith("/")
    || /^file:\/\/\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/u.test(url)
    || /^https:\/\/[A-Za-z0-9._~!$&'()*+,;=:@%/?#=-]+$/u.test(url)
    || /^ssh:\/\/[A-Za-z0-9._~!$&'()*+,;=:@%/?#=-]+$/u.test(url)
    || /^(?:[A-Za-z0-9._~-]+@)?[A-Za-z0-9.-]+:[A-Za-z0-9._~/-]+$/u.test(url);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function parseRemoteConfig(bytes, remote) {
  const entries = bytes.length === 0 ? [] : bytes.toString("utf8").split("\0").slice(0, -1);
  const prefix = `remote.${remote}.`;
  const counts = { url: 0, pushurl: 0, fetch: 0 };
  for (const entry of entries) {
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? "" : entry.slice(0, newline);
    if (!key.startsWith(prefix)) {
      throw new AutopilotError("delivery-remote-config-invalid", "remote configuration snapshot is invalid");
    }
    const suffix = key.slice(prefix.length).toLowerCase();
    if (!Object.hasOwn(counts, suffix)) {
      throw new AutopilotError("delivery-remote-config-unsafe", "remote contains unsupported delivery-affecting configuration");
    }
    counts[suffix] += 1;
  }
  if (counts.url !== 1 || counts.pushurl > 1 || counts.fetch !== 1) {
    throw new AutopilotError("delivery-remote-config-invalid", "remote configuration must contain one URL and one fetch mapping");
  }
}

function remoteSnapshot(root, remote) {
  const remotes = successfulGit(
    git(root, ["remote"]),
    "delivery-remote-invalid",
    "Git remotes could not be inspected",
  ).stdout.split("\n").filter(Boolean);
  if (remotes.filter((name) => name === remote).length !== 1) {
    throw new AutopilotError("delivery-remote-missing", "named delivery remote does not exist exactly once");
  }
  const fetchUrl = lineValue(
    git(root, ["remote", "get-url", "--all", remote]),
    "delivery-remote-url-invalid",
    "remote fetch URL must resolve to exactly one value",
  );
  const pushUrl = lineValue(
    git(root, ["remote", "get-url", "--push", "--all", remote]),
    "delivery-remote-url-invalid",
    "remote push URL must resolve to exactly one value",
  );
  if (fetchUrl !== pushUrl || !safeTransportUrl(fetchUrl)) {
    throw new AutopilotError("delivery-remote-url-unsafe", "remote fetch and push URLs must be identical safe transports");
  }
  const config = successfulGit(
    git(root, ["config", "--local", "--null", "--get-regexp", `^remote\\.${escapeRegex(remote)}\\..*$`], { bytes: true }),
    "delivery-remote-config-invalid",
    "remote configuration could not be captured",
  ).stdout;
  parseRemoteConfig(config, remote);
  return {
    config,
    configSha256: sha256(config),
    urlSha256: sha256(Buffer.from(fetchUrl)),
  };
}

function statusBytes(root) {
  const result = successfulGit(
    git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], { bytes: true }),
    "git-status-failed",
    "complete Git status could not be captured",
  );
  if (result.stdout.length !== 0) {
    throw new AutopilotError("dirty-working-tree", "Git working tree must be completely clean");
  }
  return result.stdout;
}

function commitOid(rawCommit, objectFormat) {
  const header = Buffer.from(`commit ${rawCommit.length}\0`);
  return createHash(objectFormat).update(header).update(rawCommit).digest("hex");
}

function commitHeaders(rawCommit, oidLength) {
  const split = rawCommit.indexOf(Buffer.from("\n\n"));
  if (split <= 0) throw new AutopilotError("delivery-commit-invalid", "raw commit object headers are invalid");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawCommit.subarray(0, split));
  } catch {
    throw new AutopilotError("delivery-commit-invalid", "raw commit object headers are not UTF-8");
  }
  const lines = text.split("\n");
  const tree = /^tree ([0-9a-f]+)$/u.exec(lines[0] ?? "");
  const parents = lines.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
  if (!tree || tree[1].length !== oidLength || !OID.test(tree[1])
    || parents.length !== 1 || parents[0].length !== oidLength || !OID.test(parents[0])) {
    throw new AutopilotError("delivery-commit-invalid", "product commit must be a single-parent commit object");
  }
  return { parentOid: parents[0] };
}

function validateDeliveryObject(bundle, taskId) {
  if (!exactObject(bundle, DELIVERY_FIELDS)
    || bundle.schemaVersion !== AUTOPILOT_DELIVERY_SCHEMA
    || bundle.toolVersion !== VERSION
    || bundle.taskId !== taskId || !TASK_ID.test(bundle.taskId)
    || !exactObject(bundle.sourceEvidence, SOURCE_FIELDS)
    || !new Set([CLOSED_V2_SCHEMA, AUTOPILOT_EVIDENCE_BUNDLE_SCHEMA_V3]).has(bundle.sourceEvidence.schemaVersion)
    || !exactObject(bundle.productCommit, COMMIT_FIELDS)
    || !exactObject(bundle.diffObservation, DIFF_FIELDS)
    || !exactObject(bundle.remoteRefObservation, REMOTE_FIELDS)
    || !exactObject(bundle.boundaries, BOUNDARY_FIELDS)
    || canonicalBytes(bundle.boundaries).toString() !== canonicalBytes(deliveryBoundaries()).toString()
    || !OBSERVED_AT.test(bundle.observedAt) || Number.isNaN(Date.parse(bundle.observedAt))) {
    throw new AutopilotError("delivery-evidence-invalid", "delivery evidence envelope failed strict validation");
  }

  const sourceBytes = decodeRecord({
    bytes: bundle.sourceEvidence.bytes,
    sha256: bundle.sourceEvidence.sha256,
    base64: bundle.sourceEvidence.base64,
  }, MAX_SOURCE_BYTES);
  const source = sourceAcceptance(taskId, sourceBytes);
  if (source.source.schemaVersion !== bundle.sourceEvidence.schemaVersion) {
    throw new AutopilotError("delivery-evidence-invalid", "delivery source schema binding differs");
  }

  const commit = bundle.productCommit;
  const rawCommit = decodeRecord(commit.rawCommit, MAX_COMMIT_BYTES);
  const expectedFormat = commit.oid.length === 40 ? "sha1" : commit.oid.length === 64 ? "sha256" : null;
  if (!OID.test(commit.oid) || !OID.test(commit.parentOid) || commit.objectFormat !== expectedFormat
    || commitOid(rawCommit, expectedFormat) !== commit.oid) {
    throw new AutopilotError("delivery-evidence-invalid", "product commit object binding is invalid");
  }
  const headers = commitHeaders(rawCommit, commit.oid.length);
  if (headers.parentOid !== commit.parentOid || commit.parentOid !== source.closed.claimedHead) {
    throw new AutopilotError("delivery-evidence-invalid", "product commit direct-successor binding is invalid");
  }

  const diff = bundle.diffObservation;
  const patch = decodeRecord(diff.trackedPatch, MAX_PATCH_BYTES);
  if (diff.argvLabel !== "git diff --binary --full-index --no-ext-diff --no-textconv --no-renames <parent> <HEAD> --"
    || diff.parentOid !== commit.parentOid || diff.headOid !== commit.oid
    || !patch.equals(source.trackedPatch)) {
    throw new AutopilotError("delivery-evidence-invalid", "product diff observation binding is invalid");
  }

  const remote = bundle.remoteRefObservation;
  const stdout = decodeRecord(remote.stdout, MAX_GIT_OUTPUT_BYTES);
  const exactRef = validateBranchSyntax(remote.exactRef.startsWith("refs/heads/")
    ? remote.exactRef.slice("refs/heads/".length)
    : "");
  if (!REMOTE.test(remote.remoteName) || remote.remoteName.includes("..")
    || !HASH.test(remote.remoteConfigSha256) || !HASH.test(remote.fetchPushUrlSha256)
    || remote.exactRef !== exactRef || remote.headOid !== commit.oid
    || remote.argvLabel !== "git ls-remote --refs --exit-code <remote> <exact-ref>"
    || !stdout.equals(Buffer.from(`${commit.oid}\t${exactRef}\n`))) {
    throw new AutopilotError("delivery-evidence-invalid", "remote ref observation binding is invalid");
  }
  return bundle;
}

export function verifyAutopilotDeliveryEvidenceBytes(bytes, taskId) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_DELIVERY_BYTES) throw new Error("invalid bytes");
    const bundle = parseCanonicalJson(bytes);
    validateDeliveryObject(bundle, taskId);
    return {
      schemaVersion: RESULT_SCHEMA,
      toolVersion: VERSION,
      ok: true,
      operation: "verify-delivery",
      state: "DELIVERY_OBSERVATION_EVIDENCE_VERIFIED",
      taskId,
      evidenceBytes: bytes.length,
      evidenceSha256: sha256(bytes),
      boundaries: deliveryBoundaries(),
    };
  } catch (error) {
    if (error instanceof AutopilotError && error.usage) throw error;
    throw new AutopilotError("delivery-evidence-invalid", "delivery evidence failed strict offline validation");
  }
}

export async function verifyAutopilotDeliveryEvidence(inputOption, taskId) {
  if (!TASK_ID.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  const input = resolve(inputOption ?? "");
  const parent = dirname(input);
  try {
    const parentDetails = await lstat(parent);
    const details = await lstat(input);
    if (!parentDetails.isDirectory() || parentDetails.isSymbolicLink() || await realpath(parent) !== parent
      || !details.isFile() || details.isSymbolicLink() || await realpath(input) !== input) throw new Error("unsafe");
  } catch {
    throw new AutopilotError("delivery-evidence-invalid", "delivery evidence input must be a canonical ordinary file");
  }
  return verifyAutopilotDeliveryEvidenceBytes(
    await readStable(input, MAX_DELIVERY_BYTES, "delivery-evidence-invalid", 0o600),
    taskId,
  );
}

export async function recordAutopilotDelivery(
  rootOption,
  taskId,
  inputOption,
  remote,
  branch,
  outputOption,
) {
  if (!TASK_ID.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  validateRemoteName(remote);
  const exactRef = validateBranchSyntax(branch);
  const root = await canonicalRoot(rootOption);
  const sourceInput = await outsideInput(root, inputOption, MAX_SOURCE_BYTES, "delivery-source-invalid");
  const output = { ...await newOutsideOutput(root, outputOption), root };
  const source = sourceAcceptance(taskId, sourceInput.bytes);

  const head = await assertCleanGitRepository(root);
  const initialStatus = statusBytes(root);
  const checkedRef = successfulGit(
    git(root, ["check-ref-format", exactRef]),
    "invalid-delivery-branch",
    "branch failed git check-ref-format validation",
  );
  if (checkedRef.stdout !== "" || checkedRef.stderr !== "") {
    throw new AutopilotError("invalid-delivery-branch", "branch failed git check-ref-format validation", { usage: true });
  }
  const parentResult = lineValue(
    git(root, ["rev-list", "--parents", "-n", "1", head]),
    "delivery-commit-invalid",
    "product commit parents could not be captured",
  ).split(" ");
  if (parentResult.length !== 2 || parentResult[0] !== head || parentResult[1] !== source.closed.claimedHead) {
    throw new AutopilotError("delivery-commit-lineage-invalid", "HEAD must be the closed evidence HEAD's single direct successor");
  }

  const rawCommit = successfulGit(
    git(root, ["cat-file", "commit", head], { bytes: true, maxBuffer: MAX_COMMIT_BYTES + 1 }),
    "delivery-commit-invalid",
    "raw product commit object could not be captured",
  ).stdout;
  if (rawCommit.length > MAX_COMMIT_BYTES) {
    throw new AutopilotError("delivery-commit-invalid", "raw product commit object exceeds its size bound");
  }
  const objectFormat = head.length === 40 ? "sha1" : head.length === 64 ? "sha256" : null;
  const headers = commitHeaders(rawCommit, head.length);
  if (objectFormat === null || commitOid(rawCommit, objectFormat) !== head || headers.parentOid !== parentResult[1]) {
    throw new AutopilotError("delivery-commit-invalid", "raw product commit object OID or parent binding is invalid");
  }

  const diff = successfulGit(
    git(root, [
      "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames",
      parentResult[1], head, "--",
    ], { bytes: true, maxBuffer: MAX_PATCH_BYTES + 1 }),
    "delivery-diff-invalid",
    "product commit diff could not be captured",
  ).stdout;
  if (diff.length > MAX_PATCH_BYTES || !diff.equals(source.trackedPatch)) {
    throw new AutopilotError("delivery-patch-mismatch", "product commit diff differs from the final acceptance tracked patch");
  }

  const initialRemote = remoteSnapshot(root, remote);
  const remoteResult = git(root, ["ls-remote", "--refs", "--exit-code", remote, exactRef], {
    bytes: true,
    network: true,
    timeout: LS_REMOTE_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
  if (remoteResult.error?.code === "ETIMEDOUT") {
    throw new AutopilotError("delivery-remote-timeout", "remote ref observation timed out");
  }
  if (remoteResult.error?.code === "ENOBUFS") {
    throw new AutopilotError("delivery-remote-output-limit", "remote ref observation exceeded its output bound");
  }
  successfulGit(remoteResult, "delivery-remote-ref-missing", "exact remote branch ref could not be observed");
  const expectedRemoteStdout = Buffer.from(`${head}\t${exactRef}\n`);
  if (!Buffer.isBuffer(remoteResult.stdout) || !remoteResult.stdout.equals(expectedRemoteStdout)
    || !Buffer.isBuffer(remoteResult.stderr) || remoteResult.stderr.length !== 0) {
    throw new AutopilotError("delivery-remote-ref-mismatch", "remote ref output did not exactly match product HEAD and branch ref");
  }

  const finalHead = await assertCleanGitRepository(root, head);
  const finalStatus = statusBytes(root);
  const finalRemote = remoteSnapshot(root, remote);
  if (finalHead !== head || !finalStatus.equals(initialStatus)
    || !finalRemote.config.equals(initialRemote.config)
    || finalRemote.configSha256 !== initialRemote.configSha256
    || finalRemote.urlSha256 !== initialRemote.urlSha256) {
    throw new AutopilotError("delivery-target-changed", "target HEAD, complete status, or remote configuration changed during observation");
  }
  const finalInput = await outsideInput(root, sourceInput.path, MAX_SOURCE_BYTES, "delivery-source-invalid");
  if (!finalInput.bytes.equals(sourceInput.bytes)) {
    throw new AutopilotError("delivery-source-changed", "source evidence changed during delivery observation");
  }

  const bundle = {
    schemaVersion: AUTOPILOT_DELIVERY_SCHEMA,
    toolVersion: VERSION,
    taskId,
    sourceEvidence: {
      schemaVersion: source.source.schemaVersion,
      ...record(sourceInput.bytes),
    },
    productCommit: {
      oid: head,
      parentOid: parentResult[1],
      objectFormat,
      rawCommit: record(rawCommit),
    },
    diffObservation: {
      argvLabel: "git diff --binary --full-index --no-ext-diff --no-textconv --no-renames <parent> <HEAD> --",
      parentOid: parentResult[1],
      headOid: head,
      trackedPatch: record(diff),
    },
    remoteRefObservation: {
      remoteName: remote,
      remoteConfigSha256: initialRemote.configSha256,
      fetchPushUrlSha256: initialRemote.urlSha256,
      exactRef,
      headOid: head,
      argvLabel: "git ls-remote --refs --exit-code <remote> <exact-ref>",
      stdout: record(remoteResult.stdout),
    },
    observedAt: new Date().toISOString(),
    boundaries: deliveryBoundaries(),
  };
  const bytes = canonicalBytes(bundle);
  if (bytes.length > MAX_DELIVERY_BYTES) {
    throw new AutopilotError("delivery-evidence-too-large", "delivery evidence exceeds its size bound");
  }
  verifyAutopilotDeliveryEvidenceBytes(bytes, taskId);
  await installNoClobber(output, bytes);
  return {
    schemaVersion: RESULT_SCHEMA,
    toolVersion: VERSION,
    ok: true,
    operation: "record-delivery",
    state: "DELIVERY_OBSERVATION_RECORDED",
    taskId,
    evidenceBytes: bytes.length,
    evidenceSha256: sha256(bytes),
    boundaries: deliveryBoundaries(),
  };
}
