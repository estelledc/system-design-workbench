#!/usr/bin/env node

import {
  AutopilotError,
  errorResult,
  inspectResult,
  loadAutopilotTask,
  preflightResult,
} from "../src/autopilot.js";
import {
  claimTask,
  closeTask,
  exportClosedEvidence,
  parkTask,
  reviewRecordTask,
  reviewRejectTask,
  statusTask,
  verifyExportedEvidence,
  verifyTask,
} from "../src/autopilot-runtime.js";

const OPERATIONS = new Set([
  "inspect",
  "preflight",
  "claim",
  "verify",
  "review-reject",
  "review-record",
  "status",
  "close",
  "park",
  "export-closed",
  "verify-export",
]);

function parseArguments(argv) {
  const [operation, taskId, ...rest] = argv;
  if (!OPERATIONS.has(operation)) {
    throw new AutopilotError("usage-error", "operation is not supported", { usage: true });
  }
  if (!taskId || taskId.startsWith("--")) {
    throw new AutopilotError("usage-error", "a task id is required", { usage: true });
  }
  if (!/^SDW-AUTO-[0-9]{3,}$/.test(taskId)) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }

  const allowed = operation === "preflight"
    ? new Set(["--root", "--output", "--force"])
    : operation === "park"
      ? new Set(["--root", "--reason"])
      : operation === "review-record"
        ? new Set(["--root", "--input"])
      : operation === "export-closed"
        ? new Set(["--root", "--run", "--output"])
        : operation === "verify-export"
          ? new Set(["--input"])
          : new Set(["--root"]);
  const values = new Map();
  let force = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag.startsWith("--") || !allowed.has(flag)) {
      throw new AutopilotError("unknown-option", "an unsupported option was provided", { usage: true });
    }
    if (flag === "--force") {
      if (force) throw new AutopilotError("duplicate-option", "an option was provided more than once", { usage: true });
      force = true;
      continue;
    }
    if (values.has(flag)) {
      throw new AutopilotError("duplicate-option", "an option was provided more than once", { usage: true });
    }
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) {
      throw new AutopilotError("missing-option-value", "an option value is missing", { usage: true });
    }
    values.set(flag, value);
    index += 1;
  }
  if (operation === "preflight" && !values.has("--output")) {
    throw new AutopilotError("missing-output", "preflight requires --output", { usage: true });
  }
  if (operation === "park" && !values.has("--reason")) {
    throw new AutopilotError("missing-reason", "park requires --reason", { usage: true });
  }
  if (operation === "review-record") {
    for (const [flag, code] of [["--root", "missing-root"], ["--input", "missing-input"]]) {
      if (!values.has(flag)) {
        throw new AutopilotError(code, `review-record requires ${flag}`, { usage: true });
      }
    }
  }
  if (operation === "export-closed") {
    for (const [flag, code] of [
      ["--root", "missing-root"],
      ["--run", "missing-run"],
      ["--output", "missing-output"],
    ]) {
      if (!values.has(flag)) {
        throw new AutopilotError(code, `export-closed requires ${flag}`, { usage: true });
      }
    }
  }
  if (operation === "verify-export" && !values.has("--input")) {
    throw new AutopilotError("missing-input", "verify-export requires --input", { usage: true });
  }
  return {
    operation,
    taskId,
    root: values.get("--root") ?? process.cwd(),
    output: values.get("--output"),
    run: values.get("--run"),
    input: values.get("--input"),
    reason: values.get("--reason"),
    force,
  };
}

let operation = new Set(["export-closed", "verify-export"]).has(process.argv[2])
  ? process.argv[2]
  : "unknown";
try {
  const options = parseArguments(process.argv.slice(2));
  operation = options.operation;
  let result;
  if (operation === "inspect" || operation === "preflight") {
    const loaded = await loadAutopilotTask(options.root, options.taskId);
    result = operation === "inspect"
      ? inspectResult(loaded)
      : await preflightResult(loaded, options.output, options.force);
  } else if (operation === "claim") {
    result = await claimTask(options.root, options.taskId);
  } else if (operation === "verify") {
    result = await verifyTask(options.root, options.taskId);
  } else if (operation === "review-reject") {
    result = await reviewRejectTask(options.root, options.taskId);
  } else if (operation === "review-record") {
    result = await reviewRecordTask(options.root, options.taskId, options.input);
  } else if (operation === "status") {
    result = await statusTask(options.root, options.taskId);
  } else if (operation === "close") {
    result = await closeTask(options.root, options.taskId);
  } else if (operation === "park") {
    result = await parkTask(options.root, options.taskId, options.reason);
  } else if (operation === "export-closed") {
    result = await exportClosedEvidence(options.root, options.taskId, options.run, options.output);
  } else {
    result = await verifyExportedEvidence(options.taskId, options.input);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  const result = errorResult(error, operation);
  if (new Set(["export-closed", "verify-export"]).has(operation)) result.operation = operation;
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = error instanceof AutopilotError && error.usage ? 2 : 1;
}
