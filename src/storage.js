const PREFIX = "system-design-workbench:v1";

function storageAvailable() {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
}

export function saveDesign(design) {
  if (!storageAvailable()) return false;
  try {
    localStorage.setItem(`${PREFIX}:${design.scenarioId}`, JSON.stringify(design));
    localStorage.setItem(`${PREFIX}:last-scenario`, design.scenarioId);
    return true;
  } catch {
    return false;
  }
}

export function loadDesign(scenarioId) {
  if (!storageAvailable()) return null;
  try {
    const value = localStorage.getItem(`${PREFIX}:${scenarioId}`);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

export function loadLastScenario() {
  if (!storageAvailable()) return null;
  try {
    return localStorage.getItem(`${PREFIX}:last-scenario`);
  } catch {
    return null;
  }
}

export function clearDesign(scenarioId) {
  if (!storageAvailable()) return false;
  try {
    localStorage.removeItem(`${PREFIX}:${scenarioId}`);
    return true;
  } catch {
    return false;
  }
}
