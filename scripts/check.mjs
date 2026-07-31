import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { VERSION } from "../src/version.js";

const roots = ["src", "bin", "scripts", "tests"];
const files = [];

function collect(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) collect(child);
    else if ([".js", ".mjs"].includes(extname(entry.name))) files.push(child);
  }
}

for (const root of roots) collect(root);
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
if (packageJson.version !== VERSION || packageLock.version !== VERSION) {
  throw new Error(`version drift: source=${VERSION} package=${packageJson.version} lock=${packageLock.version}`);
}
if (packageJson.bin?.sdw !== "./bin/sdw.mjs") throw new Error("package bin.sdw contract is missing");

for (const args of [
  ["--test"],
  ["bin/sdw.mjs", "--version"],
  ["bin/sdw.mjs", "schema", "transform"],
  ["bin/sdw.mjs", "validate", "examples/url-shortener.json"],
  ["scripts/autopilot.mjs", "inspect", "SDW-AUTO-001", "--root", "."],
]) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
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
