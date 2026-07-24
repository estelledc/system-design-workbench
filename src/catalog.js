import { createEdge, createEmptyDesign, createNode } from "./model.js";

export const SCENARIOS = Object.freeze([
  {
    id: "url-shortener",
    title: "短链接服务",
    summary: "设计一个读多写少、支持自定义别名和过期策略的短链接系统。",
    inputRps: 5000,
    trafficUnit: "RPS",
    targetLatencyMs: 250,
    targetAvailability: 0.999,
    maxHourlyCost: 320,
    costUnit: "成本单位/小时",
    requiredTypes: ["service", "database", "cache"],
    requirements: [
      "生成短链接并重定向到原地址",
      "热点链接不能压垮主存储",
      "明确别名冲突、过期与滥用处理",
    ],
    questions: [
      "读写比和链接保存年限如何改变存储选择？",
      "缓存击穿或主库故障时，重定向链路怎样降级？",
      "全局唯一 ID、随机码与预生成码分别有什么代价？",
    ],
  },
  {
    id: "notification-pipeline",
    title: "通知投递流水线",
    summary: "设计一个支持站内信、邮件与推送的异步通知系统。",
    inputRps: 2000,
    trafficUnit: "RPS",
    targetLatencyMs: 1500,
    targetAvailability: 0.995,
    maxHourlyCost: 520,
    costUnit: "成本单位/小时",
    requiredTypes: ["service", "queue", "worker", "database"],
    requirements: [
      "生产者快速返回，投递可异步完成",
      "至少一次投递下保持业务幂等",
      "处理重试、死信、限速和用户偏好",
    ],
    questions: [
      "消息重复、乱序和永久失败分别在哪里处理？",
      "积压速度超过消费速度时，先扩容还是先降级？",
      "如何区分接受请求、进入队列和最终送达三个 SLO？",
    ],
  },
  {
    id: "ai-gateway",
    title: "多模型 AI 网关",
    summary: "设计一个支持流式响应、配额、路由和结果缓存的模型网关。",
    inputRps: 100,
    trafficUnit: "RPS",
    targetLatencyMs: 2500,
    targetAvailability: 0.99,
    maxHourlyCost: 1100,
    costUnit: "成本单位/小时",
    requiredTypes: ["api_gateway", "service", "ai_model"],
    requirements: [
      "按租户执行鉴权、预算和并发限制",
      "在多模型之间路由并支持可解释降级",
      "记录首 token、完整响应、错误率和单位请求成本",
    ],
    questions: [
      "缓存键怎样避免跨租户或跨提示词泄漏？",
      "首 token 延迟与总完成时间应该如何分别优化？",
      "模型限流、超时和内容安全失败时，降级策略是什么？",
    ],
  },
]);

export function getScenario(id) {
  return SCENARIOS.find((scenario) => scenario.id === id) ?? SCENARIOS[0];
}

export function findScenario(id) {
  return SCENARIOS.find((scenario) => scenario.id === id) ?? null;
}

export function resolveScenario(design) {
  if (design.scenario?.id === design.scenarioId) return design.scenario;
  return findScenario(design.scenarioId);
}

function starterUrlShortener() {
  const design = createEmptyDesign("url-shortener");
  design.title = "短链接服务初稿";
  design.nodes = [
    createNode("client", { id: "client", x: 40, y: 250 }),
    createNode("load_balancer", { id: "lb", x: 230, y: 250, replicas: 2 }),
    createNode("service", { id: "api", label: "短链 API", x: 430, y: 250, replicas: 3 }),
    createNode("cache", { id: "cache", x: 650, y: 120, replicas: 2 }),
    createNode("database", { id: "database", x: 650, y: 380, replicas: 3, capacityRps: 2500 }),
  ];
  design.edges = [
    createEdge("client", "lb", { id: "edge-client-lb" }),
    createEdge("lb", "api", { id: "edge-lb-api" }),
    createEdge("api", "cache", { id: "edge-api-cache", trafficPercent: 90, label: "90% read" }),
    createEdge("api", "database", { id: "edge-api-db", trafficPercent: 10, label: "miss/write" }),
  ];
  design.tradeoffs = [
    {
      id: "tradeoff-cache",
      decision: "缓存热点重定向结果",
      alternative: "每次读取主数据库",
      rationale: "降低读延迟和数据库压力，但接受短时间陈旧并需要处理击穿。",
    },
  ];
  return design;
}

function starterNotification() {
  const design = createEmptyDesign("notification-pipeline");
  design.title = "通知流水线初稿";
  design.nodes = [
    createNode("client", { id: "producer", label: "业务服务", x: 30, y: 250 }),
    createNode("service", { id: "ingest", label: "通知接入", x: 220, y: 250, replicas: 2 }),
    createNode("queue", { id: "queue", x: 420, y: 250, replicas: 3 }),
    createNode("worker", { id: "worker", x: 620, y: 250, replicas: 4 }),
    createNode("database", { id: "delivery-log", label: "投递记录", x: 820, y: 250, replicas: 2 }),
  ];
  design.edges = [
    createEdge("producer", "ingest", { id: "edge-producer-ingest" }),
    createEdge("ingest", "queue", { id: "edge-ingest-queue" }),
    createEdge("queue", "worker", { id: "edge-queue-worker" }),
    createEdge("worker", "delivery-log", { id: "edge-worker-log" }),
  ];
  return design;
}

function starterAiGateway() {
  const design = createEmptyDesign("ai-gateway");
  design.title = "AI 网关初稿";
  design.nodes = [
    createNode("client", { id: "client", x: 30, y: 250 }),
    createNode("api_gateway", { id: "gateway", x: 220, y: 250, replicas: 2 }),
    createNode("service", { id: "router", label: "模型路由", x: 420, y: 250, replicas: 2 }),
    createNode("cache", { id: "semantic-cache", label: "语义缓存", x: 620, y: 100, replicas: 2 }),
    createNode("ai_model", { id: "model", label: "模型提供方", x: 620, y: 390, replicas: 3 }),
  ];
  design.edges = [
    createEdge("client", "gateway", { id: "edge-client-gateway" }),
    createEdge("gateway", "router", { id: "edge-gateway-router" }),
    createEdge("router", "semantic-cache", { id: "edge-router-cache", trafficPercent: 20 }),
    createEdge("router", "model", { id: "edge-router-model", trafficPercent: 80 }),
  ];
  return design;
}

export function createStarterDesign(scenarioId) {
  if (scenarioId === "notification-pipeline") return starterNotification();
  if (scenarioId === "ai-gateway") return starterAiGateway();
  return starterUrlShortener();
}
