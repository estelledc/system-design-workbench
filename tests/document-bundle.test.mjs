import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  documentManifestProtocol,
  validateDocumentManifest,
} from "../src/document-bundle.js";
import { toReadingHtml, toReadingMarkdown } from "../src/reading-exporters.js";
import { loadReadingBundle } from "../src/transform.js";

function validManifest() {
  return {
    schemaVersion: 1,
    title: "测试阅读包",
    description: "把多份资料组织成可核对的阅读路线。",
    audience: "维护者",
    conclusions: ["先看架构，再看证据。"],
    questions: ["哪些结论仍需真实运行？"],
    documents: [
      {
        id: "overview",
        path: "docs/overview.md",
        role: "overview",
        detail: "sections",
        highlights: ["Agent 判断：这是入口。"],
      },
      {
        id: "evidence",
        path: "docs/evidence.md",
        role: "evidence",
        detail: "summary",
        summary: "由 Agent 明确提供的证据摘要。",
      },
    ],
  };
}

test("document manifest normalizes a bounded agent contract", () => {
  const result = validateDocumentManifest(validManifest());
  assert.equal(result.valid, true, result.errors.join("\n"));
  assert.equal(result.manifest.documents[0].maxSections, 8);
  assert.equal(result.manifest.documents[1].summary, "由 Agent 明确提供的证据摘要。");
  const protocol = documentManifestProtocol();
  assert.equal(protocol.protocol, "system-design-workbench.document-manifest.v1");
  assert.equal(protocol.roles.architecture, "架构与机制");
});

test("document manifest rejects traversal, duplicates, and unsupported roles", () => {
  const manifest = validManifest();
  manifest.documents[0].path = "../private.md";
  manifest.documents[1].id = "overview";
  manifest.documents[1].role = "magic";
  const result = validateDocumentManifest(manifest);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /POSIX 相对路径/);
  assert.match(result.errors.join("\n"), /id 重复/);
  assert.match(result.errors.join("\n"), /role 不受支持/);
});

test("loading multiple documents extracts traceable readable sections", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-docs-"));
  await mkdir(join(root, "docs"));
  await writeFile(
    join(root, "docs/overview.md"),
    "# 总览\n\n这是首段摘要。\n\n## 架构\n\n输入经过确定性转换。\n\n## 风险\n\n软件通过不等于事实正确。\n",
  );
  await writeFile(join(root, "docs/evidence.md"), "# 证据\n\n真实命令结果。\n");
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(validManifest()));

  const bundle = await loadReadingBundle(manifestPath, { root, toolVersion: "1.0.0" });
  assert.equal(bundle.stats.documentCount, 2);
  assert.equal(bundle.documents[0].title, "总览");
  assert.equal(bundle.documents[0].summary, "这是首段摘要。 输入经过确定性转换。 软件通过不等于事实正确。");
  assert.deepEqual(bundle.documents[0].sections.map((section) => section.title), ["正文摘录", "架构", "风险"]);
  assert.equal(bundle.documents[0].summarySource, "source-extract");
  assert.equal(bundle.documents[1].summarySource, "manifest");
  assert.equal(
    bundle.documents[0].sourceHash,
    createHash("sha256").update("# 总览\n\n这是首段摘要。\n\n## 架构\n\n输入经过确定性转换。\n\n## 风险\n\n软件通过不等于事实正确。\n").digest("hex"),
  );
});

test("document loading rejects a symlink that escapes the declared root", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-root-"));
  const outside = await mkdtemp(join(tmpdir(), "sdw-outside-"));
  await writeFile(join(outside, "secret.md"), "# outside\n");
  await symlink(join(outside, "secret.md"), join(root, "escape.md"));
  const manifest = validManifest();
  manifest.documents = [{ id: "escape", path: "escape.md" }];
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(
    loadReadingBundle(manifestPath, { root, toolVersion: "1.0.0" }),
    /symlink 越过 root/,
  );
});

test("human exporters escape agent and source text while keeping provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "sdw-escape-"));
  await writeFile(join(root, "unsafe.md"), "# <script>alert(1)</script>\n\n正文内容。\n");
  const manifest = validManifest();
  manifest.documents = [{
    id: "unsafe",
    path: "unsafe.md",
    role: "risks",
    highlights: ["<img src=x onerror=alert(1)>"],
  }];
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  const bundle = await loadReadingBundle(manifestPath, { root, toolVersion: "1.0.0" });
  const html = toReadingHtml(bundle);
  const markdown = toReadingMarkdown(bundle);
  assert.doesNotMatch(html, /<img src=x onerror/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(markdown, /unsafe\.md/);
  assert.match(markdown, /source-extract/);
});
