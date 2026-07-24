import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/sdw.mjs", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sdw-cli-"));
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs/a.md"), "# 文档 A\n\n入口摘要。\n\n## 机制\n\n确定性处理。\n");
  await writeFile(join(root, "docs/b.md"), "# 文档 B\n\n验证证据。\n");
  const manifest = {
    schemaVersion: 1,
    title: "CLI 阅读包",
    documents: [
      { id: "a", path: "docs/a.md", role: "architecture" },
      { id: "b", path: "docs/b.md", role: "evidence" },
    ],
  };
  const manifestPath = join(root, "manifest.json");
  const output = join(root, "output");
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { root, manifestPath, output };
}

test("version and transform schema are machine readable", () => {
  const version = run(["version"]);
  assert.equal(version.status, 0, version.stderr);
  assert.deepEqual(JSON.parse(version.stdout), {
    name: "system-design-workbench",
    version: "1.0.0",
  });
  const schema = run(["schema", "transform"]);
  assert.equal(schema.status, 0, schema.stderr);
  assert.equal(JSON.parse(schema.stdout).protocol, "system-design-workbench.document-manifest.v1");
});

test("transform writes a deterministic four-file reading package", async () => {
  const { root, manifestPath, output } = await fixture();
  const result = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.stats.documentCount, 2);
  assert.deepEqual(envelope.outputs.map((item) => item.path), ["bundle.json", "report.md", "report.html"]);
  for (const name of ["bundle.json", "report.md", "report.html", "receipt.json"]) {
    assert.equal(existsSync(join(output, name)), true, name);
  }
  const receipt = JSON.parse(readFileSync(join(output, "receipt.json"), "utf8"));
  assert.equal(receipt.schemaVersion, "system-design-workbench.transform-receipt.v1");
  assert.equal(receipt.sources.length, 2);
  assert.doesNotMatch(result.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("transform refuses overwrite unless the agent explicitly passes force", async () => {
  const { root, manifestPath, output } = await fixture();
  assert.equal(run(["transform", manifestPath, "--root", root, "--output", output]).status, 0);
  const blocked = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(blocked.status, 1);
  const error = JSON.parse(blocked.stdout);
  assert.equal(error.ok, false);
  assert.match(error.error.message, /--force/);
  const forced = run(["transform", manifestPath, "--root", root, "--output", output, "--force"]);
  assert.equal(forced.status, 0, forced.stdout);
});

test("transform returns one JSON error envelope for invalid input", async () => {
  const { root, manifestPath, output } = await fixture();
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.documents[0].path = "../outside.md";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const result = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "transform-failed");
  assert.match(envelope.error.message, /清单不合法/);
});

test("transform failures do not expose machine absolute paths", async () => {
  const { root, manifestPath, output } = await fixture();
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.documents[0].path = "docs/missing.md";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const result = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(JSON.parse(result.stdout).error.message, /docs\/missing\.md/);
});
