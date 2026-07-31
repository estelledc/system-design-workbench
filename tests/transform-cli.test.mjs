import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readBoundedFileHandle } from "../src/transform.js";

const cli = fileURLToPath(new URL("../bin/sdw.mjs", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

const validateSchemaVersion = "system-design-workbench.validate-result.v1";

function assertValidateFailure(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const envelope = JSON.parse(result.stdout);
  assert.deepEqual(envelope, {
    schemaVersion: validateSchemaVersion,
    toolVersion: "1.0.0",
    ok: false,
    error: {
      code: "validate-failed",
      message: envelope.error.message,
    },
  });
  assert.ok(envelope.error.message.length > 0 && envelope.error.message.length <= 100);
  return envelope;
}

test("validate JSON mode has exact success envelope and preserves default output", () => {
  const design = resolve("examples/url-shortener.json");
  const human = run(["validate", design]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout, "valid schema=v1 nodes=5 edges=4\n");

  for (const args of [["validate", design, "--json"], ["validate", "--json", design]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      schemaVersion: validateSchemaVersion,
      toolVersion: "1.0.0",
      ok: true,
      designSchemaVersion: 1,
      nodeCount: 5,
      edgeCount: 4,
    });
  }
});

test("bare validate keeps complete usage contract", () => {
  const bare = run(["validate"]);
  const unknown = run([]);
  assert.equal(bare.status, 2);
  assert.equal(bare.stdout, "");
  assert.equal(bare.stderr, unknown.stderr);
  assert.match(bare.stderr, /^System Design Workbench 1\.0\.0\n/);
});

test("validate JSON mode rejects malformed arguments with bounded envelopes", () => {
  const design = resolve("examples/url-shortener.json");
  const dynamic = resolve("missing-secret-design.json");
  const cases = [
    ["validate", "--json"],
    ["validate", "--json", "stray"],
    ["validate", "--json", "--unknown"],
    ["validate", design, "--json", "--json"],
    ["validate", design, "--json", "stray"],
    ["validate", design, "--json", `--unknown=${dynamic}`],
  ];
  for (const args of cases) {
    const result = run(args);
    const envelope = assertValidateFailure(result);
    assert.doesNotMatch(envelope.error.message, /stray|unknown|missing-secret/);
    assert.equal(result.stdout.includes(dynamic), false);
  }
});

test("validate JSON failures never expose POSIX or Windows path forms", () => {
  const paths = [
    resolve("missing-private-design.json"),
    "C:\\Users\\private\\design.json",
    "\\\\server\\share\\private\\design.json",
    "\\private\\design.json",
    "\\",
    "\\\\?\\C:\\private\\design.json",
    "\\\\.\\PhysicalDrive0",
  ];
  for (const path of paths) {
    const envelope = assertValidateFailure(run(["validate", "--json", path]));
    assert.equal(envelope.error.message.includes(path), false, path);
  }
});

test("validate JSON mode bounds parser, schema, and semantic failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-validate-"));
  const invalidJson = join(root, "invalid.json");
  const invalidDesign = join(root, "invalid-design.json");
  const unknownScenario = join(root, "unknown-scenario.json");
  await writeFile(invalidJson, "{");
  await writeFile(invalidDesign, "{}");
  const design = JSON.parse(readFileSync(resolve("examples/url-shortener.json"), "utf8"));
  design.scenarioId = "unknown-private-scenario";
  await writeFile(unknownScenario, JSON.stringify(design));

  for (const path of [invalidJson, invalidDesign, unknownScenario]) {
    const envelope = assertValidateFailure(run(["validate", path, "--json"]));
    assert.equal(envelope.error.message.includes(root), false);
    assert.equal(envelope.error.message.includes("unknown-private-scenario"), false);
  }
  const human = run(["validate", unknownScenario]);
  assert.equal(human.status, 1);
  assert.match(human.stderr, /未知场景/);
});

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

function fakeStats(size, overrides = {}) {
  return {
    dev: 1n,
    ino: 2n,
    mode: 0o100644n,
    size: BigInt(size),
    mtimeNs: 3n,
    ctimeNs: 4n,
    isFile: () => true,
    ...overrides,
  };
}

function fakeFileHandle(payload, states, chunkSize = payload.length) {
  let position = 0;
  let statIndex = 0;
  return {
    async stat(options) {
      assert.deepEqual(options, { bigint: true });
      const state = states[Math.min(statIndex, states.length - 1)];
      statIndex += 1;
      return state;
    },
    async read(buffer, offset, length, positionArgument) {
      assert.equal(positionArgument, null);
      const bytesRead = Math.min(length, chunkSize, payload.length - position);
      if (bytesRead > 0) payload.copy(buffer, offset, position, position + bytesRead);
      position += bytesRead;
      return { buffer, bytesRead };
    },
  };
}

test("bounded FileHandle read cannot trust a stale small stat", async () => {
  const limit = 16;
  const payload = Buffer.alloc(limit + 1, "a");
  const staleSmallState = fakeStats(6);
  await assert.rejects(
    readBoundedFileHandle(
      fakeFileHandle(payload, [staleSmallState]),
      limit,
      "document stale.md",
    ),
    /超过 16 字节上限/,
  );
});

test("bounded FileHandle read derives content, bytes and hash from one stable buffer", async () => {
  const payload = Buffer.from("你好, SDW\n", "utf8");
  const stable = fakeStats(payload.length);
  const result = await readBoundedFileHandle(
    fakeFileHandle(payload, [stable, stable], 2),
    64,
    "document stable.md",
  );
  assert.equal(result.content, payload.toString("utf8"));
  assert.equal(result.bytes, payload.length);
  assert.equal(result.sha256, createHash("sha256").update(payload).digest("hex"));

  const changed = fakeStats(payload.length, { ctimeNs: stable.ctimeNs + 1n });
  await assert.rejects(
    readBoundedFileHandle(
      fakeFileHandle(payload, [stable, changed], 3),
      64,
      "manifest",
    ),
    /在读取期间发生变化/,
  );
});

test("version and schemas are machine readable without changing transform schema", () => {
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

test("plan schema locks the existing successful result contract", () => {
  const result = run(["schema", "plan"]);
  assert.equal(result.status, 0, result.stderr);
  const schema = JSON.parse(result.stdout);
  assert.equal(schema.$id, "system-design-workbench.plan-result.v1");
  assert.equal(schema.properties.outputDirectory.type, "string");
  assert.equal(schema.properties.outputDirectory.minLength, undefined);
  assert.equal(schema.properties.sources.minItems, 1);
  assert.equal(
    schema.properties.sources.items.properties.id.pattern,
    "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$",
  );
  assert.equal(schema.properties.stats.properties.readingMinutes.minimum, 1);
  assert.deepEqual(
    schema.properties.plannedOutputs.prefixItems.map(({ const: name }) => name),
    ["bundle.json", "report.md", "report.html", "receipt.json"],
  );
  assert.equal(schema.properties.plannedOutputs.minItems, 4);
  assert.equal(schema.properties.plannedOutputs.maxItems, 4);
  assert.equal(schema.properties.plannedOutputs.items, false);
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

test("plan validates all inputs and reports a complete zero-write observation", async () => {
  const { root, manifestPath } = await fixture();
  const output = join(root, "missing-parent", "nested", "output");
  const result = run(["plan", manifestPath, "--root", root, "--output", output]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const envelope = JSON.parse(result.stdout);
  assert.deepEqual(
    {
      schemaVersion: envelope.schemaVersion,
      toolVersion: envelope.toolVersion,
      ok: envelope.ok,
      inputValidation: envelope.inputValidation,
      destinationInspected: envelope.destinationInspected,
      observationScope: envelope.observationScope,
      writesPerformed: envelope.writesPerformed,
      receiptWritten: envelope.receiptWritten,
      outputDirectory: envelope.outputDirectory,
      wouldOverwrite: envelope.wouldOverwrite,
    },
    {
      schemaVersion: "system-design-workbench.plan-result.v1",
      toolVersion: "1.0.0",
      ok: true,
      inputValidation: "passed",
      destinationInspected: true,
      observationScope: "single-destination-observation",
      writesPerformed: false,
      receiptWritten: false,
      outputDirectory: "output",
      wouldOverwrite: false,
    },
  );
  assert.equal(envelope.stats.documentCount, 2);
  assert.deepEqual(envelope.plannedOutputs, [
    "bundle.json",
    "report.md",
    "report.html",
    "receipt.json",
  ]);
  assert.deepEqual(envelope.collisions, []);
  assert.deepEqual(envelope.sources.map(({ id, path }) => ({ id, path })), [
    { id: "a", path: "docs/a.md" },
    { id: "b", path: "docs/b.md" },
  ]);
  for (const source of envelope.sources) {
    const bytes = readFileSync(join(root, source.path));
    assert.equal(source.bytes, bytes.length);
    assert.equal(source.sha256, createHash("sha256").update(bytes).digest("hex"));
  }
  assert.equal(existsSync(join(root, "missing-parent")), false);
  assert.doesNotMatch(result.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("plan accepts a filesystem-root output as a read-only empty directory label", async () => {
  const { root, manifestPath } = await fixture();
  const filesystemRoot = parse(root).root;
  const result = run([
    "plan",
    manifestPath,
    "--root",
    root,
    "--output",
    filesystemRoot,
    "--force",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.outputDirectory, "");
  assert.equal(envelope.writesPerformed, false);
  assert.equal(envelope.receiptWritten, false);
});

test("plan and transform share manifest and source validation without creating output", async () => {
  for (const invalid of ["manifest", "source"]) {
    const { root, manifestPath, output } = await fixture();
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (invalid === "manifest") manifest.documents[0].path = "../outside.md";
    else manifest.documents[0].path = "docs/missing.md";
    await writeFile(manifestPath, JSON.stringify(manifest));

    const plan = run(["plan", manifestPath, "--root", root, "--output", output]);
    const transform = run(["transform", manifestPath, "--root", root, "--output", output]);
    assert.equal(plan.status, 1);
    assert.equal(transform.status, 1);
    const planError = JSON.parse(plan.stdout);
    const transformError = JSON.parse(transform.stdout);
    assert.equal(planError.error.code, "plan-failed");
    assert.equal(planError.error.message, transformError.error.message);
    assert.equal(existsSync(output), false);
    assert.doesNotMatch(plan.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("plan blocks known collisions by default and force only reports them", async () => {
  const { root, manifestPath, output } = await fixture();
  await mkdir(output);
  const existing = Buffer.from("user-owned bytes\n");
  await writeFile(join(output, "report.md"), existing);

  const blocked = run(["plan", manifestPath, "--root", root, "--output", output]);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).error.code, "plan-failed");
  assert.deepEqual(readFileSync(join(output, "report.md")), existing);

  const forced = run(["plan", manifestPath, "--root", root, "--output", output, "--force"]);
  assert.equal(forced.status, 0, forced.stdout);
  const envelope = JSON.parse(forced.stdout);
  assert.deepEqual(envelope.collisions, ["report.md"]);
  assert.equal(envelope.wouldOverwrite, true);
  assert.equal(envelope.writesPerformed, false);
  assert.equal(envelope.receiptWritten, false);
  assert.deepEqual(readFileSync(join(output, "report.md")), existing);
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("destination inspection rejects file, dangling root, and dangling ancestor", async () => {
  const { root, manifestPath } = await fixture();
  const outputFile = join(root, "output-file");
  await writeFile(outputFile, "keep\n");
  const fileResult = run(["plan", manifestPath, "--root", root, "--output", outputFile]);
  assert.equal(fileResult.status, 1);
  assert.match(JSON.parse(fileResult.stdout).error.message, /不是目录/);
  assert.equal(readFileSync(outputFile, "utf8"), "keep\n");

  const danglingRoot = join(root, "dangling-root");
  await symlink(join(root, "missing-target"), danglingRoot);
  for (const [command, extra] of [
    ["plan", []],
    ["plan", ["--force"]],
    ["transform", []],
    ["transform", ["--force"]],
  ]) {
    const result = run([
      command,
      manifestPath,
      "--root",
      root,
      "--output",
      danglingRoot,
      ...extra,
    ]);
    assert.equal(result.status, 1, `${command} ${extra.join(" ")}: ${result.stdout}`);
    assert.match(JSON.parse(result.stdout).error.message, /dangling symlink/);
  }
  assert.equal((await lstat(danglingRoot)).isSymbolicLink(), true);

  const danglingAncestor = join(root, "dangling-ancestor");
  await symlink(join(root, "also-missing"), danglingAncestor);
  const ancestorResult = run([
    "plan",
    manifestPath,
    "--root",
    root,
    "--output",
    join(danglingAncestor, "nested", "output"),
  ]);
  assert.equal(ancestorResult.status, 1);
  assert.match(JSON.parse(ancestorResult.stdout).error.message, /dangling symlink/);

  const fileAncestor = join(root, "file-ancestor");
  await writeFile(fileAncestor, "keep ancestor\n");
  const fileAncestorResult = run([
    "plan",
    manifestPath,
    "--root",
    root,
    "--output",
    join(fileAncestor, "nested", "output"),
  ]);
  assert.equal(fileAncestorResult.status, 1);
  assert.match(JSON.parse(fileAncestorResult.stdout).error.message, /不可访问|不是目录/);
  assert.equal(readFileSync(fileAncestor, "utf8"), "keep ancestor\n");
});

test("plan force rejects a directory child that transform cannot overwrite", async () => {
  const { root, manifestPath, output } = await fixture();
  await mkdir(join(output, "report.html"), { recursive: true });
  const planned = run([
    "plan",
    manifestPath,
    "--root",
    root,
    "--output",
    output,
    "--force",
  ]);
  const transformed = run([
    "transform",
    manifestPath,
    "--root",
    root,
    "--output",
    output,
    "--force",
  ]);
  assert.equal(planned.status, 1);
  assert.equal(transformed.status, 1);
  assert.equal(JSON.parse(planned.stdout).error.message, JSON.parse(transformed.stdout).error.message);
  assert.equal(existsSync(join(output, "receipt.json")), false);
});

test("dangling child is a collision and transform force explicitly replaces it", async () => {
  const { root, manifestPath, output } = await fixture();
  await mkdir(output);
  const child = join(output, "report.md");
  await symlink(join(root, "missing-report"), child);

  const planBlocked = run(["plan", manifestPath, "--root", root, "--output", output]);
  assert.equal(planBlocked.status, 1);
  const planForced = run([
    "plan",
    manifestPath,
    "--root",
    root,
    "--output",
    output,
    "--force",
  ]);
  assert.equal(planForced.status, 0, planForced.stdout);
  assert.deepEqual(JSON.parse(planForced.stdout).collisions, ["report.md"]);
  assert.equal((await lstat(child)).isSymbolicLink(), true);

  const transformBlocked = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(transformBlocked.status, 1);
  assert.equal((await lstat(child)).isSymbolicLink(), true);
  const transformForced = run([
    "transform",
    manifestPath,
    "--root",
    root,
    "--output",
    output,
    "--force",
  ]);
  assert.equal(transformForced.status, 0, transformForced.stdout);
  assert.equal((await lstat(child)).isSymbolicLink(), false);
  assert.match(readFileSync(child, "utf8"), /^# CLI 阅读包/m);
});

test("existing directory symlink remains a supported destination", async () => {
  const { root, manifestPath } = await fixture();
  const target = join(root, "real-output");
  const output = join(root, "linked-output");
  await mkdir(target);
  await symlink(target, output);

  const planned = run(["plan", manifestPath, "--root", root, "--output", output]);
  assert.equal(planned.status, 0, planned.stdout);
  assert.deepEqual(JSON.parse(planned.stdout).collisions, []);
  assert.equal(existsSync(join(target, "receipt.json")), false);

  const transformed = run(["transform", manifestPath, "--root", root, "--output", output]);
  assert.equal(transformed.status, 0, transformed.stdout);
  assert.equal(existsSync(join(target, "receipt.json")), true);
});

test("plan rejects unknown, duplicate, and stray arguments with its JSON envelope", async () => {
  const { root, manifestPath, output } = await fixture();
  const cases = [
    ["--unknown"],
    ["--root", root, "--root", root],
    ["--force", "--force"],
    ["stray"],
    [join(root, "absolute-stray")],
  ];
  for (const extra of cases) {
    const result = run([
      "plan",
      manifestPath,
      "--root",
      root,
      "--output",
      output,
      ...extra,
    ]);
    assert.equal(result.status, 1, `${extra.join(" ")}: ${result.stdout}`);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.schemaVersion, "system-design-workbench.plan-result.v1");
    assert.equal(envelope.error.code, "plan-failed");
    assert.equal(existsSync(output), false);
    assert.doesNotMatch(result.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});
