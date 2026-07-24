#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { analyzeDesign, simulateIncident } from "../src/analyzer.js";
import { resolveScenario } from "../src/catalog.js";
import { toMarkdown, toMermaid } from "../src/exporters.js";
import { validateDesign } from "../src/model.js";
import { scoreDesign } from "../src/scoring.js";

function usage() {
  return [
    "System Design Workbench CLI",
    "",
    "Usage:",
    "  sdw validate <design.json>",
    "  sdw score <design.json>",
    "  sdw report <design.json>",
    "  sdw mermaid <design.json>",
    "  sdw incident <design.json> [--seed value] [--node node-id]",
  ].join("\n");
}

function readOption(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  if (!args[index + 1] || args[index + 1].startsWith("--")) {
    throw new Error(`${name} 需要一个值`);
  }
  return args[index + 1];
}

async function readDesign(path) {
  let raw;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`无法读取 JSON：${error.message}`);
  }
  const result = validateDesign(raw);
  if (!result.valid) {
    throw new Error(`设计文件不合法：\n- ${result.errors.join("\n- ")}`);
  }
  return result.design;
}

const [command, path, ...options] = process.argv.slice(2);
if (!command || !path || !["validate", "score", "report", "mermaid", "incident"].includes(command)) {
  console.error(usage());
  process.exitCode = 2;
} else {
  try {
    const design = await readDesign(path);
    const scenario = resolveScenario(design);
    if (!scenario) {
      throw new Error(`未知场景：${design.scenarioId}`);
    }
    const analysis = analyzeDesign(design, scenario);
    const scoring = scoreDesign(design, scenario, analysis);

    if (command === "validate") {
      console.log(`valid schema=v${design.schemaVersion} nodes=${design.nodes.length} edges=${design.edges.length}`);
    } else if (command === "score") {
      console.log(JSON.stringify({
        title: design.title,
        scenario: scenario.id,
        score: scoring.score,
        max: scoring.max,
        latencyMs: Number(analysis.estimatedLatencyMs.toFixed(2)),
        availability: Number(analysis.estimatedAvailability.toFixed(8)),
        hourlyCost: Number(analysis.hourlyCost.toFixed(2)),
        bottlenecks: analysis.bottleneckNodeIds,
        nextActions: scoring.nextActions,
        disclaimer: scoring.disclaimer,
      }, null, 2));
    } else if (command === "report") {
      process.stdout.write(toMarkdown(design, scenario, analysis, scoring));
    } else if (command === "mermaid") {
      process.stdout.write(toMermaid(design));
    } else {
      const seed = readOption(options, "--seed") ?? `${design.title}:${scenario.id}`;
      const targetNodeId = readOption(options, "--node");
      const incident = simulateIncident(design, scenario, seed, targetNodeId);
      console.log(JSON.stringify({
        title: design.title,
        scenario: scenario.id,
        seed: incident.seed,
        failedNodeId: incident.failedNodeId,
        failedNodeCritical: incident.failedNodeCritical,
        mode: incident.mode,
        baseline: {
          latencyMs: Number(incident.baseline.estimatedLatencyMs.toFixed(2)),
          availability: Number(incident.baseline.estimatedAvailability.toFixed(8)),
          bottlenecks: incident.baseline.bottleneckNodeIds,
          criticalBottlenecks: incident.baseline.criticalBottleneckNodeIds,
        },
        degraded: {
          latencyMs: Number(incident.degraded.estimatedLatencyMs.toFixed(2)),
          availability: Number(incident.degraded.estimatedAvailability.toFixed(8)),
          bottlenecks: incident.degraded.bottleneckNodeIds,
          criticalBottlenecks: incident.degraded.criticalBottleneckNodeIds,
        },
        disclaimer: "故障结果是确定性学习启发式，不是混沌工程或生产故障证明。",
      }, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
