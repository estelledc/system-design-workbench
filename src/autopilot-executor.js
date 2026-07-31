import {
  advanceBoundPatchTask,
  AUTOPILOT_EXECUTOR_ID,
  executeBoundPatchTask,
} from "./autopilot-runtime.js";

export { AUTOPILOT_EXECUTOR_ID };

export function applyBoundPatch(root, taskId, patchPath) {
  return executeBoundPatchTask(root, taskId, patchPath);
}

export function advanceBoundPatch(root, taskId, patchPath, hooks = {}) {
  return advanceBoundPatchTask(root, taskId, patchPath, hooks);
}
