#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { analyzeDesign } from "../src/analyzer.js";
import { getScenario } from "../src/catalog.js";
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
  ].join("\n");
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

const [command, path] = process.argv.slice(2);
if (!command || !path || !["validate", "score", "report", "mermaid"].includes(command)) {
  console.error(usage());
  process.exitCode = 2;
} else {
  try {
    const design = await readDesign(path);
    const scenario = getScenario(design.scenarioId);
    if (scenario.id !== design.scenarioId) {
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
    } else {
      process.stdout.write(toMermaid(design));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
