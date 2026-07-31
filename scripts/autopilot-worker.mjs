#!/usr/bin/env node

import { AutopilotError, errorResult } from "../src/autopilot.js";
import {
  advanceBoundPatch,
  applyBoundPatch,
  prepareBoundPatch,
  produceCodexPatch,
} from "../src/autopilot-executor.js";

function parse(argv) {
  const [operation, taskId, ...rest] = argv;
  if (!new Set(["apply-patch", "advance", "prepare", "produce-codex"]).has(operation)) {
    throw new AutopilotError("usage-error", "operation is not supported", { usage: true });
  }
  if (!/^SDW-AUTO-[0-9]{3,}$/.test(taskId ?? "")) {
    throw new AutopilotError("invalid-task-id", "task id must match SDW-AUTO-NNN", { usage: true });
  }
  const values = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const allowed = operation === "produce-codex"
      ? new Set(["--root"])
      : new Set(["--root", "--patch"]);
    if (!allowed.has(flag)) {
      throw new AutopilotError("unknown-option", "an unsupported option was provided", { usage: true });
    }
    if (values.has(flag)) throw new AutopilotError("duplicate-option", "an option was repeated", { usage: true });
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) {
      throw new AutopilotError("missing-option-value", "an option value is missing", { usage: true });
    }
    values.set(flag, value);
  }
  if (new Set(["apply-patch", "prepare"]).has(operation) && !values.has("--patch")) {
    throw new AutopilotError("missing-patch", `${operation} requires --patch`, { usage: true });
  }
  if (values.has("--patch") && /^[a-z][a-z0-9+.-]*:\/\//i.test(values.get("--patch"))) {
    throw new AutopilotError("invalid-patch-path", "--patch must be a local filesystem path", { usage: true });
  }
  return {
    operation,
    taskId,
    root: values.get("--root") ?? process.cwd(),
    patch: values.get("--patch"),
  };
}

let operation = "unknown";
try {
  const options = parse(process.argv.slice(2));
  operation = options.operation;
  const result = operation === "advance"
    ? await advanceBoundPatch(options.root, options.taskId, options.patch)
    : operation === "prepare"
      ? await prepareBoundPatch(options.root, options.taskId, options.patch)
      : operation === "produce-codex"
        ? await produceCodexPatch(options.root, options.taskId)
        : await applyBoundPatch(options.root, options.taskId, options.patch);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify(errorResult(error, operation))}\n`);
  process.exitCode = error instanceof AutopilotError && error.usage ? 2 : 1;
}
