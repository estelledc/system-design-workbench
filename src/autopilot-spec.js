import { createHash } from "node:crypto";
import { posix } from "node:path";

export const AUTOPILOT_PROJECT_SCHEMA = "system-design-workbench.autopilot-project.v1";
export const AUTOPILOT_TASK_SCHEMA = "system-design-workbench.autopilot-task.v1";
export const AUTOPILOT_RESULT_SCHEMA = "system-design-workbench.autopilot-result.v1";
export const AUTOPILOT_RECEIPT_SCHEMA = "system-design-workbench.autopilot-preflight-receipt.v1";

const PROJECT_FIELDS = [
  "schemaVersion",
  "taskSchemaVersion",
  "taskDirectory",
  "runtimeDirectory",
  "hardLimits",
  "protectedPaths",
  "requiredStopConditions",
  "checks",
];
const TASK_FIELDS = [
  "schemaVersion",
  "id",
  "status",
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
const LIMIT_FIELDS = ["maxMinutes", "maxChangedFiles", "maxVerificationAttempts"];
const AUTHORITY_FIELDS = ["write", "commit", "push", "release", "network"];
const TASK_ID_PATTERN = /^SDW-AUTO-[0-9]{3,}$/;
const CHECK_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const STOP_CONDITION_PATTERN = /^[a-z][a-z0-9-]{0,79}$/;
export const FIXED_CHECK_IDS = Object.freeze([
  "syntax-check",
  "transform-cli-test",
  "node-test",
  "project-check",
]);
const ABSOLUTE_POLICY_CAPS = Object.freeze({
  maxMinutes: 480,
  maxChangedFiles: 100,
  maxVerificationAttempts: 20,
});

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

export function policyPathsOverlap(left, right) {
  const normalizedLeft = policyPathKey(left);
  const normalizedRight = policyPathKey(right);
  return normalizedLeft === normalizedRight
    || normalizedLeft.startsWith(`${normalizedRight}/`)
    || normalizedRight.startsWith(`${normalizedLeft}/`);
}

export function validateProjectConfig(raw) {
  const errors = [];
  exactObject(raw, PROJECT_FIELDS, "project", errors);
  if (!isObject(raw)) return { valid: false, errors, project: null };

  if (raw.schemaVersion !== AUTOPILOT_PROJECT_SCHEMA) {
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

  const protectedPaths = uniqueStringList(raw.protectedPaths, "project.protectedPaths", errors, {
    paths: true,
  });
  const requiredProtectedPaths = [
    ".git",
    ".autopilot",
    ".gitignore",
    "autopilot",
    "docs/autopilot.md",
    "package.json",
    "package-lock.json",
    "scripts/autopilot.mjs",
    "scripts/check.mjs",
    "src/autopilot-spec.js",
    "src/autopilot.js",
    "src/autopilot-runtime.js",
    "tests/autopilot-cli.test.mjs",
    "tests/autopilot-runtime.test.mjs",
    "AGENTS.md",
  ];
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
  const checks = uniqueStringList(raw.checks, "project.checks", errors, { maximumLength: 64 });
  for (let index = 0; index < checks.length; index += 1) {
    if (!CHECK_ID_PATTERN.test(checks[index]) || !FIXED_CHECK_IDS.includes(checks[index])) {
      errors.push(issue("invalid-check-id", `project.checks[${index}]`, "check ID format is invalid"));
    }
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
      protectedPaths,
      requiredStopConditions,
      checks,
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
      if (!CHECK_ID_PATTERN.test(checks[index]) || !project.checks.includes(checks[index])) {
        errors.push(issue("unknown-check", `task.${name}[${index}]`, "task references an unknown check ID"));
      }
    }
  }

  exactObject(raw.budget, LIMIT_FIELDS, "task.budget", errors);
  const budget = {};
  for (const field of LIMIT_FIELDS) {
    budget[field] = positiveInteger(
      raw.budget?.[field],
      `task.budget.${field}`,
      errors,
      project.hardLimits[field],
    );
  }

  exactObject(raw.authority, AUTHORITY_FIELDS, "task.authority", errors);
  const authority = {};
  const requiredAuthority = { write: true, commit: false, push: false, release: false, network: false };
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
  if (raw.requiresChanges === true && budget.maxVerificationAttempts < 2) {
    errors.push(issue(
      "insufficient-repair-budget",
      "task.budget.maxVerificationAttempts",
      "tasks requiring changes must reserve at least two verification attempts",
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
    runtimeDirectory: project.runtimeDirectory,
    hardLimits: project.hardLimits,
    protectedPaths: project.protectedPaths,
    requiredStopConditions: project.requiredStopConditions,
    checks: project.checks,
  };
}
