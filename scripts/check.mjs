import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { VERSION } from "../src/version.js";
import { parseJsonWithUniqueKeys } from "../src/autopilot-spec.js";

const roots = ["src", "bin", "scripts", "tests"];
const files = [];
const jsonFiles = [
  "package.json",
  "package-lock.json",
  "autopilot/project.json",
  "autopilot/controller-source.json",
  "autopilot/task.schema.json",
];

function collect(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) collect(child);
    else if ([".js", ".mjs"].includes(extname(entry.name))) files.push(child);
  }
}

for (const root of roots) collect(root);
for (const directory of ["autopilot/tasks", "examples"]) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && extname(entry.name) === ".json") jsonFiles.push(join(directory, entry.name));
  }
}
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const manifestCheck = spawnSync(process.execPath, [
  "scripts/controller-source-manifest.mjs",
  "--check",
], { stdio: "inherit" });
if (manifestCheck.status !== 0) process.exit(manifestCheck.status ?? 1);

const parsedJson = new Map();
for (const file of jsonFiles.sort()) {
  parsedJson.set(file, parseJsonWithUniqueKeys(readFileSync(file, "utf8")));
}
const packageJson = parsedJson.get("package.json");
const packageLock = parsedJson.get("package-lock.json");
if (packageJson.version !== VERSION || packageLock.version !== VERSION) {
  throw new Error(`version drift: source=${VERSION} package=${packageJson.version} lock=${packageLock.version}`);
}
if (packageJson.bin?.sdw !== "./bin/sdw.mjs") throw new Error("package bin.sdw contract is missing");
if (!packageJson.files?.includes("tests/")) throw new Error("package files must include fixed-check tests");

for (const args of [
  ["--test"],
  ["bin/sdw.mjs", "--version"],
  ["bin/sdw.mjs", "schema", "transform"],
  ["bin/sdw.mjs", "validate", "examples/url-shortener.json"],
  ["scripts/autopilot.mjs", "inspect", "SDW-AUTO-001", "--root", "."],
  ["scripts/autopilot-transaction.mjs", "status", "--root", "."],
  ["scripts/autopilot-transaction.mjs", "unknown"],
  ["scripts/autopilot-worker.mjs", "unknown", "SDW-AUTO-001"],
]) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  const expected = args.includes("unknown") ? 2 : 0;
  if (result.status !== expected) process.exit(result.status ?? 1);
}

const output = mkdtempSync(join(tmpdir(), "sdw-check-"));
try {
  const result = spawnSync(process.execPath, [
    "bin/sdw.mjs",
    "transform",
    "examples/reading-bundle.json",
    "--root",
    ".",
    "--output",
    output,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status ?? 1);
  }
  const envelope = JSON.parse(result.stdout);
  if (!envelope.ok || envelope.toolVersion !== VERSION) throw new Error("transform envelope failed");
  for (const name of ["bundle.json", "report.md", "report.html", "receipt.json"]) {
    if (!existsSync(join(output, name))) throw new Error(`transform output missing: ${name}`);
  }
} finally {
  rmSync(output, { force: true, recursive: true });
}

console.log(`check passed: ${files.length} source files`);
