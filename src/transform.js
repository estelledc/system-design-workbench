import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  mkdir,
  lstat,
  open,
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
export const READING_PACKAGE_OUTPUTS = Object.freeze([
  "bundle.json",
  "report.md",
  "report.html",
  "receipt.json",
]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

async function readBounded(path, limit, description) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch {
    throw new Error(`${description} 不存在或不可访问`);
  }
  try {
    return await readBoundedFileHandle(handle, limit, description);
  } finally {
    try {
      await handle.close();
    } catch {
      throw new Error(`${description} 不存在或不可访问`);
    }
  }
}

const STABLE_STAT_FIELDS = Object.freeze([
  "dev",
  "ino",
  "mode",
  "size",
  "mtimeNs",
  "ctimeNs",
]);

function sameFileState(before, after) {
  return STABLE_STAT_FIELDS.every((field) => before[field] === after[field]);
}

export async function readBoundedFileHandle(handle, limit, description) {
  let before;
  try {
    before = await handle.stat({ bigint: true });
  } catch {
    throw new Error(`${description} 不存在或不可访问`);
  }
  if (!before.isFile()) throw new Error(`${description} 不是普通文件`);
  if (before.size > BigInt(limit)) throw new Error(`${description} 超过 ${limit} 字节上限`);

  const buffer = Buffer.allocUnsafe(limit + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const remaining = buffer.length - offset;
    let bytesRead;
    try {
      ({ bytesRead } = await handle.read(buffer, offset, remaining, null));
    } catch {
      throw new Error(`${description} 不存在或不可访问`);
    }
    if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > remaining) {
      throw new Error(`${description} 不存在或不可访问`);
    }
    if (bytesRead === 0) break;
    offset += bytesRead;
    if (offset > limit) throw new Error(`${description} 超过 ${limit} 字节上限`);
  }

  let after;
  try {
    after = await handle.stat({ bigint: true });
  } catch {
    throw new Error(`${description} 不存在或不可访问`);
  }
  if (!sameFileState(before, after) || BigInt(offset) !== after.size) {
    throw new Error(`${description} 在读取期间发生变化`);
  }

  const bytes = buffer.subarray(0, offset);
  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${description} 必须是合法 UTF-8 文本`);
  }
  return { content, bytes: bytes.length, sha256: sha256(bytes) };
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

async function inspectExistingDirectory(path) {
  let lexical;
  try {
    lexical = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false };
    throw new Error("输出目录不可访问");
  }

  if (lexical.isSymbolicLink()) {
    let target;
    try {
      target = await stat(path);
    } catch {
      throw new Error("输出目录是 dangling symlink 或不可访问");
    }
    if (!target.isDirectory()) throw new Error("输出目录 symlink 未指向目录");
    return { exists: true };
  }
  if (!lexical.isDirectory()) throw new Error("输出路径不是目录");
  return { exists: true };
}

async function inspectNearestExistingAncestor(output) {
  let candidate = output;
  while (true) {
    const inspected = await inspectExistingDirectory(candidate);
    if (inspected.exists) return;
    const parent = dirname(candidate);
    if (parent === candidate) throw new Error("输出目录不可访问");
    candidate = parent;
  }
}

export async function inspectReadingPackageDestination(outputDirectory) {
  const output = resolve(outputDirectory);
  const root = await inspectExistingDirectory(output);
  if (!root.exists) {
    await inspectNearestExistingAncestor(dirname(output));
    return {
      output,
      exists: false,
      collisions: [],
      collisionDetails: [],
    };
  }

  const collisionDetails = [];
  for (const name of READING_PACKAGE_OUTPUTS) {
    try {
      const details = await lstat(resolve(output, name));
      collisionDetails.push({
        path: name,
        type: details.isDirectory()
          ? "directory"
          : details.isSymbolicLink()
            ? "symlink"
            : "file",
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error(`无法检查输出：${name}`);
    }
  }
  return {
    output,
    exists: true,
    collisions: collisionDetails.map(({ path }) => path),
    collisionDetails,
  };
}

export function assertReadingPackageDestinationAllowed(destination, options = {}) {
  const { force = false } = options;
  if (!force && destination.collisions.length > 0) {
    throw new Error(
      `输出已存在：${destination.collisions[0]}；显式传 --force 才能覆盖已知派生文件`,
    );
  }
  const directoryCollision = destination.collisionDetails.find(({ type }) => type === "directory");
  if (force && directoryCollision) {
    throw new Error(`无法覆盖目录形式的输出：${directoryCollision.path}`);
  }
}

export async function writeReadingPackage(bundle, outputDirectory, options = {}) {
  let destination = await inspectReadingPackageDestination(outputDirectory);
  assertReadingPackageDestinationAllowed(destination, options);
  if (!destination.exists) {
    try {
      await mkdir(destination.output, { recursive: true });
    } catch {
      throw new Error("无法创建输出目录");
    }
  }
  destination = await inspectReadingPackageDestination(outputDirectory);
  assertReadingPackageDestinationAllowed(destination, options);
  const output = destination.output;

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
