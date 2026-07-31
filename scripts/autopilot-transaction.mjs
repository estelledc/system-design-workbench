#!/usr/bin/env node

import { AutopilotError, errorResult } from "../src/autopilot.js";
import {
  recordAutopilotCandidateDecision,
  resumeAutopilotTransaction,
  startAutopilotTransaction,
  statusAutopilotTransaction,
  verifyAutopilotTransactionEvidence,
} from "../src/autopilot-transaction.js";
import {
  recordAutopilotDelivery,
  verifyAutopilotDeliveryEvidence,
} from "../src/autopilot-delivery.js";

const OPERATIONS = new Set([
  "start",
  "status",
  "decide",
  "resume",
  "verify-export",
  "record-delivery",
  "verify-delivery",
]);

function parse(argv) {
  const [operation, ...rest] = argv;
  if (!OPERATIONS.has(operation)) {
    throw new AutopilotError("usage-error", "transaction operation is not supported", { usage: true });
  }
  let taskId = null;
  let index = 0;
  if (new Set(["start", "verify-export", "record-delivery", "verify-delivery"]).has(operation)) {
    taskId = rest[index];
    index += 1;
    if (!/^SDW-AUTO-[0-9]{3,}$/u.test(taskId ?? "")) {
      throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
    }
  }
  const allowed = operation === "record-delivery"
    ? new Set(["--root", "--input", "--remote", "--branch", "--output"])
    : operation === "verify-delivery"
      ? new Set(["--input"])
      : operation === "decide"
    ? new Set(["--root", "--input"])
    : operation === "verify-export"
      ? new Set(["--input"])
      : operation === "resume"
        ? new Set(["--root", "--evidence-output"])
        : new Set(["--root"]);
  const values = new Map();
  while (index < rest.length) {
    const flag = rest[index];
    if (!allowed.has(flag)) {
      throw new AutopilotError("unknown-option", "an unsupported transaction option was provided", { usage: true });
    }
    if (values.has(flag)) {
      throw new AutopilotError("duplicate-option", "a transaction option was repeated", { usage: true });
    }
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) {
      throw new AutopilotError("missing-option-value", "a transaction option value is missing", { usage: true });
    }
    values.set(flag, value);
    index += 2;
  }
  if (operation === "start" && !values.has("--root")) {
    throw new AutopilotError("missing-root", "start requires --root", { usage: true });
  }
  if (operation === "decide" && !values.has("--input")) {
    throw new AutopilotError("missing-input", "decide requires --input", { usage: true });
  }
  if (operation === "verify-export" && !values.has("--input")) {
    throw new AutopilotError("missing-input", "verify-export requires --input", { usage: true });
  }
  if (operation === "record-delivery") {
    for (const [flag, code] of [
      ["--root", "missing-root"],
      ["--input", "missing-input"],
      ["--remote", "missing-remote"],
      ["--branch", "missing-branch"],
      ["--output", "missing-output"],
    ]) {
      if (!values.has(flag)) {
        throw new AutopilotError(code, `record-delivery requires ${flag}`, { usage: true });
      }
    }
  }
  if (operation === "verify-delivery" && !values.has("--input")) {
    throw new AutopilotError("missing-input", "verify-delivery requires --input", { usage: true });
  }
  return {
    operation,
    taskId,
    root: values.get("--root") ?? process.cwd(),
    input: values.get("--input"),
    evidenceOutput: values.get("--evidence-output"),
    remote: values.get("--remote"),
    branch: values.get("--branch"),
    output: values.get("--output"),
  };
}

let operation = "unknown";
try {
  const options = parse(process.argv.slice(2));
  operation = options.operation;
  const output = operation === "record-delivery"
    ? await recordAutopilotDelivery(
      options.root,
      options.taskId,
      options.input,
      options.remote,
      options.branch,
      options.output,
    )
    : operation === "verify-delivery"
      ? await verifyAutopilotDeliveryEvidence(options.input, options.taskId)
      : operation === "start"
    ? await startAutopilotTransaction(options.root, options.taskId)
    : operation === "status"
      ? await statusAutopilotTransaction(options.root)
      : operation === "decide"
        ? await recordAutopilotCandidateDecision(options.root, options.input)
        : operation === "resume"
          ? await resumeAutopilotTransaction(options.root, options.evidenceOutput)
          : await verifyAutopilotTransactionEvidence(options.input, options.taskId);
  process.stdout.write(`${JSON.stringify(output)}\n`);
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  const output = errorResult(error, operation);
  if (new Set(["record-delivery", "verify-delivery"]).has(operation)) output.operation = operation;
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = error instanceof AutopilotError && error.usage ? 2 : 1;
}
