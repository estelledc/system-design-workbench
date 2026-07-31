#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalSha256, parseJsonWithUniqueKeys } from "../src/autopilot-spec.js";
import { VERSION } from "../src/version.js";

const MANIFEST_SCHEMA = "system-design-workbench.autopilot-controller-source-manifest.v1";
const PROJECT_SCHEMA_V2 = "system-design-workbench.autopilot-project.v2";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SOURCE_FILES = 32;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_TOTAL_SOURCE_BYTES = 2 * 1024 * 1024;
const SOURCE_PATHS = [
  "package.json",
  "scripts/autopilot.mjs",
  "scripts/autopilot-transaction.mjs",
  "scripts/autopilot-worker.mjs",
  "src/autopilot-delivery.js",
  "src/autopilot-codex-producer.js",
  "src/autopilot-executor.js",
  "src/autopilot-runtime.js",
  "src/autopilot-spec.js",
  "src/autopilot-transaction.js",
  "src/autopilot.js",
  "src/version.js",
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "autopilot/controller-source.json");
const projectPath = join(root, "autopilot/project.json");

function readOrdinarySource(portablePath) {
  const path = join(root, portablePath);
  const details = lstatSync(path);
  if (!details.isFile() || details.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error(`controller source must be an ordinary canonical file: ${portablePath}`);
  }
  const bytes = readFileSync(path);
  if (bytes.length > MAX_SOURCE_BYTES) {
    throw new Error(`controller source exceeds 512 KiB: ${portablePath}`);
  }
  return { path: portablePath, bytes: bytes.length, sha256: sha256(bytes) };
}

function buildManifest() {
  if (SOURCE_PATHS.length > MAX_SOURCE_FILES) throw new Error("controller source set exceeds 32 files");
  const sources = [...SOURCE_PATHS].sort((left, right) => left.localeCompare(right)).map(readOrdinarySource);
  const totalBytes = sources.reduce((sum, source) => sum + source.bytes, 0);
  if (totalBytes > MAX_TOTAL_SOURCE_BYTES) throw new Error("controller source set exceeds 2 MiB");
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA,
    toolVersion: VERSION,
    sourceSetSha256: canonicalSha256(sources),
    sources,
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("controller source manifest exceeds 64 KiB");
  return { manifest, bytes };
}

function expectedPin(manifest, bytes) {
  return {
    toolVersion: VERSION,
    manifestSha256: sha256(bytes),
    sourceSetSha256: manifest.sourceSetSha256,
  };
}

function readProject() {
  return parseJsonWithUniqueKeys(readFileSync(projectPath, "utf8"));
}

const [mode, ...extra] = process.argv.slice(2);
if (!new Set(["--write", "--check"]).has(mode) || extra.length !== 0) {
  process.stderr.write("usage: controller-source-manifest.mjs --write|--check\n");
  process.exit(2);
}

const expected = buildManifest();
const pin = expectedPin(expected.manifest, expected.bytes);
if (mode === "--write") {
  const project = readProject();
  if (project.schemaVersion !== PROJECT_SCHEMA_V2) {
    throw new Error("controller source pin can only be written to project v2");
  }
  writeFileSync(manifestPath, expected.bytes, { mode: 0o644 });
  project.controllerSourceManifest = pin;
  writeFileSync(projectPath, `${JSON.stringify(project, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ok: true, operation: "write", ...pin })}\n`);
} else {
  const actualManifest = readFileSync(manifestPath);
  if (!actualManifest.equals(expected.bytes)) throw new Error("controller source manifest is stale");
  const project = readProject();
  if (project.schemaVersion !== PROJECT_SCHEMA_V2
    || canonicalSha256(project.controllerSourceManifest) !== canonicalSha256(pin)) {
    throw new Error("project controller source pin is stale");
  }
  process.stdout.write(`${JSON.stringify({ ok: true, operation: "check", ...pin })}\n`);
}
