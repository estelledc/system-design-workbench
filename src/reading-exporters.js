import { DOCUMENT_ROLES } from "./document-bundle.js";

function markdownText(value) {
  return String(value).replace(/([\\`*_{}[\]()#+.!|>~-])/g, "\\$1").replace(/\s+/g, " ").trim();
}

function tableCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function htmlText(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function roleGroups(documents) {
  return Object.entries(DOCUMENT_ROLES)
    .map(([key, label]) => ({
      key,
      label,
      documents: documents.filter((document) => document.role === key),
    }))
    .filter((group) => group.documents.length > 0);
}

export function toReadingMarkdown(bundle) {
  const lines = [
    `# ${markdownText(bundle.title)}`,
    "",
  ];
  if (bundle.description) lines.push(bundle.description, "");
  lines.push(
    `- 阅读对象：${bundle.audience || "未指定"}`,
    `- 文档数量：${bundle.stats.documentCount}`,
    `- 预计阅读：约 ${bundle.stats.readingMinutes} 分钟`,
    `- 来源字符：${bundle.stats.characterCount.toLocaleString("zh-CN")}`,
    `- 工具版本：System Design Workbench ${bundle.toolVersion}`,
    "",
    "> 本报告由确定性规则从清单和源文档提取。manifest summary/highlights 属于 Agent 提供的语义；source-extract 只代表源文档首段与章节摘录。",
    "",
  );

  if (bundle.conclusions.length) {
    lines.push("## 结论先行", "", ...bundle.conclusions.map((item) => `- ${item}`), "");
  }

  lines.push("## 阅读路线", "");
  for (const group of roleGroups(bundle.documents)) {
    lines.push(`### ${group.label}`, "");
    for (const document of group.documents) {
      lines.push(`- [${markdownText(document.title)}](#${document.id})：${document.summary}`);
    }
    lines.push("");
  }

  lines.push(
    "## 来源清单",
    "",
    "| 文档 | 角色 | 来源 | 摘要依据 | 阅读时间 | SHA-256 |",
    "|---|---|---|---|---:|---|",
  );
  for (const document of bundle.documents) {
    lines.push(
      `| ${tableCell(document.title)} | ${tableCell(document.roleLabel)} | \`${tableCell(document.source)}\` | ${document.summarySource} | ${document.readingMinutes} 分钟 | \`${document.sourceHash.slice(0, 12)}\` |`,
    );
  }
  lines.push("");

  for (const document of bundle.documents) {
    lines.push(
      `<a id="${document.id}"></a>`,
      `## ${markdownText(document.title)}`,
      "",
      `- 角色：${document.roleLabel}`,
      `- 来源：\`${document.source}\``,
      `- 规模：${document.characterCount.toLocaleString("zh-CN")} 字符，约 ${document.readingMinutes} 分钟`,
      `- 摘要依据：${document.summarySource}`,
      "",
      document.summary,
      "",
    );
    if (document.highlights.length) {
      lines.push("### Agent 提炼要点", "", ...document.highlights.map((item) => `- ${item}`), "");
    }
    if (document.sections.length) {
      lines.push("### 章节摘录", "");
      for (const section of document.sections) {
        lines.push(`#### ${markdownText(section.title)}`, "", section.excerpt || "（本节没有可提取正文）", "");
        if (section.omittedCharacterCount > 0) {
          lines.push(`> 本节另有 ${section.omittedCharacterCount.toLocaleString("zh-CN")} 个字符未收入阅读包，请回到源文档核对。`, "");
        }
      }
    } else if (document.headings.length) {
      lines.push(
        "### 章节导航",
        "",
        ...document.headings.map((heading) => `- ${"  ".repeat(Math.max(0, heading.level - 2))}${heading.title}`),
        "",
      );
    }
  }

  if (bundle.questions.length) {
    lines.push("## 留给后续提问", "", ...bundle.questions.map((item) => `- ${item}`), "");
  }
  lines.push(
    "## 证据边界",
    "",
    "- 阅读包不会修改源文档，也不会把提取摘要冒充完整原文。",
    "- Agent 提供的结论与 highlights 仍需回到 source path 和 SHA-256 对应的源文件核对。",
    "- 软件门禁只证明确定性转换成功，不证明文档事实正确、架构可上线或阅读者已经掌握。",
    "",
  );
  return `${lines.join("\n")}\n`;
}

function documentArticle(document) {
  const highlights = document.highlights.length
    ? `<section class="highlights"><h3>Agent 提炼要点</h3><ul>${document.highlights.map((item) => `<li>${htmlText(item)}</li>`).join("")}</ul></section>`
    : "";
  const sections = document.sections.length
    ? `<div class="sections">${document.sections.map((section, index) => `
      <details${index === 0 ? " open" : ""}>
        <summary>${htmlText(section.title)}</summary>
        <p>${htmlText(section.excerpt || "本节没有可提取正文。")} </p>
        ${section.omittedCharacterCount > 0 ? `<small>另有 ${section.omittedCharacterCount.toLocaleString("zh-CN")} 个字符未收入阅读包，请回到源文档。</small>` : ""}
      </details>`).join("")}</div>`
    : `<p class="muted">当前清单只要求摘要视图；请按来源路径打开完整文档。</p>`;
  return `
    <article id="${htmlText(document.id)}" data-role="${htmlText(document.role)}">
      <header>
        <div><span class="role">${htmlText(document.roleLabel)}</span><h2>${htmlText(document.title)}</h2></div>
        <button class="copy-source" type="button" data-source="${htmlText(document.source)}">复制来源</button>
      </header>
      <p class="summary">${htmlText(document.summary)}</p>
      <dl class="facts">
        <div><dt>来源</dt><dd><code>${htmlText(document.source)}</code></dd></div>
        <div><dt>摘要依据</dt><dd>${htmlText(document.summarySource)}</dd></div>
        <div><dt>阅读</dt><dd>约 ${document.readingMinutes} 分钟</dd></div>
        <div><dt>校验</dt><dd><code>${htmlText(document.sourceHash.slice(0, 12))}</code></dd></div>
      </dl>
      ${highlights}
      ${sections}
    </article>`;
}

export function toReadingHtml(bundle) {
  const groups = roleGroups(bundle.documents);
  const conclusions = bundle.conclusions.length
    ? `<section class="conclusions"><p class="eyebrow">结论先行</p><ul>${bundle.conclusions.map((item) => `<li>${htmlText(item)}</li>`).join("")}</ul></section>`
    : "";
  const questions = bundle.questions.length
    ? `<section class="questions"><p class="eyebrow">留给后续提问</p><ol>${bundle.questions.map((item) => `<li>${htmlText(item)}</li>`).join("")}</ol></section>`
    : "";
  const filters = groups.map((group) => `<button type="button" data-filter="${group.key}" aria-pressed="false">${htmlText(group.label)} <span>${group.documents.length}</span></button>`).join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="generator" content="System Design Workbench ${htmlText(bundle.toolVersion)}">
<title>${htmlText(bundle.title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f5f2eb;--panel:#fffdf8;--text:#23231f;--muted:#6e6b62;--line:#d9d3c7;--accent:#aa4d2d;--soft:#ece7dc;font-family:Inter,"Noto Sans SC",system-ui,sans-serif}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--bg);color:var(--text);line-height:1.7}body>header,main,footer{width:min(1180px,calc(100% - 32px));margin-inline:auto}body>header{padding:72px 0 36px;border-bottom:1px solid var(--line)}h1{max-width:18ch;margin:.15em 0;font-size:clamp(2.3rem,7vw,5.3rem);line-height:1.02;letter-spacing:-.055em}h2{margin:.2em 0;font-size:clamp(1.35rem,3vw,2rem);line-height:1.25}.eyebrow,.role{color:var(--accent);font:700 .75rem/1.4 ui-monospace,monospace;letter-spacing:.11em;text-transform:uppercase}.lead{max-width:70ch;color:var(--muted);font-size:1.05rem}.stats{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}.stats span,.role{padding:5px 10px;border:1px solid var(--line);border-radius:999px;background:var(--panel)}main{display:grid;grid-template-columns:minmax(220px,280px) minmax(0,1fr);gap:36px;padding:36px 0 72px}aside{position:sticky;top:18px;align-self:start}.search{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--text);font:inherit}.filters{display:grid;gap:6px;margin-top:12px}.filters button,.copy-source{padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--text);cursor:pointer;text-align:left}.filters button.active{border-color:var(--accent);color:var(--accent)}.filters span{float:right;color:var(--muted)}.content{min-width:0}.conclusions,.questions,article{margin-bottom:22px;padding:clamp(18px,4vw,32px);border:1px solid var(--line);border-radius:16px;background:var(--panel);box-shadow:0 8px 28px rgba(45,40,30,.05)}article>header{display:flex;align-items:start;justify-content:space-between;gap:16px}.summary{font-size:1.05rem}.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 18px;padding:14px 0;border-block:1px solid var(--line)}.facts div{min-width:0}.facts dt{color:var(--muted);font-size:.72rem;text-transform:uppercase}.facts dd{margin:0;overflow-wrap:anywhere}.highlights{padding:12px 18px;border-left:3px solid var(--accent);background:var(--soft)}details{border-bottom:1px solid var(--line);padding:12px 0}summary{cursor:pointer;font-weight:700}details p{white-space:pre-line}small,.muted{color:var(--muted)}code{font: .85em ui-monospace,monospace;overflow-wrap:anywhere}footer{padding:28px 0 60px;color:var(--muted);border-top:1px solid var(--line)}[hidden]{display:none!important}@media(max-width:780px){body>header{padding-top:42px}main{grid-template-columns:1fr}aside{position:static}.filters{grid-template-columns:repeat(2,minmax(0,1fr))}.facts{grid-template-columns:1fr}article>header{display:block}.copy-source{margin-top:10px}}@media print{body{background:#fff;color:#111}aside,.copy-source{display:none}main{display:block;width:100%}article,.conclusions,.questions{break-inside:avoid;box-shadow:none}details:not([open])>*:not(summary){display:block}}
@media(prefers-color-scheme:dark){:root{--bg:#111412;--panel:#191d1a;--text:#f0eee8;--muted:#aaa79f;--line:#343a35;--accent:#ef8b63;--soft:#242a25}}
</style>
</head>
<body>
<header>
  <p class="eyebrow">System Design Workbench · Human reading package</p>
  <h1>${htmlText(bundle.title)}</h1>
  ${bundle.description ? `<p class="lead">${htmlText(bundle.description)}</p>` : ""}
  <div class="stats"><span>${bundle.stats.documentCount} 篇文档</span><span>约 ${bundle.stats.readingMinutes} 分钟</span><span>${bundle.stats.sectionCount} 个摘录章节</span><span>v${htmlText(bundle.toolVersion)}</span></div>
</header>
<main>
  <aside aria-label="阅读筛选">
    <label><span class="eyebrow">搜索阅读包</span><input class="search" id="search" type="search" placeholder="标题、摘要、章节或来源"></label>
    <div class="filters" id="filters"><button class="active" type="button" data-filter="all" aria-pressed="true">全部 <span>${bundle.documents.length}</span></button>${filters}</div>
    <p class="muted" id="result-count" role="status" aria-live="polite">当前显示 ${bundle.documents.length} 篇文档</p>
    <p class="muted">摘要标为 manifest 时来自 Agent；source-extract 只来自源文档。</p>
  </aside>
  <div class="content">
    ${conclusions}
    ${bundle.documents.map(documentArticle).join("")}
    ${questions}
  </div>
</main>
<footer>源文档保持不变；本 HTML、Markdown 和 bundle JSON 都是可重建派生物。软件转换成功不等于内容事实或架构结论已获验证。</footer>
<script>
const search=document.querySelector("#search");const articles=[...document.querySelectorAll("article[data-role]")];const resultCount=document.querySelector("#result-count");let role="all";function apply(){const query=search.value.trim().toLocaleLowerCase("zh-CN");let visible=0;for(const article of articles){const roleMatch=role==="all"||article.dataset.role===role;const textMatch=!query||article.textContent.toLocaleLowerCase("zh-CN").includes(query);article.hidden=!(roleMatch&&textMatch);if(!article.hidden)visible+=1}resultCount.textContent="当前显示 "+visible+" 篇文档"}search.addEventListener("input",apply);document.querySelector("#filters").addEventListener("click",event=>{const button=event.target.closest("button[data-filter]");if(!button)return;role=button.dataset.filter;document.querySelectorAll("button[data-filter]").forEach(item=>{const active=item===button;item.classList.toggle("active",active);item.setAttribute("aria-pressed",String(active))});apply()});document.addEventListener("click",async event=>{const button=event.target.closest(".copy-source");if(!button)return;try{await navigator.clipboard.writeText(button.dataset.source);button.textContent="已复制"}catch{button.textContent=button.dataset.source}});
</script>
</body>
</html>
`;
}

export function toReadingBundleJson(bundle) {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}
