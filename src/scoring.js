function dimension(id, title, score, max, evidence, actions = []) {
  return { id, title, score: Math.max(0, Math.min(max, Math.round(score))), max, evidence, actions };
}

export function scoreDesign(design, scenario, analysis) {
  const costUnit = scenario.costUnit ?? "成本单位/小时";
  const reachableTypes = new Set(
    analysis.reachableNodeIds
      .map((id) => design.nodes.find((node) => node.id === id)?.type)
      .filter(Boolean),
  );
  const missingTypes = scenario.requiredTypes.filter((type) => !reachableTypes.has(type));
  const requiredCoverage = scenario.requiredTypes.length
    ? (scenario.requiredTypes.length - missingTypes.length) / scenario.requiredTypes.length
    : 1;
  const framingScore = requiredCoverage * 14
    + (design.checklist.requirements ? 3 : 0)
    + (design.checklist.estimates ? 3 : 0);
  const framingActions = [];
  if (missingTypes.length) framingActions.push(`补充并连接必需组件：${missingTypes.join(", ")}`);
  if (!design.checklist.requirements) framingActions.push("先澄清功能与非功能需求");
  if (!design.checklist.estimates) framingActions.push("记录流量、存储与带宽估算");

  const hasClient = design.nodes.some((node) => node.type === "client");
  const hasFlow = analysis.entryNodeIds.length > 0 && analysis.sinkNodeIds.length > 0 && design.edges.length > 0;
  const topologyScore = (hasClient ? 4 : 0)
    + (hasFlow ? 4 : 0)
    + (analysis.cycleNodeIds.length === 0 ? 6 : 0)
    + (analysis.disconnectedNodeIds.length === 0 ? 6 : 0);
  const topologyActions = [];
  if (!hasClient) topologyActions.push("增加明确的客户端入口");
  if (!hasFlow) topologyActions.push("建立从入口到终点的有效数据流");
  if (analysis.cycleNodeIds.length) topologyActions.push("解释或移除当前分析不支持的环");
  if (analysis.disconnectedNodeIds.length) topologyActions.push("连接或删除孤立节点");

  const criticalBottlenecks = analysis.criticalBottleneckNodeIds ?? analysis.bottleneckNodeIds;
  let capacityScore = Math.max(0, 12 - criticalBottlenecks.length * 4);
  if (analysis.minimumHeadroom >= 0.2) capacityScore += 8;
  else if (analysis.minimumHeadroom >= 0) capacityScore += 4;
  const capacityActions = [];
  if (criticalBottlenecks.length) {
    capacityActions.push(`处理关键容量瓶颈：${criticalBottlenecks.join(", ")}`);
  }
  if (analysis.minimumHeadroom < 0.2) capacityActions.push("为峰值、重试和故障保留至少 20% 估算余量");

  const latencyPass = analysis.estimatedLatencyMs > 0
    && analysis.estimatedLatencyMs <= scenario.targetLatencyMs;
  const availabilityPass = analysis.estimatedAvailability >= scenario.targetAvailability;
  const resilienceScore = (latencyPass ? 10 : 0) + (availabilityPass ? 10 : 0);
  const resilienceActions = [];
  if (!latencyPass) resilienceActions.push(`把估算延迟压到 ${scenario.targetLatencyMs} ms 以内`);
  if (!availabilityPass) {
    resilienceActions.push(`解释如何达到 ${(scenario.targetAvailability * 100).toFixed(3)}% 可用性目标`);
  }

  const completeTradeoffs = design.tradeoffs.filter(
    (item) => item.decision && item.alternative && item.rationale,
  ).length;
  const budgetScore = analysis.hourlyCost <= scenario.maxHourlyCost ? 8 : 0;
  const tradeoffScore = Math.min(8, completeTradeoffs * 4);
  const reviewScore = (design.checklist.deepDive ? 2 : 0) + (design.checklist.failureReview ? 2 : 0);
  const decisionScore = budgetScore + tradeoffScore + reviewScore;
  const decisionActions = [];
  if (!budgetScore) decisionActions.push(`把估算成本压到 ${scenario.maxHourlyCost} ${costUnit} 以内或解释超支`);
  if (completeTradeoffs < 2) decisionActions.push("至少记录两条“选择—备选—理由”权衡证据");
  if (!design.checklist.deepDive) decisionActions.push("选择一个瓶颈做深入设计");
  if (!design.checklist.failureReview) decisionActions.push("完成一次故障推演并记录恢复路径");

  const dimensions = [
    dimension(
      "framing",
      "需求与估算",
      framingScore,
      20,
      `必需组件覆盖 ${scenario.requiredTypes.length - missingTypes.length}/${scenario.requiredTypes.length}`,
      framingActions,
    ),
    dimension(
      "topology",
      "拓扑完整性",
      topologyScore,
      20,
      `环 ${analysis.cycleNodeIds.length}，孤立节点 ${analysis.disconnectedNodeIds.length}`,
      topologyActions,
    ),
    dimension(
      "capacity",
      "容量与余量",
      capacityScore,
      20,
      `关键瓶颈 ${criticalBottlenecks.length}，最小余量 ${(analysis.minimumHeadroom * 100).toFixed(1)}%`,
      capacityActions,
    ),
    dimension(
      "resilience",
      "延迟与可靠性",
      resilienceScore,
      20,
      `${analysis.estimatedLatencyMs.toFixed(1)} ms，${(analysis.estimatedAvailability * 100).toFixed(4)}%`,
      resilienceActions,
    ),
    dimension(
      "decisions",
      "成本与权衡证据",
      decisionScore,
      20,
      `${analysis.hourlyCost.toFixed(1)} ${costUnit}，完整权衡 ${completeTradeoffs}`,
      decisionActions,
    ),
  ];
  const score = dimensions.reduce((sum, item) => sum + item.score, 0);

  return {
    score,
    max: 100,
    dimensions,
    nextActions: dimensions.flatMap((item) => item.actions).slice(0, 6),
    disclaimer: "分数是透明、可重复的学习启发式，不是生产架构认证或容量证明。",
  };
}
