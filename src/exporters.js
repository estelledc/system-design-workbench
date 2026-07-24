function mermaidId(id) {
  return `n_${id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

function mermaidLabel(value) {
  return String(value).replace(/["\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
}

function tableCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function toMermaid(design) {
  const lines = ["flowchart LR"];
  for (const node of design.nodes) {
    const suffix = node.critical === false ? " · optional" : "";
    lines.push(`  ${mermaidId(node.id)}["${mermaidLabel(node.label)}<br/>${node.type}${suffix}"]`);
  }
  for (const edge of design.edges) {
    const label = edge.label || `${edge.trafficPercent}%`;
    const arrow = edge.required === false ? "-.->" : "-->";
    lines.push(`  ${mermaidId(edge.source)} ${arrow}|"${mermaidLabel(label)}"| ${mermaidId(edge.target)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function toJson(design) {
  return `${JSON.stringify(design, null, 2)}\n`;
}

export function toMarkdown(design, scenario, analysis, scoring) {
  const trafficUnit = scenario.trafficUnit ?? "RPS";
  const costUnit = scenario.costUnit ?? "成本单位/小时";
  const lines = [
    `# ${design.title}`,
    "",
    `- 场景：${scenario.title}`,
    `- 输入流量：${scenario.inputRps} ${trafficUnit}`,
    `- 启发式评分：${scoring.score}/${scoring.max}`,
    `- 估算关键路径延迟：${analysis.estimatedLatencyMs.toFixed(1)} ms`,
    `- 估算端到端可用性：${(analysis.estimatedAvailability * 100).toFixed(4)}%`,
    `- 估算成本：${analysis.hourlyCost.toFixed(1)} ${costUnit}`,
    "",
    "> 这些数值来自确定性启发式模型，只用于比较方案和暴露假设，不代表压测或生产承诺。",
    "",
    "## 架构图",
    "",
    "```mermaid",
    toMermaid(design).trimEnd(),
    "```",
    "",
    "## 组件与估算",
    "",
    `| 组件 | 类型 | 关键路径 | 副本 | 流量 ${tableCell(trafficUnit)} | 利用率 | 节点延迟 ms |`,
    "|---|---|---:|---:|---:|---:|---:|",
  ];

  for (const node of design.nodes) {
    const metric = analysis.nodeMetrics[node.id];
    lines.push(
      `| ${tableCell(node.label)} | ${node.type} | ${node.critical === false ? "否" : "是"} | ${node.replicas} | ${metric ? metric.rps.toFixed(1) : "-"} | ${metric ? `${(metric.utilization * 100).toFixed(1)}%` : "-"} | ${metric ? metric.estimatedNodeLatencyMs.toFixed(1) : "-"} |`,
    );
  }

  lines.push("", "## 评分证据", "");
  for (const item of scoring.dimensions) {
    lines.push(`### ${item.title}：${item.score}/${item.max}`, "", item.evidence, "");
    if (item.actions.length) {
      lines.push(...item.actions.map((action) => `- [ ] ${action}`), "");
    }
  }

  lines.push("## 权衡记录", "");
  if (design.tradeoffs.length === 0) {
    lines.push("尚未记录。", "");
  } else {
    design.tradeoffs.forEach((item, index) => {
      lines.push(
        `### ${index + 1}. ${item.decision}`,
        "",
        `- 备选：${item.alternative}`,
        `- 理由：${item.rationale}`,
        "",
      );
    });
  }

  lines.push("## 故障与风险", "");
  if (analysis.warnings.length) lines.push(...analysis.warnings.map((warning) => `- ${warning}`));
  else lines.push("- 当前启发式检查未发现结构性警告；仍需真实压测与故障注入。 ");

  lines.push("", "## 后续思考", "", ...scenario.questions.map((question) => `- ${question}`), "");
  lines.push("## 模型假设", "", ...analysis.assumptions.map((assumption) => `- ${assumption}`), "");
  return `${lines.join("\n")}\n`;
}
