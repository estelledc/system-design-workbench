export const SCHEMA_VERSION = 1;

export const COMPONENT_TYPES = Object.freeze({
  client: {
    label: "客户端",
    icon: "C",
    capacityRps: 100000,
    latencyMs: 5,
    availability: 0.999,
    hourlyCost: 0,
    description: "流量入口，不作为服务端容量结论。",
  },
  cdn: {
    label: "CDN",
    icon: "CDN",
    capacityRps: 100000,
    latencyMs: 12,
    availability: 0.9999,
    hourlyCost: 18,
    description: "在边缘缓存可公开分发的内容。",
  },
  load_balancer: {
    label: "负载均衡",
    icon: "LB",
    capacityRps: 50000,
    latencyMs: 3,
    availability: 0.9995,
    hourlyCost: 12,
    description: "把请求分配给后端副本。",
  },
  api_gateway: {
    label: "API 网关",
    icon: "GW",
    capacityRps: 20000,
    latencyMs: 8,
    availability: 0.9995,
    hourlyCost: 20,
    description: "统一鉴权、限流、路由和协议入口。",
  },
  service: {
    label: "服务",
    icon: "SVC",
    capacityRps: 5000,
    latencyMs: 25,
    availability: 0.995,
    hourlyCost: 16,
    description: "承载业务逻辑的无状态或有状态服务。",
  },
  cache: {
    label: "缓存",
    icon: "CACHE",
    capacityRps: 50000,
    latencyMs: 2,
    availability: 0.995,
    hourlyCost: 14,
    description: "以一致性和失效复杂度换取读延迟与吞吐。",
  },
  database: {
    label: "数据库",
    icon: "DB",
    capacityRps: 2000,
    latencyMs: 15,
    availability: 0.995,
    hourlyCost: 45,
    description: "持久化结构化状态；副本不等于写容量线性增长。",
  },
  queue: {
    label: "消息队列",
    icon: "Q",
    capacityRps: 20000,
    latencyMs: 8,
    availability: 0.999,
    hourlyCost: 24,
    description: "解耦生产者和消费者，并引入积压与重试语义。",
  },
  worker: {
    label: "异步 Worker",
    icon: "W",
    capacityRps: 2000,
    latencyMs: 30,
    availability: 0.99,
    hourlyCost: 12,
    description: "消费队列并执行可重试的后台任务。",
  },
  object_storage: {
    label: "对象存储",
    icon: "OBJ",
    capacityRps: 10000,
    latencyMs: 35,
    availability: 0.9999,
    hourlyCost: 10,
    description: "保存大对象；容量与请求成本需要分开估算。",
  },
  ai_model: {
    label: "模型服务",
    icon: "AI",
    capacityRps: 50,
    latencyMs: 700,
    availability: 0.99,
    hourlyCost: 120,
    description: "高延迟、高成本、可能受配额限制的推理服务。",
  },
  observability: {
    label: "可观测性",
    icon: "OBS",
    capacityRps: 100000,
    latencyMs: 2,
    availability: 0.99,
    hourlyCost: 15,
    description: "记录指标、日志与追踪；不应位于同步关键路径。",
  },
});

const LIMITS = Object.freeze({
  nodes: 200,
  edges: 500,
  tradeoffs: 100,
  text: 500,
});

function finiteNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function cleanText(value, fallback = "", max = LIMITS.text) {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, max);
}

function cleanId(value, fallback) {
  const candidate = cleanText(value, fallback, 80).replace(/[^a-zA-Z0-9_-]/g, "-");
  return candidate || fallback;
}

export function makeId(prefix = "item") {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  return `${prefix}-${String(random).replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}`;
}

export function createNode(type, overrides = {}) {
  const definition = COMPONENT_TYPES[type];
  if (!definition) throw new Error(`Unknown component type: ${type}`);

  return {
    id: cleanId(overrides.id, makeId(type)),
    type,
    label: cleanText(overrides.label, definition.label, 80),
    x: finiteNumber(overrides.x, 80, 0, 1800),
    y: finiteNumber(overrides.y, 80, 0, 1000),
    capacityRps: finiteNumber(overrides.capacityRps, definition.capacityRps, 0.01, 1000000000),
    latencyMs: finiteNumber(overrides.latencyMs, definition.latencyMs, 0, 3600000),
    replicas: Math.round(finiteNumber(overrides.replicas, 1, 1, 10000)),
    availability: finiteNumber(overrides.availability, definition.availability, 0, 1),
    hourlyCost: finiteNumber(overrides.hourlyCost, definition.hourlyCost, 0, 1000000000),
    notes: cleanText(overrides.notes, "", 1000),
  };
}

export function createEdge(source, target, overrides = {}) {
  return {
    id: cleanId(overrides.id, makeId("edge")),
    source: cleanId(source, "source"),
    target: cleanId(target, "target"),
    trafficPercent: finiteNumber(overrides.trafficPercent, 100, 0, 1000),
    label: cleanText(overrides.label, "", 80),
  };
}

export function createEmptyDesign(scenarioId = "url-shortener") {
  return {
    schemaVersion: SCHEMA_VERSION,
    title: "未命名架构方案",
    scenarioId,
    nodes: [],
    edges: [],
    tradeoffs: [],
    checklist: {
      requirements: false,
      estimates: false,
      apiData: false,
      highLevel: false,
      deepDive: false,
      failureReview: false,
    },
  };
}

function sanitizeNode(raw, index, errors) {
  if (!raw || typeof raw !== "object") {
    errors.push(`nodes[${index}] 必须是对象`);
    return null;
  }
  if (!COMPONENT_TYPES[raw.type]) {
    errors.push(`nodes[${index}].type 不受支持: ${String(raw.type)}`);
    return null;
  }
  return createNode(raw.type, raw);
}

function sanitizeTradeoff(raw, index, errors) {
  if (!raw || typeof raw !== "object") {
    errors.push(`tradeoffs[${index}] 必须是对象`);
    return null;
  }
  const decision = cleanText(raw.decision, "", 200);
  const alternative = cleanText(raw.alternative, "", 200);
  const rationale = cleanText(raw.rationale, "", 500);
  if (!decision || !alternative || !rationale) {
    errors.push(`tradeoffs[${index}] 需要 decision、alternative 和 rationale`);
  }
  return {
    id: cleanId(raw.id, `tradeoff-${index + 1}`),
    decision,
    alternative,
    rationale,
  };
}

export function validateDesign(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["设计文件根节点必须是对象"], design: null };
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 ${SCHEMA_VERSION}`);
  }

  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes.slice(0, LIMITS.nodes) : [];
  if (!Array.isArray(raw.nodes)) errors.push("nodes 必须是数组");
  if (Array.isArray(raw.nodes) && raw.nodes.length > LIMITS.nodes) {
    errors.push(`nodes 不能超过 ${LIMITS.nodes} 个`);
  }
  const nodes = rawNodes.map((node, index) => sanitizeNode(node, index, errors)).filter(Boolean);

  const nodeIds = new Set();
  for (const node of nodes) {
    if (nodeIds.has(node.id)) errors.push(`节点 id 重复: ${node.id}`);
    nodeIds.add(node.id);
  }

  const rawEdges = Array.isArray(raw.edges) ? raw.edges.slice(0, LIMITS.edges) : [];
  if (!Array.isArray(raw.edges)) errors.push("edges 必须是数组");
  if (Array.isArray(raw.edges) && raw.edges.length > LIMITS.edges) {
    errors.push(`edges 不能超过 ${LIMITS.edges} 条`);
  }
  const edgeIds = new Set();
  const edges = rawEdges.flatMap((edge, index) => {
    if (!edge || typeof edge !== "object") {
      errors.push(`edges[${index}] 必须是对象`);
      return [];
    }
    const normalized = createEdge(edge.source, edge.target, edge);
    if (edgeIds.has(normalized.id)) errors.push(`连线 id 重复: ${normalized.id}`);
    edgeIds.add(normalized.id);
    if (!nodeIds.has(normalized.source)) errors.push(`连线 ${normalized.id} 的 source 不存在`);
    if (!nodeIds.has(normalized.target)) errors.push(`连线 ${normalized.id} 的 target 不存在`);
    if (normalized.source === normalized.target) errors.push(`连线 ${normalized.id} 不能自环`);
    return [normalized];
  });

  const rawTradeoffs = Array.isArray(raw.tradeoffs)
    ? raw.tradeoffs.slice(0, LIMITS.tradeoffs)
    : [];
  if (!Array.isArray(raw.tradeoffs)) errors.push("tradeoffs 必须是数组");
  if (Array.isArray(raw.tradeoffs) && raw.tradeoffs.length > LIMITS.tradeoffs) {
    errors.push(`tradeoffs 不能超过 ${LIMITS.tradeoffs} 条`);
  }
  const tradeoffs = rawTradeoffs
    .map((item, index) => sanitizeTradeoff(item, index, errors))
    .filter(Boolean);

  const checklist = createEmptyDesign().checklist;
  for (const key of Object.keys(checklist)) {
    checklist[key] = Boolean(raw.checklist?.[key]);
  }

  const design = {
    schemaVersion: SCHEMA_VERSION,
    title: cleanText(raw.title, "未命名架构方案", 120),
    scenarioId: cleanId(raw.scenarioId, "url-shortener"),
    nodes,
    edges,
    tradeoffs,
    checklist,
  };

  return { valid: errors.length === 0, errors, design };
}

export function cloneDesign(design) {
  return structuredClone(design);
}
