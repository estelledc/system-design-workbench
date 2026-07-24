export const DOCUMENT_BUNDLE_SCHEMA_VERSION = 1;

export const DOCUMENT_ROLES = Object.freeze({
  overview: "结论与背景",
  architecture: "架构与机制",
  evidence: "证据与验证",
  risks: "风险与边界",
  questions: "问题与思考",
  reference: "参考材料",
});

export const DOCUMENT_DETAILS = Object.freeze(["summary", "sections", "expanded"]);

export const DOCUMENT_LIMITS = Object.freeze({
  documents: 200,
  conclusions: 30,
  questions: 40,
  highlights: 20,
  headings: 40,
  sections: 20,
  manifestBytes: 512 * 1024,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 25 * 1024 * 1024,
});

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const METADATA_LINE = /^(?:>\s*)?(?:\*\*)?(?:来源|状态|类型|日期|添加日期|URL\/路径|标签|分类|tags?|研究快照|设计源|工具版本|方法|用途|目标|阅读对象|最后更新)(?:\*\*)?\s*[:：]/i;
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

function cleanText(value, fallback = "", max = 1000) {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, max);
}

function textList(value, name, errors, limit, itemLimit = 500) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${name} 必须是数组`);
    return [];
  }
  if (value.length > limit) errors.push(`${name} 不能超过 ${limit} 项`);
  return value.slice(0, limit).flatMap((item, index) => {
    const normalized = cleanText(item, "", itemLimit);
    if (!normalized) {
      errors.push(`${name}[${index}] 必须是非空字符串`);
      return [];
    }
    return [normalized];
  });
}

function portableDocumentPath(value, index, errors) {
  const candidate = cleanText(value, "", 500);
  if (!candidate) {
    errors.push(`documents[${index}].path 必须是非空字符串`);
    return "missing.md";
  }
  if (
    candidate.includes("\\")
    || candidate.includes("\0")
    || candidate.startsWith("/")
    || /^[a-zA-Z]:/.test(candidate)
    || candidate.split("/").includes("..")
  ) {
    errors.push(`documents[${index}].path 必须是 root 内的 POSIX 相对路径`);
  }
  return candidate;
}

export function validateDocumentManifest(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["文档清单根节点必须是对象"], manifest: null };
  }
  if (raw.schemaVersion !== DOCUMENT_BUNDLE_SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 ${DOCUMENT_BUNDLE_SCHEMA_VERSION}`);
  }

  const title = cleanText(raw.title, "", 120);
  if (!title) errors.push("title 必须是非空字符串");
  const description = cleanText(raw.description, "", 1000);
  const audience = cleanText(raw.audience, "", 120);
  const conclusions = textList(
    raw.conclusions,
    "conclusions",
    errors,
    DOCUMENT_LIMITS.conclusions,
  );
  const questions = textList(
    raw.questions,
    "questions",
    errors,
    DOCUMENT_LIMITS.questions,
  );

  if (!Array.isArray(raw.documents)) errors.push("documents 必须是数组");
  const rawDocuments = Array.isArray(raw.documents) ? raw.documents : [];
  if (rawDocuments.length === 0) errors.push("documents 至少需要 1 项");
  if (rawDocuments.length > DOCUMENT_LIMITS.documents) {
    errors.push(`documents 不能超过 ${DOCUMENT_LIMITS.documents} 项`);
  }

  const ids = new Set();
  const paths = new Set();
  const documents = rawDocuments.slice(0, DOCUMENT_LIMITS.documents).flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`documents[${index}] 必须是对象`);
      return [];
    }
    const id = cleanText(item.id, "", 80);
    if (!ID_PATTERN.test(id)) {
      errors.push(`documents[${index}].id 必须匹配 ${ID_PATTERN}`);
    }
    if (ids.has(id)) errors.push(`document id 重复: ${id}`);
    ids.add(id);

    const path = portableDocumentPath(item.path, index, errors);
    if (paths.has(path)) errors.push(`document path 重复: ${path}`);
    paths.add(path);

    const role = cleanText(item.role, "reference", 40);
    if (!DOCUMENT_ROLES[role]) {
      errors.push(`documents[${index}].role 不受支持: ${role}`);
    }
    const detail = cleanText(item.detail, "sections", 20);
    if (!DOCUMENT_DETAILS.includes(detail)) {
      errors.push(`documents[${index}].detail 不受支持: ${detail}`);
    }
    const maxSectionsNumber = Number(item.maxSections ?? 8);
    if (!Number.isInteger(maxSectionsNumber) || maxSectionsNumber < 1 || maxSectionsNumber > 20) {
      errors.push(`documents[${index}].maxSections 必须是 1 到 20 的整数`);
    }
    return [{
      id,
      path,
      role: DOCUMENT_ROLES[role] ? role : "reference",
      detail: DOCUMENT_DETAILS.includes(detail) ? detail : "sections",
      maxSections: Number.isInteger(maxSectionsNumber)
        ? Math.min(20, Math.max(1, maxSectionsNumber))
        : 8,
      title: cleanText(item.title, "", 120),
      summary: cleanText(item.summary, "", 1000),
      highlights: textList(
        item.highlights,
        `documents[${index}].highlights`,
        errors,
        DOCUMENT_LIMITS.highlights,
      ),
    }];
  });

  return {
    valid: errors.length === 0,
    errors,
    manifest: {
      schemaVersion: DOCUMENT_BUNDLE_SCHEMA_VERSION,
      title,
      description,
      audience,
      conclusions,
      questions,
      documents,
    },
  };
}

function stripInlineMarkdown(value) {
  return String(value)
    .replace(/<!--.*?-->/gs, " ")
    .replace(/!?(?:\[([^\]]+)\])\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/(?:\*\*|__|~~|`)(.*?)(?:\*\*|__|~~|`)/g, "$1")
    .replace(/^\s*(?:>\s*|[-+*]\s+|\d+[.)]\s+)/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function withoutFrontMatter(content) {
  const lines = String(content).replace(/<!--.*?-->/gs, "\n").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return lines;
  const end = lines.slice(1).findIndex((line) => line.trim() === "---");
  return end === -1 ? lines : lines.slice(end + 2);
}

function readableLines(content) {
  const output = [];
  let inFence = false;
  for (const raw of withoutFrontMatter(content)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line || METADATA_LINE.test(line) || /^\|?\s*:?-{3,}/.test(line)) continue;
    const heading = HEADING_LINE.exec(line);
    if (heading) {
      const text = stripInlineMarkdown(heading[2]);
      if (text) output.push({ kind: "heading", level: heading[1].length, text });
      continue;
    }
    const text = stripInlineMarkdown(line.replace(/^\|/, "").replace(/\|$/, ""));
    if (text) output.push({ kind: "text", text });
  }
  return output;
}

function truncate(value, limit) {
  const text = String(value).trim();
  if (text.length <= limit) return { text, omitted: 0 };
  return { text: `${text.slice(0, limit - 1).trimEnd()}…`, omitted: text.length - limit + 1 };
}

function readingMinutes(text) {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const latin = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ")
    .match(/[A-Za-z0-9_][A-Za-z0-9_'-]*/g) ?? []).length;
  return Math.max(1, Math.ceil(cjk / 350 + latin / 220));
}

export function parseDocument(content, spec, metadata = {}) {
  const lines = readableLines(content);
  const firstHeading = lines.find((line) => line.kind === "heading" && line.level === 1)?.text;
  const title = spec.title || firstHeading || spec.path.split("/").at(-1).replace(/\.[^.]+$/, "");
  const firstHeadingIndex = lines.findIndex((line) => line.kind === "heading" && line.level === 1);
  const summaryCandidates = lines.slice(firstHeadingIndex + 1).filter((line) => line.kind === "text");
  const automaticSummary = truncate(summaryCandidates.slice(0, 3).map((line) => line.text).join(" "), 420).text;
  const headings = lines
    .filter((line) => line.kind === "heading" && line.level >= 2 && line.level <= 4)
    .map((line) => ({ level: line.level, title: line.text }))
    .slice(0, DOCUMENT_LIMITS.headings);

  const sectionLimit = spec.detail === "expanded" ? 4000 : 1000;
  const sections = [];
  if (spec.detail !== "summary") {
    let current = null;
    for (const line of lines) {
      if (line.kind === "heading" && line.level >= 2 && line.level <= 4) {
        if (current) sections.push(current);
        current = { level: line.level, title: line.text, bodyParts: [] };
      } else if (line.kind === "text") {
        if (!current) current = { level: 2, title: "正文摘录", bodyParts: [] };
        current.bodyParts.push(line.text);
      }
    }
    if (current) sections.push(current);
  }
  const normalizedSections = sections.slice(0, spec.maxSections).map((section) => {
    const excerpt = truncate(section.bodyParts.join("\n"), sectionLimit);
    return {
      level: section.level,
      title: section.title,
      excerpt: excerpt.text,
      omittedCharacterCount: excerpt.omitted,
    };
  });
  const cleanContent = lines.map((line) => line.text).join(" ");

  return {
    id: spec.id,
    source: spec.path,
    sourceHash: metadata.sha256 ?? "",
    sourceBytes: Number(metadata.bytes ?? new TextEncoder().encode(String(content)).byteLength),
    role: spec.role,
    roleLabel: DOCUMENT_ROLES[spec.role],
    detail: spec.detail,
    title,
    summary: spec.summary || automaticSummary || "未提取到可读摘要；请由 Agent 在 manifest 中补充 summary。",
    summarySource: spec.summary ? "manifest" : "source-extract",
    highlights: spec.highlights,
    headings,
    sections: normalizedSections,
    characterCount: cleanContent.replace(/\s+/g, "").length,
    readingMinutes: readingMinutes(cleanContent),
  };
}

export function buildReadingBundle(manifest, loadedDocuments, toolVersion) {
  const documents = loadedDocuments.map((item) => parseDocument(item.content, item.spec, item));
  return {
    schemaVersion: DOCUMENT_BUNDLE_SCHEMA_VERSION,
    kind: "system-design-workbench.reading-bundle",
    toolVersion,
    title: manifest.title,
    description: manifest.description,
    audience: manifest.audience,
    conclusions: manifest.conclusions,
    questions: manifest.questions,
    documents,
    stats: {
      documentCount: documents.length,
      sourceBytes: documents.reduce((sum, item) => sum + item.sourceBytes, 0),
      characterCount: documents.reduce((sum, item) => sum + item.characterCount, 0),
      readingMinutes: documents.reduce((sum, item) => sum + item.readingMinutes, 0),
      sectionCount: documents.reduce((sum, item) => sum + item.sections.length, 0),
    },
  };
}

export function documentManifestProtocol() {
  return {
    schemaVersion: DOCUMENT_BUNDLE_SCHEMA_VERSION,
    protocol: "system-design-workbench.document-manifest.v1",
    roles: DOCUMENT_ROLES,
    detailModes: DOCUMENT_DETAILS,
    limits: DOCUMENT_LIMITS,
    required: ["schemaVersion", "title", "documents"],
    documentRequired: ["id", "path"],
    example: {
      schemaVersion: 1,
      title: "架构资料阅读包",
      audience: "需要快速建立全局理解的人",
      conclusions: ["先读边界，再读实现和证据。"],
      documents: [{
        id: "architecture",
        path: "docs/architecture.md",
        role: "architecture",
        detail: "sections",
        summary: "可由 Agent 提供；缺失时使用可追溯的源文档首段。",
      }],
    },
  };
}
