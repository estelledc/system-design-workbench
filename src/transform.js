import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import {
  buildReadingBundle,
  DOCUMENT_LIMITS,
  validateDocumentManifest,
} from "./document-bundle.js";
import {
  toReadingBundleJson,
  toReadingHtml,
  toReadingMarkdown,
} from "./reading-exporters.js";

const ALLOWED_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".json", ".yaml", ".yml"]);
const OUTPUT_NAMES = Object.freeze(["bundle.json", "report.md", "report.html", "receipt.json"]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

async function readBounded(path, limit, description) {
  let details;
  try {
    details = await stat(path);
  } catch {
    throw new Error(`${description} 不存在或不可访问`);
  }
  if (!details.isFile()) throw new Error(`${description} 不是普通文件`);
  if (details.size > limit) throw new Error(`${description} 超过 ${limit} 字节上限`);
  let bytes;
  try {
    bytes = await readFile(path);
  } catch {
    throw new Error(`${description} 不存在或不可访问`);
  }
  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${description} 必须是合法 UTF-8 文本`);
  }
  return { content, bytes: details.size, sha256: sha256(bytes) };
}

export async function loadReadingBundle(manifestPath, options) {
  const requestedRoot = resolve(options.root ?? dirname(resolve(manifestPath)));
  let root;
  let manifestFile;
  try {
    root = await realpath(requestedRoot);
  } catch {
    throw new Error("document root 不存在或不可访问");
  }
  try {
    manifestFile = await realpath(resolve(manifestPath));
  } catch {
    throw new Error("manifest 不存在或不可访问");
  }
  const manifestInput = await readBounded(
    manifestFile,
    DOCUMENT_LIMITS.manifestBytes,
    "manifest",
  );
  let raw;
  try {
    raw = JSON.parse(manifestInput.content);
  } catch (error) {
    throw new Error(`manifest 不是合法 JSON：${error.message}`);
  }
  const result = validateDocumentManifest(raw);
  if (!result.valid) throw new Error(`文档清单不合法：\n- ${result.errors.join("\n- ")}`);

  let totalBytes = 0;
  const loadedDocuments = [];
  for (const spec of result.manifest.documents) {
    const lexicalPath = resolve(root, spec.path);
    if (!isInside(root, lexicalPath)) throw new Error(`document 越过 root：${spec.path}`);
    const extension = extname(spec.path).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) {
      throw new Error(`document 扩展名不受支持：${spec.path}`);
    }
    let sourcePath;
    try {
      sourcePath = await realpath(lexicalPath);
    } catch {
      throw new Error(`document 不存在或不可访问：${spec.path}`);
    }
    if (!isInside(root, sourcePath)) throw new Error(`document symlink 越过 root：${spec.path}`);
    const input = await readBounded(sourcePath, DOCUMENT_LIMITS.fileBytes, `document ${spec.path}`);
    totalBytes += input.bytes;
    if (totalBytes > DOCUMENT_LIMITS.totalBytes) {
      throw new Error(`document 总大小超过 ${DOCUMENT_LIMITS.totalBytes} 字节上限`);
    }
    loadedDocuments.push({
      spec,
      content: input.content,
      bytes: input.bytes,
      sha256: input.sha256,
    });
  }

  return buildReadingBundle(result.manifest, loadedDocuments, options.toolVersion);
}

async function atomicWrite(path, content) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeReadingPackage(bundle, outputDirectory, options = {}) {
  const output = resolve(outputDirectory);
  try {
    await mkdir(output, { recursive: true });
  } catch {
    throw new Error("无法创建输出目录");
  }
  if (!options.force) {
    for (const name of OUTPUT_NAMES) {
      let exists = false;
      try {
        await stat(resolve(output, name));
        exists = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw new Error(`无法检查输出：${name}`);
      }
      if (exists) throw new Error(`输出已存在：${name}；显式传 --force 才能覆盖已知派生文件`);
    }
  }

  const artifacts = [
    ["bundle.json", toReadingBundleJson(bundle)],
    ["report.md", toReadingMarkdown(bundle)],
    ["report.html", toReadingHtml(bundle)],
  ];
  const receipt = {
    schemaVersion: "system-design-workbench.transform-receipt.v1",
    toolVersion: bundle.toolVersion,
    ok: true,
    stats: bundle.stats,
    sources: bundle.documents.map((document) => ({
      id: document.id,
      path: document.source,
      sha256: document.sourceHash,
      bytes: document.sourceBytes,
    })),
    outputs: artifacts.map(([path, content]) => ({
      path,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content, "utf8"),
    })),
  };
  artifacts.push(["receipt.json", `${JSON.stringify(receipt, null, 2)}\n`]);
  for (const [name, content] of artifacts) {
    try {
      await atomicWrite(resolve(output, name), content);
    } catch {
      throw new Error(`无法写入输出：${name}`);
    }
  }
  return { receipt };
}
