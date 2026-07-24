#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { analyzeDesign, simulateIncident } from "../src/analyzer.js";
import { resolveScenario } from "../src/catalog.js";
import { documentManifestProtocol } from "../src/document-bundle.js";
import { toMarkdown, toMermaid } from "../src/exporters.js";
import { validateDesign } from "../src/model.js";
import { scoreDesign } from "../src/scoring.js";
import { loadReadingBundle, writeReadingPackage } from "../src/transform.js";
import { VERSION } from "../src/version.js";

const DESIGN_COMMANDS = new Set(["validate", "score", "report", "mermaid", "incident"]);

function usage() {
  return [
    `System Design Workbench ${VERSION}`,
    "",
    "Agent-first document transformation:",
    "  sdw transform <manifest.json> --root <document-root> --output <directory> [--force]",
    "  sdw schema transform",
    "  sdw version",
    "",
    "System design compatibility commands:",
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

function rejectUnknownOptions(args, allowed) {
  const valueOptions = new Set(allowed.filter((item) => item !== "--force"));
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith("--")) continue;
    if (!allowed.includes(item)) throw new Error(`不支持的选项：${item}`);
    if (valueOptions.has(item)) index += 1;
  }
}

function portableError(value) {
  const cwd = process.cwd();
  return String(value).replaceAll(`${cwd}/`, "").replaceAll(cwd, ".");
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

function transformError(error) {
  return {
    schemaVersion: "system-design-workbench.transform-result.v1",
    toolVersion: VERSION,
    ok: false,
    error: {
      code: "transform-failed",
      message: portableError(error.message ?? error),
    },
  };
}

async function runTransform(manifestPath, options) {
  const root = readOption(options, "--root") ?? dirname(resolve(manifestPath));
  const output = readOption(options, "--output");
  if (!output) throw new Error("transform 必须显式提供 --output");
  rejectUnknownOptions(options, ["--root", "--output", "--force"]);
  const bundle = await loadReadingBundle(manifestPath, { root, toolVersion: VERSION });
  const result = await writeReadingPackage(bundle, output, { force: options.includes("--force") });
  const outputDirectory = isAbsolute(output)
    ? basename(resolve(output))
    : output.replaceAll("\\", "/");
  return {
    schemaVersion: "system-design-workbench.transform-result.v1",
    toolVersion: VERSION,
    ok: true,
    outputDirectory,
    stats: result.receipt.stats,
    outputs: result.receipt.outputs,
    receipt: "receipt.json",
  };
}

async function runDesignCommand(command, path, options) {
  const design = await readDesign(path);
  const scenario = resolveScenario(design);
  if (!scenario) throw new Error(`未知场景：${design.scenarioId}`);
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
    rejectUnknownOptions(options, ["--seed", "--node"]);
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
}

const args = process.argv.slice(2);
const [command, path, ...options] = args;

if (command === "--version") {
  console.log(VERSION);
} else if (command === "version" && !path) {
  console.log(JSON.stringify({ name: "system-design-workbench", version: VERSION }, null, 2));
} else if (command === "schema" && path === "transform" && options.length === 0) {
  console.log(JSON.stringify(documentManifestProtocol(), null, 2));
} else if (command === "transform" && path) {
  try {
    console.log(JSON.stringify(await runTransform(path, options), null, 2));
  } catch (error) {
    console.log(JSON.stringify(transformError(error), null, 2));
    process.exitCode = 1;
  }
} else if (DESIGN_COMMANDS.has(command) && path) {
  try {
    await runDesignCommand(command, path, options);
  } catch (error) {
    console.error(portableError(error.message));
    process.exitCode = 1;
  }
} else {
  console.error(usage());
  process.exitCode = 2;
}
