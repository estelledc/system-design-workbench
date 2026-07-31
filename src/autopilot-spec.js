import { createHash } from "node:crypto";
import { posix } from "node:path";

export const AUTOPILOT_PROJECT_SCHEMA_V1 = "system-design-workbench.autopilot-project.v1";
export const AUTOPILOT_PROJECT_SCHEMA_V2 = "system-design-workbench.autopilot-project.v2";
export const AUTOPILOT_PROJECT_SCHEMA = AUTOPILOT_PROJECT_SCHEMA_V2;
export const AUTOPILOT_TASK_SCHEMA = "system-design-workbench.autopilot-task.v1";
export const AUTOPILOT_RESULT_SCHEMA = "system-design-workbench.autopilot-result.v1";
export const AUTOPILOT_RECEIPT_SCHEMA = "system-design-workbench.autopilot-preflight-receipt.v1";

const PROJECT_V1_FIELDS = [
  "schemaVersion",
  "taskSchemaVersion",
  "taskDirectory",
  "runtimeDirectory",
  "hardLimits",
  "producer",
  "protectedPaths",
  "requiredStopConditions",
  "checks",
];
const PROJECT_V2_FIELDS = [
  ...PROJECT_V1_FIELDS,
  "reviewPolicy",
  "controllerSourceManifest",
];
const REVIEW_POLICY_FIELDS = ["kind"];
const CONTROLLER_SOURCE_PIN_FIELDS = ["toolVersion", "manifestSha256", "sourceSetSha256"];
const TASK_FIELDS = [
  "schemaVersion",
  "id",
  "status",
  "execution",
  "objective",
  "problemEvidence",
  "allowedPaths",
  "forbiddenPaths",
  "baselineChecks",
  "acceptanceChecks",
  "budget",
  "authority",
  "externalOutcome",
  "stopConditions",
  "requiresChanges",
];
const LIMIT_FIELDS = ["maxMinutes", "maxChangedFiles", "maxVerificationAttempts", "maxPatchBytes"];
const PRODUCER_FIELDS = ["id", "cliVersion", "executableSha256", "maxSeconds", "maxOutputBytes"];
const PRODUCER_PROMPT_CONTRACT_FIELD = "promptContract";
const TASK_BUDGET_FIELDS = ["maxMinutes", "maxChangedFiles", "maxVerificationAttempts"];
const AUTHORITY_FIELDS = ["write", "invokeAgent", "applyPatch", "commit", "push", "release", "network"];
const TASK_ID_PATTERN = /^SDW-AUTO-[0-9]{3,}$/;
const CHECK_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const STOP_CONDITION_PATTERN = /^[a-z][a-z0-9-]{0,79}$/;
const CHECK_RECIPE_KINDS = new Set(["argv-v1", "allowed-js-syntax-v1"]);
const MAX_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CHECK_ARGV_ITEMS = 32;
const MAX_CHECK_ARGV_ITEM_LENGTH = 256;
const MAX_CHECK_ARGV_TOTAL_LENGTH = 4096;
const ABSOLUTE_POLICY_CAPS = Object.freeze({
  maxMinutes: 480,
  maxChangedFiles: 100,
  maxVerificationAttempts: 20,
  maxPatchBytes: 4 * 1024 * 1024,
});
const ABSOLUTE_PRODUCER_CAPS = Object.freeze({
  maxSeconds: 3600,
  maxOutputBytes: 4 * 1024 * 1024,
});
export const CODEX_PRODUCER_ID = "codex-exec-v1";
export const CODEX_PRODUCER_RECEIPT_SCHEMA = "system-design-workbench.codex-producer-receipt.v1";
export const CODEX_PRODUCER_ARGV_LABEL = "codex exec fixed-contract-v1";
export const CODEX_PRODUCER_PROMPT_CONTRACT_V1 = "system-design-workbench.codex-producer-prompt.v1";
export const CODEX_PRODUCER_PROMPT_CONTRACT_V2 = "system-design-workbench.codex-producer-prompt.v2";
const CODEX_PRODUCER_INSTRUCTIONS = new Map([
  [
    CODEX_PRODUCER_PROMPT_CONTRACT_V1,
    "Modify only the declared allowed paths. Produce the requested candidate in this worktree. Do not commit, push, access network resources, or modify Git metadata.",
  ],
  [
    CODEX_PRODUCER_PROMPT_CONTRACT_V2,
    "Modify only the declared allowed paths. Produce the requested candidate in this worktree. Before editing, run every unique check recipe referenced by task.baselineChecks exactly as declared in project.checks. Before finishing, run every unique check recipe referenced by task.baselineChecks or task.acceptanceChecks exactly as declared in project.checks and leave all of them passing. Remove ignored, cache, coverage, build, and temporary artifacts created while producing or checking the candidate; leave only intended allowed-path source and test changes. Do not commit, push, access network resources, or modify Git metadata.",
  ],
]);

export function codexProducerSourceBindingSha256(sourceHead, projectBinding, taskBinding) {
  return canonicalSha256({
    sourceHead,
    project: projectBinding,
    task: taskBinding,
  });
}

export function codexProducerPrompt(project, task, sourceBindingSha256) {
  const contractVersion = project?.producer?.promptContract ?? CODEX_PRODUCER_PROMPT_CONTRACT_V1;
  const instruction = CODEX_PRODUCER_INSTRUCTIONS.get(contractVersion);
  if (instruction === undefined) throw new TypeError("unsupported Codex producer prompt contract");
  return `${JSON.stringify(canonicalize({
    contractVersion,
    instruction,
    sourceBindingSha256,
    project,
    task,
  }))}\n`;
}

export function parseJsonWithUniqueKeys(source) {
  if (typeof source !== "string") throw new TypeError("JSON source must be a string");
  let index = 0;

  function fail(message) {
    throw new SyntaxError(message);
  }

  function skipWhitespace() {
    while (index < source.length && /[\u0009\u000a\u000d\u0020]/u.test(source[index])) index += 1;
  }

  function parseString() {
    const start = index;
    if (source[index] !== '"') fail("expected a JSON string");
    index += 1;
    while (index < source.length) {
      const code = source.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        return JSON.parse(source.slice(start, index));
      }
      if (code < 0x20) fail("unescaped control character in JSON string");
      if (code === 0x5c) {
        index += 1;
        if (index >= source.length) fail("unterminated JSON escape");
        if (source[index] === "u") {
          const escape = source.slice(index + 1, index + 5);
          if (escape.length !== 4 || !/^[0-9a-f]{4}$/iu.test(escape)) fail("invalid JSON unicode escape");
          index += 5;
        } else {
          if (!'"\\/bfnrt'.includes(source[index])) fail("invalid JSON escape");
          index += 1;
        }
      } else {
        index += 1;
      }
    }
    fail("unterminated JSON string");
  }

  function parsePrimitive() {
    const start = index;
    while (index < source.length && !/[\u0009\u000a\u000d\u0020,\]}]/u.test(source[index])) index += 1;
    if (start === index) fail("expected a JSON value");
    JSON.parse(source.slice(start, index));
  }

  function parseArray(path) {
    index += 1;
    skipWhitespace();
    if (source[index] === "]") {
      index += 1;
      return;
    }
    let itemIndex = 0;
    while (index < source.length) {
      parseValue(`${path}[${itemIndex}]`);
      itemIndex += 1;
      skipWhitespace();
      if (source[index] === "]") {
        index += 1;
        return;
      }
      if (source[index] !== ",") fail("expected a comma or closing bracket");
      index += 1;
      skipWhitespace();
    }
    fail("unterminated JSON array");
  }

  function parseObject(path) {
    index += 1;
    skipWhitespace();
    if (source[index] === "}") {
      index += 1;
      return;
    }
    const keys = new Set();
    while (index < source.length) {
      if (source[index] !== '"') fail("expected a JSON object key");
      const key = parseString();
      if (keys.has(key)) fail(`duplicate JSON key ${JSON.stringify(key)} at ${path}`);
      keys.add(key);
      skipWhitespace();
      if (source[index] !== ":") fail("expected a colon after a JSON object key");
      index += 1;
      parseValue(`${path}.${key}`);
      skipWhitespace();
      if (source[index] === "}") {
        index += 1;
        return;
      }
      if (source[index] !== ",") fail("expected a comma or closing brace");
      index += 1;
      skipWhitespace();
    }
    fail("unterminated JSON object");
  }

  function parseValue(path) {
    skipWhitespace();
    if (index >= source.length) fail("expected a JSON value");
    if (source[index] === "{") parseObject(path);
    else if (source[index] === "[") parseArray(path);
    else if (source[index] === '"') parseString();
    else parsePrimitive();
  }

  parseValue("$");
  skipWhitespace();
  if (index !== source.length) fail("unexpected trailing JSON content");
  return JSON.parse(source);
}

function codePointLength(value) {
  return [...value].length;
}

function issue(code, path, message) {
  return { code, path, message };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactObject(value, fields, path, errors) {
  if (!isObject(value)) {
    errors.push(issue("invalid-type", path, `${path} must be an object`));
    return false;
  }
  const allowed = new Set(fields);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      errors.push(issue("unknown-field", path, `${path} contains an unknown field`));
    }
  }
  for (const key of fields) {
    if (!Object.hasOwn(value, key)) {
      errors.push(issue("missing-field", `${path}.${key}`, `${path}.${key} is required`));
    }
  }
  return true;
}

function nonEmptyString(value, path, errors, maximum = 2000) {
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) {
    errors.push(issue("invalid-string", path, `${path} must be a non-empty trimmed string`));
    return "";
  }
  if (codePointLength(value) > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    errors.push(issue("string-out-of-range", path, `${path} exceeds its safe string bounds`));
  }
  return value;
}

export function policyPathKey(value) {
  return String(value).normalize("NFC").toLowerCase();
}

export function isPortableRepositoryPath(value) {
  if (
    typeof value !== "string"
    || value === ""
    || value !== value.trim()
    || codePointLength(value) > 240
  ) {
    return false;
  }
  if (
    value.includes("\\")
    || value.includes("\0")
    || value.startsWith("/")
    || /^[a-zA-Z]:/.test(value)
    || /[\u0001-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return !posix.isAbsolute(value) && posix.normalize(value) === value;
}

function portablePath(value, path, errors) {
  if (!isPortableRepositoryPath(value)) {
    errors.push(issue("invalid-path", path, `${path} must be a normalized POSIX repository-relative path`));
    return "";
  }
  return value;
}

function uniqueStringList(value, path, errors, options = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(issue("invalid-array", path, `${path} must be a non-empty array`));
    return [];
  }
  if (value.length > (options.maximumItems ?? 100)) {
    errors.push(issue("array-out-of-range", path, `${path} contains too many items`));
  }
  const output = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const item = options.paths
      ? portablePath(value[index], itemPath, errors)
      : nonEmptyString(value[index], itemPath, errors, options.maximumLength ?? 1000);
    const identity = options.paths ? policyPathKey(item) : item;
    if (item && seen.has(identity)) {
      errors.push(issue("duplicate-item", itemPath, `${path} must not contain duplicate items`));
    }
    if (item) seen.add(identity);
    output.push(item);
  }
  return output;
}

function positiveInteger(value, path, errors, maximum) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    errors.push(issue("integer-out-of-range", path, `${path} must be an integer within policy bounds`));
    return 0;
  }
  return value;
}

function nonNegativeInteger(value, path, errors, maximum) {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    errors.push(issue("integer-out-of-range", path, `${path} must be a non-negative integer within policy bounds`));
    return 0;
  }
  return value;
}

function validateCheckRegistry(value, errors) {
  const path = "project.checks";
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(issue("invalid-array", path, `${path} must be a non-empty recipe array`));
    return [];
  }
  if (value.length > 100) {
    errors.push(issue("array-out-of-range", path, `${path} contains too many recipes`));
  }
  const recipes = [];
  const ids = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const recipePath = `${path}[${index}]`;
    const raw = value[index];
    const kind = raw?.kind;
    const fields = kind === "argv-v1"
      ? ["id", "kind", "timeoutMs", "argv"]
      : ["id", "kind", "timeoutMs"];
    exactObject(raw, fields, recipePath, errors);
    const id = nonEmptyString(raw?.id, `${recipePath}.id`, errors, 64);
    if (!CHECK_ID_PATTERN.test(id)) {
      errors.push(issue("invalid-check-id", `${recipePath}.id`, "check recipe ID format is invalid"));
    }
    if (id && ids.has(id)) {
      errors.push(issue("duplicate-check-id", `${recipePath}.id`, "check recipe IDs must be unique"));
    }
    if (id) ids.add(id);
    if (!CHECK_RECIPE_KINDS.has(kind)) {
      errors.push(issue("invalid-check-kind", `${recipePath}.kind`, "check recipe kind is not supported"));
    }
    const timeoutMs = positiveInteger(
      raw?.timeoutMs,
      `${recipePath}.timeoutMs`,
      errors,
      MAX_CHECK_TIMEOUT_MS,
    );
    let argv = null;
    if (kind === "argv-v1") {
      if (!Array.isArray(raw?.argv)
        || raw.argv.length === 0
        || raw.argv.length > MAX_CHECK_ARGV_ITEMS) {
        errors.push(issue("invalid-check-argv", `${recipePath}.argv`, "argv must be a bounded non-empty array"));
        argv = [];
      } else {
        argv = [];
        let totalLength = 0;
        for (let argvIndex = 0; argvIndex < raw.argv.length; argvIndex += 1) {
          const item = raw.argv[argvIndex];
          const itemPath = `${recipePath}.argv[${argvIndex}]`;
          const length = typeof item === "string" ? codePointLength(item) : 0;
          totalLength += length;
          if (typeof item !== "string"
            || item === ""
            || item !== item.trim()
            || length > MAX_CHECK_ARGV_ITEM_LENGTH
            || /[\u0000-\u001f\u007f]/u.test(item)) {
            errors.push(issue("invalid-check-argv", itemPath, "argv items must be bounded strings without control characters"));
          }
          argv.push(item);
        }
        if (totalLength > MAX_CHECK_ARGV_TOTAL_LENGTH) {
          errors.push(issue("invalid-check-argv", `${recipePath}.argv`, "argv exceeds its total length bound"));
        }
        if (typeof argv[0] !== "string" || !/^[A-Za-z0-9._+-]+$/u.test(argv[0])) {
          errors.push(issue("invalid-check-command", `${recipePath}.argv[0]`, "argv command must be a portable executable name"));
        }
      }
    }
    recipes.push({
      id,
      kind,
      timeoutMs,
      ...(kind === "argv-v1" ? { argv } : {}),
    });
  }
  return recipes;
}

export function policyPathsOverlap(left, right) {
  const normalizedLeft = policyPathKey(left);
  const normalizedRight = policyPathKey(right);
  return normalizedLeft === normalizedRight
    || normalizedLeft.startsWith(`${normalizedRight}/`)
    || normalizedRight.startsWith(`${normalizedLeft}/`);
}

export function validateCodexProducerReceipt(raw, project, expected = {}) {
  const errors = [];
  const fields = [
    "schemaVersion",
    "id",
    "cliVersion",
    "executableSha256",
    "argvLabel",
    "sourceBindingSha256",
    "promptSha256",
    "exitCode",
    "signal",
    "timedOut",
    "outputLimitExceeded",
    "durationMs",
    "stdout",
    "stderr",
    "events",
    "patchSha256",
    "patchBytes",
    "candidateSnapshotSha256",
  ];
  exactObject(raw, fields, "producerReceipt", errors);
  if (!isObject(raw)) return { valid: false, errors, receipt: null };

  const hashPattern = /^[0-9a-f]{64}$/u;
  if (raw.schemaVersion !== CODEX_PRODUCER_RECEIPT_SCHEMA) {
    errors.push(issue("invalid-producer-receipt", "producerReceipt.schemaVersion", "producer receipt schema is not supported"));
  }
  if (raw.id !== project.producer.id || raw.id !== CODEX_PRODUCER_ID) {
    errors.push(issue("invalid-producer-receipt", "producerReceipt.id", "producer receipt ID does not match project policy"));
  }
  if (raw.cliVersion !== project.producer.cliVersion) {
    errors.push(issue("invalid-producer-receipt", "producerReceipt.cliVersion", "producer CLI version does not match project policy"));
  }
  if (raw.argvLabel !== CODEX_PRODUCER_ARGV_LABEL) {
    errors.push(issue("invalid-producer-receipt", "producerReceipt.argvLabel", "producer argv contract is not supported"));
  }
  for (const field of [
    "executableSha256",
    "sourceBindingSha256",
    "promptSha256",
    "patchSha256",
    "candidateSnapshotSha256",
  ]) {
    if (!hashPattern.test(raw[field] ?? "")) {
      errors.push(issue("invalid-producer-receipt", `producerReceipt.${field}`, "producer receipt requires SHA-256"));
    }
  }
  if (raw.executableSha256 !== project.producer.executableSha256) {
    errors.push(issue(
      "producer-binding-mismatch",
      "producerReceipt.executableSha256",
      "producer executable does not match the source-owned adapter pin",
    ));
  }
  if (raw.exitCode !== 0 || raw.signal !== null || raw.timedOut !== false || raw.outputLimitExceeded !== false) {
    errors.push(issue("producer-not-successful", "producerReceipt", "producer receipt must represent one bounded successful process"));
  }
  const durationMs = nonNegativeInteger(
    raw.durationMs,
    "producerReceipt.durationMs",
    errors,
    project.producer.maxSeconds * 1000,
  );

  const output = {};
  for (const name of ["stdout", "stderr"]) {
    exactObject(raw[name], ["bytes", "sha256"], `producerReceipt.${name}`, errors);
    const bytes = nonNegativeInteger(
      raw[name]?.bytes,
      `producerReceipt.${name}.bytes`,
      errors,
      project.producer.maxOutputBytes,
    );
    if (!hashPattern.test(raw[name]?.sha256 ?? "")) {
      errors.push(issue("invalid-producer-receipt", `producerReceipt.${name}.sha256`, "producer output summary requires SHA-256"));
    }
    output[name] = { bytes, sha256: raw[name]?.sha256 };
  }

  exactObject(raw.events, ["lineCount", "turnCompletedCount", "errorCount"], "producerReceipt.events", errors);
  const lineCount = positiveInteger(
    raw.events?.lineCount,
    "producerReceipt.events.lineCount",
    errors,
    100_000,
  );
  if (raw.events?.turnCompletedCount !== 1 || raw.events?.errorCount !== 0) {
    errors.push(issue("invalid-producer-events", "producerReceipt.events", "producer event summary is not a single successful turn"));
  }
  const patchBytes = positiveInteger(
    raw.patchBytes,
    "producerReceipt.patchBytes",
    errors,
    project.hardLimits.maxPatchBytes,
  );
  for (const [field, value] of [
    ["sourceBindingSha256", expected.sourceBindingSha256],
    ["promptSha256", expected.promptSha256],
    ["patchSha256", expected.patchSha256],
    ["patchBytes", expected.patchBytes],
    ["candidateSnapshotSha256", expected.candidateSnapshotSha256],
  ]) {
    if (value !== undefined && raw[field] !== value) {
      errors.push(issue("producer-binding-mismatch", `producerReceipt.${field}`, "producer receipt does not match the prepared candidate"));
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    receipt: {
      schemaVersion: raw.schemaVersion,
      id: raw.id,
      cliVersion: raw.cliVersion,
      executableSha256: raw.executableSha256,
      argvLabel: raw.argvLabel,
      sourceBindingSha256: raw.sourceBindingSha256,
      promptSha256: raw.promptSha256,
      exitCode: raw.exitCode,
      signal: raw.signal,
      timedOut: raw.timedOut,
      outputLimitExceeded: raw.outputLimitExceeded,
      durationMs,
      stdout: output.stdout,
      stderr: output.stderr,
      events: {
        lineCount,
        turnCompletedCount: raw.events?.turnCompletedCount,
        errorCount: raw.events?.errorCount,
      },
      patchSha256: raw.patchSha256,
      patchBytes,
      candidateSnapshotSha256: raw.candidateSnapshotSha256,
    },
  };
}

export function validateProjectConfig(raw) {
  const errors = [];
  if (!isObject(raw)) return { valid: false, errors, project: null };
  const isV1 = raw.schemaVersion === AUTOPILOT_PROJECT_SCHEMA_V1;
  const isV2 = raw.schemaVersion === AUTOPILOT_PROJECT_SCHEMA_V2;
  exactObject(raw, isV1 ? PROJECT_V1_FIELDS : PROJECT_V2_FIELDS, "project", errors);

  if (!isV1 && !isV2) {
    errors.push(issue("unknown-schema", "project.schemaVersion", "project schemaVersion is not supported"));
  }
  if (raw.taskSchemaVersion !== AUTOPILOT_TASK_SCHEMA) {
    errors.push(issue("unknown-schema", "project.taskSchemaVersion", "task schemaVersion is not supported"));
  }
  const taskDirectory = portablePath(raw.taskDirectory, "project.taskDirectory", errors);
  if (taskDirectory && taskDirectory !== "autopilot/tasks") {
    errors.push(issue("invalid-task-directory", "project.taskDirectory", "taskDirectory must be autopilot/tasks"));
  }
  const runtimeDirectory = portablePath(raw.runtimeDirectory, "project.runtimeDirectory", errors);
  if (runtimeDirectory && runtimeDirectory !== ".autopilot") {
    errors.push(issue("invalid-runtime-directory", "project.runtimeDirectory", "runtimeDirectory must be .autopilot"));
  }

  exactObject(raw.hardLimits, LIMIT_FIELDS, "project.hardLimits", errors);
  const hardLimits = {};
  for (const field of LIMIT_FIELDS) {
    hardLimits[field] = positiveInteger(
      raw.hardLimits?.[field],
      `project.hardLimits.${field}`,
      errors,
      ABSOLUTE_POLICY_CAPS[field],
    );
  }

  const hasPromptContract = isObject(raw.producer)
    && Object.hasOwn(raw.producer, PRODUCER_PROMPT_CONTRACT_FIELD);
  exactObject(
    raw.producer,
    hasPromptContract ? [...PRODUCER_FIELDS, PRODUCER_PROMPT_CONTRACT_FIELD] : PRODUCER_FIELDS,
    "project.producer",
    errors,
  );
  const producerId = nonEmptyString(raw.producer?.id, "project.producer.id", errors, 80);
  if (producerId !== CODEX_PRODUCER_ID) {
    errors.push(issue("invalid-producer", "project.producer.id", "project producer is not supported"));
  }
  const cliVersion = nonEmptyString(raw.producer?.cliVersion, "project.producer.cliVersion", errors, 40);
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(cliVersion)) {
    errors.push(issue("invalid-producer-version", "project.producer.cliVersion", "producer CLI version must be exact"));
  }
  const producer = {
    id: producerId,
    cliVersion,
    executableSha256: raw.producer?.executableSha256,
    maxSeconds: positiveInteger(
      raw.producer?.maxSeconds,
      "project.producer.maxSeconds",
      errors,
      ABSOLUTE_PRODUCER_CAPS.maxSeconds,
    ),
    maxOutputBytes: positiveInteger(
      raw.producer?.maxOutputBytes,
      "project.producer.maxOutputBytes",
      errors,
      ABSOLUTE_PRODUCER_CAPS.maxOutputBytes,
    ),
    ...(hasPromptContract ? { promptContract: raw.producer?.promptContract } : {}),
  };
  if (!/^[0-9a-f]{64}$/u.test(producer.executableSha256 ?? "")) {
    errors.push(issue(
      "invalid-producer-executable",
      "project.producer.executableSha256",
      "producer executable identity must be pinned by SHA-256",
    ));
  }
  if (hasPromptContract
    && !new Set([
      CODEX_PRODUCER_PROMPT_CONTRACT_V1,
      CODEX_PRODUCER_PROMPT_CONTRACT_V2,
    ]).has(producer.promptContract)) {
    errors.push(issue(
      "invalid-producer-prompt-contract",
      "project.producer.promptContract",
      "producer prompt contract is not supported",
    ));
  }

  const protectedPaths = uniqueStringList(raw.protectedPaths, "project.protectedPaths", errors, {
    paths: true,
  });
  const requiredProtectedPaths = [".git", ".autopilot", ".gitignore", "autopilot"];
  for (const required of requiredProtectedPaths) {
    if (!protectedPaths.includes(required)) {
      errors.push(issue("missing-policy-item", "project.protectedPaths", "project is missing a mandatory protected path"));
    }
  }
  const requiredStopConditions = uniqueStringList(
    raw.requiredStopConditions,
    "project.requiredStopConditions",
    errors,
    { maximumLength: 120 },
  );
  for (let index = 0; index < requiredStopConditions.length; index += 1) {
    if (!STOP_CONDITION_PATTERN.test(requiredStopConditions[index])) {
      errors.push(issue(
        "invalid-stop-condition",
        `project.requiredStopConditions[${index}]`,
        "stop condition must be a bounded reason code",
      ));
    }
  }
  const checks = validateCheckRegistry(raw.checks, errors);
  let reviewPolicy;
  let controllerSourceManifest;
  if (isV2) {
    exactObject(raw.reviewPolicy, REVIEW_POLICY_FIELDS, "project.reviewPolicy", errors);
    if (raw.reviewPolicy?.kind !== "record-before-close-v1") {
      errors.push(issue(
        "invalid-review-policy",
        "project.reviewPolicy.kind",
        "project v2 requires record-before-close-v1",
      ));
    }
    reviewPolicy = { kind: raw.reviewPolicy?.kind };

    exactObject(
      raw.controllerSourceManifest,
      CONTROLLER_SOURCE_PIN_FIELDS,
      "project.controllerSourceManifest",
      errors,
    );
    const sourceToolVersion = nonEmptyString(
      raw.controllerSourceManifest?.toolVersion,
      "project.controllerSourceManifest.toolVersion",
      errors,
      40,
    );
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(sourceToolVersion)) {
      errors.push(issue(
        "invalid-controller-source-version",
        "project.controllerSourceManifest.toolVersion",
        "controller source toolVersion must be exact",
      ));
    }
    for (const field of ["manifestSha256", "sourceSetSha256"]) {
      if (!/^[0-9a-f]{64}$/u.test(raw.controllerSourceManifest?.[field] ?? "")) {
        errors.push(issue(
          "invalid-controller-source-pin",
          `project.controllerSourceManifest.${field}`,
          "controller source pin requires SHA-256",
        ));
      }
    }
    controllerSourceManifest = {
      toolVersion: sourceToolVersion,
      manifestSha256: raw.controllerSourceManifest?.manifestSha256,
      sourceSetSha256: raw.controllerSourceManifest?.sourceSetSha256,
    };
  }

  return {
    valid: errors.length === 0,
    errors,
    project: {
      schemaVersion: raw.schemaVersion,
      taskSchemaVersion: raw.taskSchemaVersion,
      taskDirectory,
      runtimeDirectory,
      hardLimits,
      producer,
      protectedPaths,
      requiredStopConditions,
      checks,
      ...(isV2 ? { reviewPolicy, controllerSourceManifest } : {}),
    },
  };
}

export function validateTaskSpec(raw, project) {
  const errors = [];
  exactObject(raw, TASK_FIELDS, "task", errors);
  if (!isObject(raw)) return { valid: false, errors, task: null };

  if (raw.schemaVersion !== AUTOPILOT_TASK_SCHEMA || raw.schemaVersion !== project.taskSchemaVersion) {
    errors.push(issue("unknown-schema", "task.schemaVersion", "task schemaVersion is not supported"));
  }
  const id = nonEmptyString(raw.id, "task.id", errors, 80);
  if (!TASK_ID_PATTERN.test(id)) {
    errors.push(issue("invalid-task-id", "task.id", "task id format is invalid"));
  }
  if (!new Set(["DRAFT", "READY"]).has(raw.status)) {
    errors.push(issue("invalid-status", "task.status", "task status must be DRAFT or READY"));
  }
  const preparedPatch = raw.execution?.kind === "prepared-bound-patch-v1";
  const executionFields = preparedPatch
    ? ["kind", "patchSha256", "patchBytes", "preparation"]
    : ["kind", "patchSha256", "patchBytes"];
  exactObject(raw.execution, executionFields, "task.execution", errors);
  const executionKind = raw.execution?.kind;
  if (!new Set([
    "external-worker-v1",
    "bound-patch-intent-v1",
    "codex-patch-intent-v1",
    "bound-patch-v1",
    "prepared-bound-patch-v1",
  ]).has(executionKind)) {
    errors.push(issue("invalid-execution-kind", "task.execution.kind", "execution kind is not supported"));
  }
  const hashPattern = /^[0-9a-f]{64}$/;
  const oidPattern = /^[0-9a-f]{40,64}$/;
  const boundPatch = new Set(["bound-patch-v1", "prepared-bound-patch-v1"]).has(executionKind);
  const boundPatchIntent = executionKind === "bound-patch-intent-v1";
  const codexPatchIntent = executionKind === "codex-patch-intent-v1";
  if (boundPatch) {
    if (!hashPattern.test(raw.execution?.patchSha256 ?? "")) {
      errors.push(issue("invalid-patch-digest", "task.execution.patchSha256", "bound patch requires SHA-256"));
    }
    positiveInteger(
      raw.execution?.patchBytes,
      "task.execution.patchBytes",
      errors,
      project.hardLimits.maxPatchBytes,
    );
  } else if (raw.execution?.patchSha256 !== null || raw.execution?.patchBytes !== null) {
    errors.push(issue("unexpected-patch-binding", "task.execution", "unbound execution cannot bind a patch"));
  }
  let preparation = null;
  if (preparedPatch) {
    const sourceFields = ["path", "fileSha256", "gitBlobOid", "canonicalSha256"];
    const preparationFields = ["sourceHead", "project", "task", "candidateSnapshotSha256", "producer"];
    exactObject(raw.execution?.preparation, preparationFields, "task.execution.preparation", errors);
    const sourceHead = raw.execution?.preparation?.sourceHead;
    if (!oidPattern.test(sourceHead ?? "")) {
      errors.push(issue("invalid-source-head", "task.execution.preparation.sourceHead", "prepared patch requires a source commit OID"));
    }
    const normalizedBindings = {};
    for (const name of ["project", "task"]) {
      const source = raw.execution?.preparation?.[name];
      exactObject(source, sourceFields, `task.execution.preparation.${name}`, errors);
      const path = nonEmptyString(source?.path, `task.execution.preparation.${name}.path`, errors, 240);
      if (!isPortableRepositoryPath(path)) {
        errors.push(issue("invalid-path", `task.execution.preparation.${name}.path`, "source binding path is not portable"));
      }
      for (const field of ["fileSha256", "canonicalSha256"]) {
        if (!hashPattern.test(source?.[field] ?? "")) {
          errors.push(issue("invalid-source-hash", `task.execution.preparation.${name}.${field}`, "source binding requires SHA-256"));
        }
      }
      if (!oidPattern.test(source?.gitBlobOid ?? "")) {
        errors.push(issue("invalid-source-blob", `task.execution.preparation.${name}.gitBlobOid`, "source binding requires a Git blob OID"));
      }
      normalizedBindings[name] = {
        path,
        fileSha256: source?.fileSha256,
        gitBlobOid: source?.gitBlobOid,
        canonicalSha256: source?.canonicalSha256,
      };
    }
    const candidateSnapshotSha256 = raw.execution?.preparation?.candidateSnapshotSha256;
    if (!hashPattern.test(candidateSnapshotSha256 ?? "")) {
      errors.push(issue(
        "invalid-candidate-snapshot",
        "task.execution.preparation.candidateSnapshotSha256",
        "prepared patch requires a candidate snapshot SHA-256",
      ));
    }
    let producer = null;
    if (raw.execution?.preparation?.producer !== null) {
      const sourceBindingSha256 = codexProducerSourceBindingSha256(
        sourceHead,
        normalizedBindings.project,
        normalizedBindings.task,
      );
      const producerResult = validateCodexProducerReceipt(
        raw.execution?.preparation?.producer,
        project,
        {
          sourceBindingSha256,
          patchSha256: raw.execution?.patchSha256,
          patchBytes: raw.execution?.patchBytes,
          candidateSnapshotSha256,
        },
      );
      errors.push(...producerResult.errors.map((entry) => ({
        ...entry,
        path: entry.path.replace(/^producerReceipt/u, "task.execution.preparation.producer"),
      })));
      producer = producerResult.receipt;
    }
    preparation = {
      sourceHead,
      project: normalizedBindings.project,
      task: normalizedBindings.task,
      candidateSnapshotSha256,
      producer,
    };
  }
  const objective = nonEmptyString(raw.objective, "task.objective", errors);
  const problemEvidence = uniqueStringList(raw.problemEvidence, "task.problemEvidence", errors);
  const allowedPaths = uniqueStringList(raw.allowedPaths, "task.allowedPaths", errors, { paths: true });
  const forbiddenPaths = uniqueStringList(raw.forbiddenPaths, "task.forbiddenPaths", errors, { paths: true });
  const baselineChecks = uniqueStringList(raw.baselineChecks, "task.baselineChecks", errors, {
    maximumLength: 64,
  });
  const acceptanceChecks = uniqueStringList(raw.acceptanceChecks, "task.acceptanceChecks", errors, {
    maximumLength: 64,
  });

  for (const [name, checks] of [["baselineChecks", baselineChecks], ["acceptanceChecks", acceptanceChecks]]) {
    for (let index = 0; index < checks.length; index += 1) {
      if (!CHECK_ID_PATTERN.test(checks[index])
        || !project.checks.some((recipe) => recipe.id === checks[index])) {
        errors.push(issue("unknown-check", `task.${name}[${index}]`, "task references an unknown check ID"));
      }
    }
  }

  exactObject(raw.budget, TASK_BUDGET_FIELDS, "task.budget", errors);
  const budget = {};
  for (const field of TASK_BUDGET_FIELDS) {
    budget[field] = positiveInteger(
      raw.budget?.[field],
      `task.budget.${field}`,
      errors,
      project.hardLimits[field],
    );
  }

  exactObject(raw.authority, AUTHORITY_FIELDS, "task.authority", errors);
  const authority = {};
  const requiredAuthority = {
    write: true,
    invokeAgent: codexPatchIntent,
    applyPatch: boundPatch,
    commit: false,
    push: false,
    release: false,
    network: codexPatchIntent,
  };
  for (const field of AUTHORITY_FIELDS) {
    authority[field] = raw.authority?.[field];
    if (authority[field] !== requiredAuthority[field]) {
      errors.push(issue(
        "invalid-authority",
        `task.authority.${field}`,
        "task authority does not match the bounded Autopilot policy",
      ));
    }
  }

  const externalOutcome = nonEmptyString(raw.externalOutcome, "task.externalOutcome", errors);
  const stopConditions = uniqueStringList(raw.stopConditions, "task.stopConditions", errors, {
    maximumLength: 120,
  });
  for (let index = 0; index < stopConditions.length; index += 1) {
    if (!STOP_CONDITION_PATTERN.test(stopConditions[index])) {
      errors.push(issue(
        "invalid-stop-condition",
        `task.stopConditions[${index}]`,
        "stop condition must be a bounded reason code",
      ));
    }
  }
  for (const required of project.requiredStopConditions) {
    if (!stopConditions.includes(required)) {
      errors.push(issue("missing-stop-condition", "task.stopConditions", "task is missing a project-required stop condition"));
    }
  }
  if (typeof raw.requiresChanges !== "boolean") {
    errors.push(issue("invalid-type", "task.requiresChanges", "task.requiresChanges must be boolean"));
  }
  if (raw.requiresChanges === true
    && executionKind === "external-worker-v1"
    && budget.maxVerificationAttempts < 2) {
    errors.push(issue(
      "insufficient-repair-budget",
      "task.budget.maxVerificationAttempts",
      "tasks requiring changes must reserve at least two verification attempts",
    ));
  }
  if (boundPatch && budget.maxVerificationAttempts !== 1) {
    errors.push(issue(
      "invalid-bound-patch-budget",
      "task.budget.maxVerificationAttempts",
      "bound patch tasks must use exactly one verification attempt",
    ));
  }
  if ((boundPatchIntent || codexPatchIntent) && raw.status !== "DRAFT") {
    errors.push(issue(
      "invalid-bound-patch-intent-status",
      "task.status",
      "patch intent must remain DRAFT until a candidate is prepared and reviewed",
    ));
  }
  if ((boundPatchIntent || codexPatchIntent) && budget.maxVerificationAttempts !== 1) {
    errors.push(issue(
      "invalid-bound-patch-intent-budget",
      "task.budget.maxVerificationAttempts",
      "patch intent must reserve exactly one verification attempt",
    ));
  }
  if (preparedPatch && raw.status !== "READY") {
    errors.push(issue(
      "invalid-prepared-bound-patch-status",
      "task.status",
      "prepared bound patch must be READY",
    ));
  }

  for (let allowedIndex = 0; allowedIndex < allowedPaths.length; allowedIndex += 1) {
    for (const forbidden of forbiddenPaths) {
      if (policyPathsOverlap(allowedPaths[allowedIndex], forbidden)) {
        errors.push(issue("path-policy-conflict", `task.allowedPaths[${allowedIndex}]`, "allowed path overlaps a forbidden path"));
      }
    }
    for (const protectedPath of project.protectedPaths) {
      if (policyPathsOverlap(allowedPaths[allowedIndex], protectedPath)) {
        errors.push(issue("protected-path-conflict", `task.allowedPaths[${allowedIndex}]`, "allowed path overlaps a protected path"));
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    task: {
      schemaVersion: raw.schemaVersion,
      id,
      status: raw.status,
      execution: {
        kind: executionKind,
        patchSha256: raw.execution?.patchSha256 ?? null,
        patchBytes: raw.execution?.patchBytes ?? null,
        ...(preparedPatch ? { preparation } : {}),
      },
      objective,
      problemEvidence,
      allowedPaths,
      forbiddenPaths,
      baselineChecks,
      acceptanceChecks,
      budget,
      authority,
      externalOutcome,
      stopConditions,
      requiresChanges: raw.requiresChanges,
    },
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export function canonicalSha256(value) {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

export function portableTaskSummary(task) {
  return {
    id: task.id,
    status: task.status,
    execution: task.execution,
    requiresChanges: task.requiresChanges,
    allowedPaths: task.allowedPaths,
    forbiddenPaths: task.forbiddenPaths,
    baselineChecks: task.baselineChecks,
    acceptanceChecks: task.acceptanceChecks,
    budget: task.budget,
    authority: task.authority,
  };
}

export function portableProjectSummary(project) {
  return {
    schemaVersion: project.schemaVersion,
    runtimeDirectory: project.runtimeDirectory,
    hardLimits: project.hardLimits,
    producer: project.producer,
    protectedPaths: project.protectedPaths,
    requiredStopConditions: project.requiredStopConditions,
    checks: project.checks.map((recipe) => ({
      id: recipe.id,
      kind: recipe.kind,
      timeoutMs: recipe.timeoutMs,
      ...(recipe.kind === "argv-v1"
        ? {
            argvCount: recipe.argv.length,
            argvSha256: canonicalSha256(recipe.argv),
          }
        : {}),
    })),
    ...(project.schemaVersion === AUTOPILOT_PROJECT_SCHEMA_V2
      ? {
          reviewPolicy: project.reviewPolicy,
          controllerSourceManifest: project.controllerSourceManifest,
        }
      : {}),
  };
}
