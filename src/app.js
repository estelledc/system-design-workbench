import { analyzeDesign, simulateIncident } from "./analyzer.js";
import {
  createStarterDesign,
  findScenario,
  resolveScenario,
  SCENARIOS,
} from "./catalog.js";
import { toJson, toMarkdown, toMermaid } from "./exporters.js";
import {
  cloneDesign,
  COMPONENT_TYPES,
  createEdge,
  createEmptyDesign,
  createNode,
  makeId,
  validateDesign,
} from "./model.js";
import { scoreDesign } from "./scoring.js";
import { clearDesign, loadDesign, loadLastScenario, saveDesign } from "./storage.js";

const CHECKLIST_LABELS = {
  requirements: "澄清功能与非功能需求",
  estimates: "估算峰值流量、存储与带宽",
  apiData: "定义 API、数据模型和一致性",
  highLevel: "建立端到端高层数据流",
  deepDive: "选择一个瓶颈深入设计",
  failureReview: "推演故障、降级与恢复",
};

const dom = Object.fromEntries(
  [
    "scenario-select",
    "design-title",
    "undo-button",
    "redo-button",
    "reset-button",
    "save-status",
    "scenario-heading",
    "scenario-summary",
    "scenario-targets",
    "scenario-requirements",
    "component-palette",
    "interview-checklist",
    "connect-button",
    "delete-button",
    "incident-button",
    "connection-hint",
    "graph-surface",
    "edge-layer",
    "node-layer",
    "empty-canvas",
    "score-value",
    "score-disclaimer",
    "metric-grid",
    "analysis-warnings",
    "score-dimensions",
    "incident-section",
    "incident-result",
    "node-inspector",
    "edge-list",
    "tradeoff-list",
    "tradeoff-form",
    "thinking-questions",
    "export-json-button",
    "export-markdown-button",
    "copy-mermaid-button",
    "import-input",
    "action-status",
  ].map((id) => [id, document.getElementById(id)]),
);

const history = [];
const future = [];
let selectedNodeId = null;
let connectFromId = null;
let incident = null;
let incidentRun = 0;
let design;
let analysis;
let scoring;

function selectedNode() {
  return design.nodes.find((node) => node.id === selectedNodeId) ?? null;
}

function escapeText(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatNumber(value, digits = 1) {
  if (!Number.isFinite(value)) return "∞";
  return Number(value).toLocaleString("zh-CN", { maximumFractionDigits: digits });
}

function setActionStatus(message, isError = false) {
  dom["action-status"].textContent = message;
  dom["action-status"].style.color = isError ? "var(--danger)" : "var(--accent-dark)";
}

function snapshot() {
  return JSON.stringify(design);
}

function pushHistory() {
  history.push(snapshot());
  if (history.length > 60) history.shift();
  future.length = 0;
}

function restore(serialized) {
  const result = validateDesign(JSON.parse(serialized));
  if (!result.design) return;
  design = result.design;
  selectedNodeId = null;
  connectFromId = null;
  incident = null;
  persistAndRender();
}

function commit(mutator, status = "已保存") {
  pushHistory();
  mutator();
  const normalized = validateDesign(design);
  if (normalized.design) design = normalized.design;
  incident = null;
  persistAndRender(status);
}

function activeScenario() {
  const scenario = resolveScenario(design);
  if (!scenario) throw new Error(`未知场景：${design.scenarioId}`);
  return scenario;
}

function persistAndRender(status = "本地自动保存") {
  const scenario = activeScenario();
  analysis = analyzeDesign(design, scenario);
  scoring = scoreDesign(design, scenario, analysis);
  const saved = saveDesign(design);
  dom["save-status"].textContent = saved ? status : "浏览器未提供本地存储";
  render();
}

function loadScenario(scenarioId) {
  const saved = loadDesign(scenarioId);
  const validated = saved ? validateDesign(saved) : null;
  const savedDesign = validated?.valid && resolveScenario(validated.design)
    ? validated.design
    : null;
  const builtIn = findScenario(scenarioId);
  design = savedDesign ?? createStarterDesign(builtIn?.id ?? SCENARIOS[0].id);
  selectedNodeId = null;
  connectFromId = null;
  incident = null;
  incidentRun = 0;
  history.length = 0;
  future.length = 0;
  const status = saved && !savedDesign ? "已忽略损坏或未知场景的本地草稿" : "本地自动保存";
  persistAndRender(status);
}

function renderScenario() {
  const scenario = activeScenario();
  for (const option of dom["scenario-select"].querySelectorAll("option[data-custom]")) {
    option.remove();
  }
  if (!findScenario(scenario.id)) {
    const option = document.createElement("option");
    option.value = scenario.id;
    option.textContent = `${scenario.title}（自定义）`;
    option.dataset.custom = "true";
    dom["scenario-select"].append(option);
  }
  dom["scenario-select"].value = scenario.id;
  dom["design-title"].value = design.title;
  dom["scenario-heading"].textContent = scenario.title;
  dom["scenario-summary"].textContent = scenario.summary;
  dom["scenario-targets"].innerHTML = [
    ["输入速率", `${formatNumber(scenario.inputRps, scenario.inputRps < 1 ? 3 : 0)} ${scenario.trafficUnit ?? "RPS"}`],
    ["延迟目标", `≤ ${formatNumber(scenario.targetLatencyMs, 0)} ms`],
    ["可用性目标", `${(scenario.targetAvailability * 100).toFixed(3)}%`],
    ["成本预算", `≤ ${formatNumber(scenario.maxHourlyCost, 1)} ${scenario.costUnit ?? "成本单位/小时"}`],
  ].map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("");
  dom["scenario-requirements"].innerHTML = scenario.requirements
    .map((item) => `<li>${escapeText(item)}</li>`)
    .join("");
  dom["thinking-questions"].innerHTML = scenario.questions
    .map((item) => `<li>${escapeText(item)}</li>`)
    .join("");
}

function renderPalette() {
  dom["component-palette"].replaceChildren();
  for (const [type, definition] of Object.entries(COMPONENT_TYPES)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "palette-item";
    button.title = definition.description;
    button.innerHTML = `
      <span class="palette-icon">${escapeText(definition.icon)}</span>
      <span class="palette-label">${escapeText(definition.label)}</span>
    `;
    button.addEventListener("click", () => addNode(type));
    dom["component-palette"].append(button);
  }
}

function renderChecklist() {
  dom["interview-checklist"].replaceChildren();
  for (const [key, label] of Object.entries(CHECKLIST_LABELS)) {
    const wrapper = document.createElement("label");
    wrapper.className = "check-item";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = design.checklist[key];
    checkbox.addEventListener("change", () => {
      commit(() => { design.checklist[key] = checkbox.checked; }, "阶段证据已保存");
    });
    const text = document.createElement("span");
    text.textContent = label;
    wrapper.append(checkbox, text);
    dom["interview-checklist"].append(wrapper);
  }
}

function renderEdges() {
  const svg = dom["edge-layer"];
  svg.setAttribute("viewBox", "0 0 1200 760");
  svg.replaceChildren();
  const ns = "http://www.w3.org/2000/svg";
  const definitions = document.createElementNS(ns, "defs");
  const marker = document.createElementNS(ns, "marker");
  marker.setAttribute("id", "arrow");
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "9");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "7");
  marker.setAttribute("markerHeight", "7");
  marker.setAttribute("orient", "auto-start-reverse");
  const arrow = document.createElementNS(ns, "path");
  arrow.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
  arrow.setAttribute("class", "edge-arrow");
  marker.append(arrow);
  definitions.append(marker);
  svg.append(definitions);

  for (const edge of design.edges) {
    const source = design.nodes.find((node) => node.id === edge.source);
    const target = design.nodes.find((node) => node.id === edge.target);
    if (!source || !target) continue;
    const x1 = source.x + 154;
    const y1 = source.y + 36;
    const x2 = target.x;
    const y2 = target.y + 36;
    const bend = Math.max(45, Math.abs(x2 - x1) * 0.45);
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
    path.setAttribute("class", `edge-path ${edge.required === false ? "optional" : ""}`);
    path.setAttribute("marker-end", "url(#arrow)");
    svg.append(path);

    const label = edge.label || `${edge.trafficPercent}%`;
    const centerX = (x1 + x2) / 2;
    const centerY = (y1 + y2) / 2 - 9;
    const width = Math.max(32, label.length * 6.5 + 10);
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", String(centerX - width / 2));
    rect.setAttribute("y", String(centerY - 9));
    rect.setAttribute("width", String(width));
    rect.setAttribute("height", "18");
    rect.setAttribute("rx", "7");
    rect.setAttribute("class", "edge-label-bg");
    const text = document.createElementNS(ns, "text");
    text.setAttribute("x", String(centerX));
    text.setAttribute("y", String(centerY));
    text.setAttribute("class", "edge-label");
    text.textContent = label;
    svg.append(rect, text);
  }
}

function beginDrag(event, node, element) {
  if (event.button !== 0) return;
  selectedNodeId = node.id;
  const startPointer = { x: event.clientX, y: event.clientY };
  const startNode = { x: node.x, y: node.y };
  let moved = false;
  pushHistory();
  element.classList.add("selected");
  renderInspector();

  const move = (moveEvent) => {
    const dx = moveEvent.clientX - startPointer.x;
    const dy = moveEvent.clientY - startPointer.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    node.x = Math.max(0, Math.min(1046, startNode.x + dx));
    node.y = Math.max(0, Math.min(688, startNode.y + dy));
    element.style.left = `${node.x}px`;
    element.style.top = `${node.y}px`;
    renderEdges();
  };
  const end = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    if (!moved) {
      history.pop();
      for (const nodeElement of dom["node-layer"].querySelectorAll(".graph-node")) {
        nodeElement.classList.toggle("selected", nodeElement === element);
      }
      renderInspector();
      renderControls();
      return;
    }
    future.length = 0;
    incident = null;
    persistAndRender("节点位置已保存");
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end, { once: true });
}

function selectOrConnect(nodeId) {
  if (connectFromId && connectFromId !== nodeId) {
    const duplicate = design.edges.some((edge) => edge.source === connectFromId && edge.target === nodeId);
    if (duplicate) {
      setActionStatus("这两个节点已经存在同方向连线", true);
      connectFromId = null;
      render();
      return;
    }
    const source = connectFromId;
    commit(() => {
      design.edges.push(createEdge(source, nodeId));
      selectedNodeId = nodeId;
      connectFromId = null;
    }, "连线已保存");
    return;
  }
  selectedNodeId = nodeId;
  renderCanvas();
  renderInspector();
  renderControls();
}

function renderCanvas() {
  dom["node-layer"].replaceChildren();
  for (const node of design.nodes) {
    const definition = COMPONENT_TYPES[node.type];
    const metric = analysis.nodeMetrics[node.id];
    const element = document.createElement("button");
    element.type = "button";
    element.className = "graph-node";
    element.style.left = `${node.x}px`;
    element.style.top = `${node.y}px`;
    element.setAttribute("aria-label", `${node.label}，${definition.label}，${node.replicas} 副本`);
    if (node.id === selectedNodeId) element.classList.add("selected");
    if (node.id === connectFromId) element.classList.add("connect-source");
    if (node.critical === false) element.classList.add("optional");
    if (!analysis.reachableNodeIds.includes(node.id)) element.classList.add("disconnected");
    if (metric?.hot) element.classList.add(metric.overloaded ? "overloaded" : "hot");
    const utilization = metric
      ? `${formatNumber(metric.utilization * 100)}% · ${formatNumber(metric.rps)} ${activeScenario().trafficUnit ?? "RPS"}`
      : "未连接";
    element.innerHTML = `
      <span class="node-icon">${escapeText(definition.icon)}</span>
      <span class="node-copy">
        <span class="node-label">${escapeText(node.label)}</span>
        <span class="node-metric">${escapeText(utilization)}</span>
      </span>
    `;
    element.addEventListener("click", () => selectOrConnect(node.id));
    element.addEventListener("pointerdown", (event) => beginDrag(event, node, element));
    dom["node-layer"].append(element);
  }
  dom["empty-canvas"].hidden = design.nodes.length > 0;
  renderEdges();
}

function renderControls() {
  dom["undo-button"].disabled = history.length === 0;
  dom["redo-button"].disabled = future.length === 0;
  dom["delete-button"].disabled = !selectedNode();
  dom["connect-button"].disabled = !selectedNode();
  dom["connect-button"].textContent = connectFromId ? "取消连接" : "连接所选节点";
  if (connectFromId) {
    const source = design.nodes.find((node) => node.id === connectFromId);
    dom["connection-hint"].hidden = false;
    dom["connection-hint"].textContent = `正在从“${source?.label ?? connectFromId}”连接：请选择目标节点。`;
  } else {
    dom["connection-hint"].hidden = true;
    dom["connection-hint"].textContent = "";
  }
}

function renderAnalysis() {
  dom["score-value"].textContent = scoring.score;
  dom["score-disclaimer"].textContent = scoring.disclaimer;
  dom["metric-grid"].innerHTML = [
    ["关键路径延迟", `${formatNumber(analysis.estimatedLatencyMs)} ms`],
    ["端到端可用性", `${formatNumber(analysis.estimatedAvailability * 100, 4)}%`],
    ["估算成本", `${formatNumber(analysis.hourlyCost)} ${activeScenario().costUnit ?? "成本单位/小时"}`],
    ["最小容量余量", `${formatNumber(analysis.minimumHeadroom * 100)}%`],
  ].map(([label, value]) => `<div class="metric-card"><span>${label}</span><strong>${value}</strong></div>`).join("");
  const warnings = analysis.warnings.length ? analysis.warnings : ["当前结构检查无警告；仍需真实压测和故障注入。"];
  dom["analysis-warnings"].innerHTML = warnings
    .map((warning) => `<div class="warning-item ${analysis.warnings.length ? "" : "good"}">${escapeText(warning)}</div>`)
    .join("");
  dom["score-dimensions"].innerHTML = scoring.dimensions.map((item) => `
    <article class="dimension-card">
      <div class="dimension-heading"><span>${escapeText(item.title)}</span><span>${item.score}/${item.max}</span></div>
      <div class="progress-track"><div class="progress-bar" style="width:${(item.score / item.max) * 100}%"></div></div>
      <p>${escapeText(item.evidence)}</p>
    </article>
  `).join("");
}

function numberField(label, key, value, options = {}) {
  const wrapper = document.createElement("label");
  wrapper.className = `field ${options.wide ? "wide" : ""}`;
  const caption = document.createElement("span");
  caption.textContent = label;
  const input = document.createElement("input");
  input.type = options.type ?? "number";
  input.value = value;
  if (options.min !== undefined) input.min = options.min;
  if (options.max !== undefined) input.max = options.max;
  if (options.step !== undefined) input.step = options.step;
  input.addEventListener("change", () => {
    const node = selectedNode();
    if (!node) return;
    const next = options.type === "text" ? input.value.trim() : Number(input.value);
    commit(() => { node[key] = next; }, "节点属性已保存");
  });
  wrapper.append(caption, input);
  return wrapper;
}

function booleanField(label, key, checked) {
  const wrapper = document.createElement("label");
  wrapper.className = "check-item wide";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  input.addEventListener("change", () => {
    const node = selectedNode();
    if (!node) return;
    commit(() => { node[key] = input.checked; }, "关键路径属性已保存");
  });
  const text = document.createElement("span");
  text.textContent = label;
  wrapper.append(input, text);
  return wrapper;
}

function renderInspector() {
  const node = selectedNode();
  dom["node-inspector"].replaceChildren();
  if (!node) {
    dom["node-inspector"].className = "inspector-empty muted";
    dom["node-inspector"].textContent = "选择一个节点后编辑容量、延迟、副本和成本。";
  } else {
    dom["node-inspector"].className = "inspector-grid";
    dom["node-inspector"].append(
      numberField("名称", "label", node.label, { type: "text", wide: true }),
      numberField(`单副本容量 (${activeScenario().trafficUnit ?? "RPS"})`, "capacityRps", node.capacityRps, { min: 0.000001, step: 0.01 }),
      numberField("基础延迟 ms", "latencyMs", node.latencyMs, { min: 0, step: 1 }),
      numberField("副本数", "replicas", node.replicas, { min: 1, max: 10000, step: 1 }),
      numberField(`单副本成本 (${activeScenario().costUnit ?? "成本单位/小时"})`, "hourlyCost", node.hourlyCost, { min: 0, step: 1 }),
      numberField("单副本可用性", "availability", node.availability, { min: 0, max: 1, step: 0.0001, wide: true }),
      booleanField("属于端到端关键路径", "critical", node.critical !== false),
    );
  }

  dom["edge-list"].replaceChildren();
  if (!node) return;
  const related = design.edges.filter((edge) => edge.source === node.id || edge.target === node.id);
  if (related.length) {
    const heading = document.createElement("h3");
    heading.textContent = "相关连线与流量比例";
    dom["edge-list"].append(heading);
  }
  for (const edge of related) {
    const source = design.nodes.find((item) => item.id === edge.source)?.label ?? edge.source;
    const target = design.nodes.find((item) => item.id === edge.target)?.label ?? edge.target;
    const row = document.createElement("div");
    row.className = "edge-row";
    const label = document.createElement("span");
    label.textContent = `${source} → ${target}`;
    const percent = document.createElement("input");
    percent.type = "number";
    percent.min = "0";
    percent.max = "1000";
    percent.value = edge.trafficPercent;
    percent.title = "转发流量百分比";
    percent.addEventListener("change", () => {
      commit(() => { edge.trafficPercent = Math.max(0, Math.min(1000, Number(percent.value))); }, "连线流量已保存");
    });
    const requiredLabel = document.createElement("label");
    requiredLabel.className = "edge-required";
    const required = document.createElement("input");
    required.type = "checkbox";
    required.checked = edge.required !== false;
    required.title = "是否进入关键延迟与可靠性路径";
    required.addEventListener("change", () => {
      commit(() => { edge.required = required.checked; }, "连线关键路径属性已保存");
    });
    const requiredText = document.createElement("span");
    requiredText.textContent = "关键";
    requiredLabel.append(required, requiredText);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon-button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `删除连线 ${source} 到 ${target}`);
    remove.addEventListener("click", () => {
      commit(() => { design.edges = design.edges.filter((item) => item.id !== edge.id); }, "连线已删除");
    });
    row.append(label, percent, requiredLabel, remove);
    dom["edge-list"].append(row);
  }
}

function renderTradeoffs() {
  dom["tradeoff-list"].replaceChildren();
  if (!design.tradeoffs.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "还没有权衡证据。评分不会把组件数量当作设计质量。";
    dom["tradeoff-list"].append(empty);
    return;
  }
  for (const item of design.tradeoffs) {
    const card = document.createElement("article");
    card.className = "tradeoff-card";
    const header = document.createElement("header");
    const title = document.createElement("strong");
    title.textContent = item.decision;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon-button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `删除权衡 ${item.decision}`);
    remove.addEventListener("click", () => {
      commit(() => { design.tradeoffs = design.tradeoffs.filter((entry) => entry.id !== item.id); }, "权衡记录已删除");
    });
    const alternative = document.createElement("p");
    alternative.textContent = `备选：${item.alternative}`;
    const rationale = document.createElement("p");
    rationale.textContent = item.rationale;
    header.append(title, remove);
    card.append(header, alternative, rationale);
    dom["tradeoff-list"].append(card);
  }
}

function renderIncident() {
  dom["incident-section"].hidden = !incident;
  if (!incident) return;
  const failed = design.nodes.find((node) => node.id === incident.failedNodeId);
  const latencyDelta = incident.degraded.estimatedLatencyMs - incident.baseline.estimatedLatencyMs;
  const availabilityDelta = incident.degraded.estimatedAvailability - incident.baseline.estimatedAvailability;
  dom["incident-result"].className = "incident-result";
  dom["incident-result"].innerHTML = `
    <strong>${escapeText(failed?.label ?? "没有可用故障目标")}</strong>
    <span>模式：${escapeText(incident.mode)} · ${incident.failedNodeCritical === false ? "非关键节点" : "关键节点"}</span>
    <span>延迟变化：${latencyDelta >= 0 ? "+" : ""}${formatNumber(latencyDelta)} ms</span>
    <span>可用性变化：${availabilityDelta >= 0 ? "+" : ""}${formatNumber(availabilityDelta * 100, 4)}%</span>
    <span>退化瓶颈：${escapeText(incident.degraded.bottleneckNodeIds.join(", ") || "无")}</span>
  `;
}

function render() {
  renderScenario();
  renderChecklist();
  renderCanvas();
  renderControls();
  renderAnalysis();
  renderInspector();
  renderTradeoffs();
  renderIncident();
}

function addNode(type) {
  const count = design.nodes.length;
  const x = 60 + (count % 5) * 190;
  const y = 80 + (Math.floor(count / 5) % 4) * 140;
  commit(() => {
    const node = createNode(type, { x, y });
    design.nodes.push(node);
    selectedNodeId = node.id;
  }, "组件已加入");
}

function deleteSelected() {
  const node = selectedNode();
  if (!node) return;
  commit(() => {
    design.nodes = design.nodes.filter((item) => item.id !== node.id);
    design.edges = design.edges.filter((edge) => edge.source !== node.id && edge.target !== node.id);
    selectedNodeId = null;
    connectFromId = null;
  }, "节点及相关连线已删除");
}

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function slug() {
  return design.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "") || "design";
}

for (const scenario of SCENARIOS) {
  const option = document.createElement("option");
  option.value = scenario.id;
  option.textContent = scenario.title;
  dom["scenario-select"].append(option);
}
renderPalette();

dom["scenario-select"].addEventListener("change", () => loadScenario(dom["scenario-select"].value));
dom["design-title"].addEventListener("change", () => {
  const title = dom["design-title"].value.trim() || "未命名架构方案";
  commit(() => { design.title = title; }, "方案名称已保存");
});
dom["connect-button"].addEventListener("click", () => {
  connectFromId = connectFromId ? null : selectedNodeId;
  renderCanvas();
  renderControls();
});
dom["delete-button"].addEventListener("click", deleteSelected);
dom["incident-button"].addEventListener("click", () => {
  incidentRun += 1;
  incident = simulateIncident(design, activeScenario(), `${design.title}:${incidentRun}`);
  renderIncident();
  setActionStatus(`已完成第 ${incidentRun} 次确定性故障推演`);
});
dom["undo-button"].addEventListener("click", () => {
  if (!history.length) return;
  future.push(snapshot());
  restore(history.pop());
});
dom["redo-button"].addEventListener("click", () => {
  if (!future.length) return;
  history.push(snapshot());
  restore(future.pop());
});
dom["reset-button"].addEventListener("click", () => {
  if (!globalThis.confirm("重置当前场景并删除本地草稿？导出的文件不会受影响。")) return;
  clearDesign(design.scenarioId);
  if (design.scenario) {
    const scenario = cloneDesign(design.scenario);
    design = createEmptyDesign(scenario.id);
    design.title = `${scenario.title} 初稿`;
    design.scenario = scenario;
  } else {
    design = createStarterDesign(design.scenarioId);
  }
  selectedNodeId = null;
  connectFromId = null;
  incident = null;
  history.length = 0;
  future.length = 0;
  persistAndRender("场景已重置");
});
dom["tradeoff-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(dom["tradeoff-form"]);
  commit(() => {
    design.tradeoffs.push({
      id: makeId("tradeoff"),
      decision: String(data.get("decision") ?? "").trim(),
      alternative: String(data.get("alternative") ?? "").trim(),
      rationale: String(data.get("rationale") ?? "").trim(),
    });
  }, "权衡证据已保存");
  dom["tradeoff-form"].reset();
});
dom["export-json-button"].addEventListener("click", () => {
  download(`${slug()}.json`, toJson(design), "application/json");
  setActionStatus("JSON 已下载，可用于 CLI、版本控制或稍后导入");
});
dom["export-markdown-button"].addEventListener("click", () => {
  download(
    `${slug()}.md`,
    toMarkdown(design, activeScenario(), analysis, scoring),
    "text/markdown",
  );
  setActionStatus("Markdown 证据报告已下载");
});
dom["copy-mermaid-button"].addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(toMermaid(design));
    setActionStatus("Mermaid 源码已复制");
  } catch {
    setActionStatus("浏览器拒绝剪贴板访问，请改用 Markdown 导出", true);
  }
});
dom["import-input"].addEventListener("change", async () => {
  const file = dom["import-input"].files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const result = validateDesign(parsed);
    if (!result.valid) throw new Error(result.errors.join("；"));
    if (!resolveScenario(result.design)) {
      throw new Error(`未知场景：${result.design.scenarioId}`);
    }
    history.push(snapshot());
    design = result.design;
    selectedNodeId = null;
    connectFromId = null;
    future.length = 0;
    persistAndRender("导入方案已保存");
    setActionStatus(`已导入 ${file.name}`);
  } catch (error) {
    setActionStatus(`导入失败：${error.message}`, true);
  } finally {
    dom["import-input"].value = "";
  }
});

document.addEventListener("keydown", (event) => {
  const target = event.target;
  const editing = target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement;
  if (editing) return;
  const modifier = event.metaKey || event.ctrlKey;
  if (modifier && event.key.toLowerCase() === "z") {
    event.preventDefault();
    (event.shiftKey ? dom["redo-button"] : dom["undo-button"]).click();
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    deleteSelected();
  } else if (event.key === "Escape" && connectFromId) {
    connectFromId = null;
    renderCanvas();
    renderControls();
  }
});

const lastScenario = loadLastScenario();
loadScenario(lastScenario ?? SCENARIOS[0].id);
