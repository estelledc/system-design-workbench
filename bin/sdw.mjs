#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { analyzeDesign, simulateIncident } from "../src/analyzer.js";
import { resolveScenario } from "../src/catalog.js";
import { documentManifestProtocol } from "../src/document-bundle.js";
import { toMarkdown, toMermaid } from "../src/exporters.js";
import { validateDesign } from "../src/model.js";
import { scoreDesign } from "../src/scoring.js";
import {
  assertReadingPackageDestinationAllowed,
  inspectReadingPackageDestination,
  loadReadingBundle,
  READING_PACKAGE_OUTPUTS,
  writeReadingPackage,
} from "../src/transform.js";
import { VERSION } from "../src/version.js";

const DESIGN_COMMANDS = new Set(["validate", "score", "report", "mermaid", "incident"]);

function usage() {
  return [
    `System Design Workbench ${VERSION}`,
    "",
    "Agent-first document transformation:",
    "  sdw plan <manifest.json> --root <document-root> --output <directory> [--force]",
    "  sdw transform <manifest.json> --root <document-root> --output <directory> [--force]",
    "  sdw schema plan",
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

function parseDocumentOptions(args) {
  const parsed = { root: null, output: null, force: false };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith("--")) throw new Error("不支持游离位置参数");
    if (!["--root", "--output", "--force"].includes(item)) {
      throw new Error(`不支持的选项：${item}`);
    }
    if (seen.has(item)) throw new Error(`选项不可重复：${item}`);
    seen.add(item);
    if (item === "--force") {
      parsed.force = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${item} 需要一个值`);
    parsed[item === "--root" ? "root" : "output"] = value;
    index += 1;
  }
  return parsed;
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

async function evaluateDesign(path) {
  const design = await readDesign(path);
  const scenario = resolveScenario(design);
  if (!scenario) throw new Error(`未知场景：${design.scenarioId}`);
  const analysis = analyzeDesign(design, scenario);
  const scoring = scoreDesign(design, scenario, analysis);
  return { design, scenario, analysis, scoring };
}

function validateError(message) {
  return {
    schemaVersion: "system-design-workbench.validate-result.v1",
    toolVersion: VERSION,
    ok: false,
    error: { code: "validate-failed", message },
  };
}

function parseJsonValidateArgs(args) {
  if (args.filter((item) => item === "--json").length !== 1) return null;
  const paths = args.filter((item) => item !== "--json");
  if (paths.length !== 1 || paths[0].startsWith("--")) return null;
  return paths[0];
}

async function runJsonValidate(args) {
  const designPath = parseJsonValidateArgs(args);
  if (!designPath) {
    return validateError("参数无效：需要且仅需要一个设计文件。");
  }
  try {
    const { design } = await evaluateDesign(designPath);
    return {
      schemaVersion: "system-design-workbench.validate-result.v1",
      toolVersion: VERSION,
      ok: true,
      designSchemaVersion: design.schemaVersion,
      nodeCount: design.nodes.length,
      edgeCount: design.edges.length,
    };
  } catch {
    return validateError("设计文件读取或验证失败。");
  }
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

function planError(error) {
  return {
    schemaVersion: "system-design-workbench.plan-result.v1",
    toolVersion: VERSION,
    ok: false,
    error: {
      code: "plan-failed",
      message: portableError(error.message ?? error),
    },
  };
}

function portableOutputDirectory(output) {
  return isAbsolute(output)
    ? basename(resolve(output))
    : output.replaceAll("\\", "/");
}

function planResultSchema() {
  const plannedOutputs = READING_PACKAGE_OUTPUTS.map((name) => ({ const: name }));
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "system-design-workbench.plan-result.v1",
    title: "Successful read-only plan result",
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "toolVersion",
      "ok",
      "inputValidation",
      "destinationInspected",
      "observationScope",
      "writesPerformed",
      "receiptWritten",
      "outputDirectory",
      "stats",
      "sources",
      "plannedOutputs",
      "collisions",
      "wouldOverwrite",
    ],
    properties: {
      schemaVersion: { const: "system-design-workbench.plan-result.v1" },
      toolVersion: { type: "string", minLength: 1 },
      ok: { const: true },
      inputValidation: { const: "passed" },
      destinationInspected: { const: true },
      observationScope: { const: "single-destination-observation" },
      writesPerformed: { const: false },
      receiptWritten: { const: false },
      outputDirectory: { type: "string" },
      stats: {
        type: "object",
        additionalProperties: false,
        required: [
          "documentCount",
          "sourceBytes",
          "characterCount",
          "readingMinutes",
          "sectionCount",
        ],
        properties: {
          documentCount: { type: "integer", minimum: 1 },
          sourceBytes: { type: "integer", minimum: 0 },
          characterCount: { type: "integer", minimum: 0 },
          readingMinutes: { type: "integer", minimum: 1 },
          sectionCount: { type: "integer", minimum: 0 },
        },
      },
      sources: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "path", "sha256", "bytes"],
          properties: {
            id: {
              type: "string",
              pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$",
            },
            path: { type: "string", minLength: 1 },
            sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
            bytes: { type: "integer", minimum: 0 },
          },
        },
      },
      plannedOutputs: {
        type: "array",
        prefixItems: plannedOutputs,
        items: false,
        minItems: plannedOutputs.length,
        maxItems: plannedOutputs.length,
      },
      collisions: {
        type: "array",
        uniqueItems: true,
        items: { enum: [...READING_PACKAGE_OUTPUTS] },
      },
      wouldOverwrite: { type: "boolean" },
    },
  };
}

async function runPlan(manifestPath, options) {
  if (!manifestPath || manifestPath.startsWith("--")) {
    throw new Error("plan 必须提供 manifest");
  }
  const parsed = parseDocumentOptions(options);
  const root = parsed.root ?? dirname(resolve(manifestPath));
  if (!parsed.output) throw new Error("plan 必须显式提供 --output");
  const bundle = await loadReadingBundle(manifestPath, { root, toolVersion: VERSION });
  const destination = await inspectReadingPackageDestination(parsed.output);
  assertReadingPackageDestinationAllowed(destination, parsed);
  return {
    schemaVersion: "system-design-workbench.plan-result.v1",
    toolVersion: VERSION,
    ok: true,
    inputValidation: "passed",
    destinationInspected: true,
    observationScope: "single-destination-observation",
    writesPerformed: false,
    receiptWritten: false,
    outputDirectory: portableOutputDirectory(parsed.output),
    stats: bundle.stats,
    sources: bundle.documents.map((document) => ({
      id: document.id,
      path: document.source,
      sha256: document.sourceHash,
      bytes: document.sourceBytes,
    })),
    plannedOutputs: [...READING_PACKAGE_OUTPUTS],
    collisions: destination.collisions,
    wouldOverwrite: destination.collisions.length > 0,
  };
}

async function runTransform(manifestPath, options) {
  const parsed = parseDocumentOptions(options);
  const root = parsed.root ?? dirname(resolve(manifestPath));
  const output = parsed.output;
  if (!output) throw new Error("transform 必须显式提供 --output");
  const bundle = await loadReadingBundle(manifestPath, { root, toolVersion: VERSION });
  const result = await writeReadingPackage(bundle, output, { force: parsed.force });
  const outputDirectory = portableOutputDirectory(output);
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
  const { design, scenario, analysis, scoring } = await evaluateDesign(path);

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
} else if (command === "schema" && path === "plan" && options.length === 0) {
  console.log(JSON.stringify(planResultSchema(), null, 2));
} else if (command === "schema" && path === "transform" && options.length === 0) {
  console.log(JSON.stringify(documentManifestProtocol(), null, 2));
} else if (command === "validate" && args.slice(1).includes("--json")) {
  const result = await runJsonValidate(args.slice(1));
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} else if (command === "plan") {
  try {
    console.log(JSON.stringify(await runPlan(path, options), null, 2));
  } catch (error) {
    console.log(JSON.stringify(planError(error), null, 2));
    process.exitCode = 1;
  }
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
