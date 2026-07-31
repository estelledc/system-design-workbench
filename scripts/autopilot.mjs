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
  parkTask,
  reviewRejectTask,
  statusTask,
  verifyTask,
} from "../src/autopilot-runtime.js";

const OPERATIONS = new Set([
  "inspect",
  "preflight",
  "claim",
  "verify",
  "review-reject",
  "status",
  "close",
  "park",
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
  return {
    operation,
    taskId,
    root: values.get("--root") ?? process.cwd(),
    output: values.get("--output"),
    reason: values.get("--reason"),
    force,
  };
}

let operation = "unknown";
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
  } else if (operation === "status") {
    result = await statusTask(options.root, options.taskId);
  } else if (operation === "close") {
    result = await closeTask(options.root, options.taskId);
  } else {
    result = await parkTask(options.root, options.taskId, options.reason);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify(errorResult(error, operation))}\n`);
  process.exitCode = error instanceof AutopilotError && error.usage ? 2 : 1;
}
