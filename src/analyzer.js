import { cloneDesign } from "./model.js";

function buildGraph(design) {
  const nodeById = new Map(design.nodes.map((node) => [node.id, node]));
  const outgoing = new Map(design.nodes.map((node) => [node.id, []]));
  const incoming = new Map(design.nodes.map((node) => [node.id, []]));

  for (const edge of design.edges) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    outgoing.get(edge.source).push(edge);
    incoming.get(edge.target).push(edge);
  }

  return { nodeById, outgoing, incoming };
}

function findEntries(design, incoming) {
  const clients = design.nodes.filter((node) => node.type === "client").map((node) => node.id);
  if (clients.length > 0) return clients;
  return design.nodes.filter((node) => incoming.get(node.id).length === 0).map((node) => node.id);
}

function findReachable(entryIds, outgoing) {
  const reachable = new Set();
  const stack = [...entryIds];
  while (stack.length > 0) {
    const id = stack.pop();
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of outgoing.get(id) ?? []) stack.push(edge.target);
  }
  return reachable;
}

function topologicalSort(reachable, outgoing, incoming) {
  const indegree = new Map();
  for (const id of reachable) {
    const count = (incoming.get(id) ?? []).filter((edge) => reachable.has(edge.source)).length;
    indegree.set(id, count);
  }
  const queue = [...indegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([id]) => id)
    .sort();
  const order = [];

  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const edge of outgoing.get(id) ?? []) {
      if (!reachable.has(edge.target)) continue;
      const next = indegree.get(edge.target) - 1;
      indegree.set(edge.target, next);
      if (next === 0) {
        queue.push(edge.target);
        queue.sort();
      }
    }
  }

  const cycleNodeIds = [...reachable].filter((id) => !order.includes(id)).sort();
  return { order, cycleNodeIds };
}

function queueingMultiplier(utilization) {
  if (!Number.isFinite(utilization) || utilization >= 1) return 20;
  if (utilization <= 0) return 1;
  if (utilization < 0.8) return 1 + utilization;
  return Math.min(20, 1 + (4 * utilization) / Math.max(0.01, 1 - utilization));
}

function nodeAvailability(node) {
  if (node.replicas <= 0 || node.availability <= 0) return 0;
  return 1 - (1 - node.availability) ** node.replicas;
}

export function analyzeDesign(design, scenario) {
  const { nodeById, outgoing, incoming } = buildGraph(design);
  const entryNodeIds = findEntries(design, incoming);
  const reachable = findReachable(entryNodeIds, outgoing);
  const { order, cycleNodeIds } = topologicalSort(reachable, outgoing, incoming);
  const traffic = new Map(design.nodes.map((node) => [node.id, 0]));
  const latencyBefore = new Map(design.nodes.map((node) => [node.id, 0]));
  const availabilityBefore = new Map(design.nodes.map((node) => [node.id, 1]));
  const nodeMetrics = new Map();

  const perEntryTraffic = entryNodeIds.length > 0 ? scenario.inputRps / entryNodeIds.length : 0;
  for (const id of entryNodeIds) traffic.set(id, perEntryTraffic);

  for (const id of order) {
    const node = nodeById.get(id);
    const rps = traffic.get(id) ?? 0;
    const effectiveCapacityRps = Math.max(0, node.capacityRps * node.replicas);
    const utilization = effectiveCapacityRps > 0 ? rps / effectiveCapacityRps : rps > 0 ? Infinity : 0;
    const estimatedNodeLatencyMs = node.latencyMs * queueingMultiplier(utilization);
    const pathLatencyMs = (latencyBefore.get(id) ?? 0) + estimatedNodeLatencyMs;
    const effectiveAvailability = nodeAvailability(node);
    const pathAvailability = (availabilityBefore.get(id) ?? 1) * effectiveAvailability;
    const metric = {
      id,
      type: node.type,
      critical: node.critical !== false,
      rps,
      effectiveCapacityRps,
      utilization,
      estimatedNodeLatencyMs,
      pathLatencyMs,
      effectiveAvailability,
      pathAvailability,
      hourlyCost: node.hourlyCost * node.replicas,
      overloaded: utilization > 1,
      hot: utilization >= 0.8,
    };
    nodeMetrics.set(id, metric);

    for (const edge of outgoing.get(id) ?? []) {
      if (!reachable.has(edge.target)) continue;
      const forwarded = rps * (edge.trafficPercent / 100);
      traffic.set(edge.target, (traffic.get(edge.target) ?? 0) + forwarded);
      if (edge.required !== false) {
        latencyBefore.set(edge.target, Math.max(latencyBefore.get(edge.target) ?? 0, pathLatencyMs));
        availabilityBefore.set(
          edge.target,
          Math.min(availabilityBefore.get(edge.target) ?? 1, pathAvailability),
        );
      }
    }
  }

  const disconnectedNodeIds = design.nodes
    .filter((node) => !reachable.has(node.id))
    .map((node) => node.id)
    .sort();
  const sinkNodeIds = [...reachable]
    .filter((id) => (outgoing.get(id) ?? []).filter((edge) => reachable.has(edge.target)).length === 0)
    .sort();
  const criticalSinkNodeIds = [...reachable]
    .filter((id) => nodeById.get(id).critical !== false)
    .filter((id) => (outgoing.get(id) ?? [])
      .filter((edge) => reachable.has(edge.target) && edge.required !== false)
      .length === 0)
    .sort();
  const endpointNodeIds = criticalSinkNodeIds.length > 0 ? criticalSinkNodeIds : sinkNodeIds;
  const sinkMetrics = endpointNodeIds.map((id) => nodeMetrics.get(id)).filter(Boolean);
  const estimatedLatencyMs = sinkMetrics.length
    ? Math.max(...sinkMetrics.map((metric) => metric.pathLatencyMs))
    : 0;
  const estimatedAvailability = sinkMetrics.length
    ? Math.min(...sinkMetrics.map((metric) => metric.pathAvailability))
    : 0;
  const consideredMetrics = [...nodeMetrics.values()].filter((metric) => metric.type !== "client");
  const criticalMetrics = consideredMetrics.filter((metric) => metric.critical);
  const bottleneckNodeIds = consideredMetrics
    .filter((metric) => metric.overloaded)
    .map((metric) => metric.id)
    .sort();
  const criticalBottleneckNodeIds = criticalMetrics
    .filter((metric) => metric.overloaded)
    .map((metric) => metric.id)
    .sort();
  const optionalBottleneckNodeIds = bottleneckNodeIds
    .filter((id) => !criticalBottleneckNodeIds.includes(id));
  const hotNodeIds = criticalMetrics
    .filter((metric) => metric.hot && !metric.overloaded)
    .map((metric) => metric.id)
    .sort();
  const minimumHeadroom = criticalMetrics.length
    ? Math.min(...criticalMetrics.map((metric) => 1 - metric.utilization))
    : 0;
  const hourlyCost = [...reachable]
    .map((id) => nodeById.get(id))
    .reduce((sum, node) => sum + node.hourlyCost * node.replicas, 0);

  const warnings = [];
  if (entryNodeIds.length === 0) warnings.push("没有可识别的入口节点");
  if (cycleNodeIds.length > 0) warnings.push("存在环；当前启发式分析只计算无环部分");
  if (disconnectedNodeIds.length > 0) warnings.push("存在未连接到入口的节点");
  if (criticalBottleneckNodeIds.length > 0) warnings.push("至少一个关键节点的估算流量超过配置容量");
  if (optionalBottleneckNodeIds.length > 0) warnings.push("至少一个非关键节点的估算流量超过配置容量");
  if (hotNodeIds.length > 0) warnings.push("至少一个节点的估算利用率达到 80% 以上");

  return {
    scenarioId: scenario.id,
    inputRps: scenario.inputRps,
    entryNodeIds,
    sinkNodeIds,
    criticalSinkNodeIds,
    reachableNodeIds: [...reachable].sort(),
    disconnectedNodeIds,
    cycleNodeIds,
    bottleneckNodeIds,
    criticalBottleneckNodeIds,
    optionalBottleneckNodeIds,
    hotNodeIds,
    minimumHeadroom,
    estimatedLatencyMs,
    estimatedAvailability,
    hourlyCost,
    nodeMetrics: Object.fromEntries([...nodeMetrics.entries()]),
    warnings,
    assumptions: [
      "每条边按 trafficPercent 独立转发流量；分支可代表拆分，也可能代表放大。",
      "副本容量按线性扩展估算，未模拟共享依赖、写入争用或分片热点。",
      "延迟使用确定性排队压力近似，可靠性假设副本故障相互独立。",
      "required=false 的连线不进入关键延迟/可靠性路径；只有关键且没有必需下游的端点决定端到端 SLO。",
    ],
  };
}

function hashSeed(seed) {
  let value = 2166136261;
  for (const character of String(seed)) {
    value ^= character.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function seededRandom(seed) {
  let state = hashSeed(seed) || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function simulateIncident(
  design,
  scenario,
  seed = `${design.title}:${scenario.id}`,
  targetNodeId = null,
) {
  const baseline = analyzeDesign(design, scenario);
  const candidates = baseline.reachableNodeIds
    .map((id) => design.nodes.find((node) => node.id === id))
    .filter((node) => node && node.type !== "client")
    .sort((a, b) => a.id.localeCompare(b.id));

  if (candidates.length === 0) {
    return { seed, failedNodeId: null, mode: "none", baseline, degraded: baseline };
  }

  const random = seededRandom(seed);
  const failed = targetNodeId
    ? candidates.find((node) => node.id === targetNodeId)
    : candidates[Math.floor(random() * candidates.length)];
  if (!failed) {
    throw new Error(`故障目标不是可达服务节点：${targetNodeId}`);
  }
  const degradedDesign = cloneDesign(design);
  const degradedNode = degradedDesign.nodes.find((node) => node.id === failed.id);
  const mode = degradedNode.replicas > 1 ? "one-replica-lost" : "node-unavailable";
  if (degradedNode.replicas > 1) {
    degradedNode.replicas -= 1;
  } else {
    degradedNode.capacityRps = 0;
    degradedNode.availability = 0;
  }

  return {
    seed,
    failedNodeId: failed.id,
    failedNodeCritical: failed.critical !== false,
    mode,
    baseline,
    degraded: analyzeDesign(degradedDesign, scenario),
  };
}
