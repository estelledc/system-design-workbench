import {
  advanceBoundPatchTask,
  AUTOPILOT_EXECUTOR_ID,
  executeBoundPatchTask,
  prepareBoundPatchTask,
} from "./autopilot-runtime.js";

export { AUTOPILOT_EXECUTOR_ID };

export function applyBoundPatch(root, taskId, patchPath) {
  return executeBoundPatchTask(root, taskId, patchPath);
}

export function advanceBoundPatch(root, taskId, patchPath, hooks = {}) {
  return advanceBoundPatchTask(root, taskId, patchPath, hooks);
}

export function prepareBoundPatch(root, taskId, patchPath, hooks = {}) {
  return prepareBoundPatchTask(root, taskId, patchPath, hooks);
}
