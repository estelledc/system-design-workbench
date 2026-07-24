import test from "node:test";
import assert from "node:assert/strict";
import { analyzeDesign } from "../src/analyzer.js";
import { createStarterDesign, getScenario } from "../src/catalog.js";
import { toMarkdown, toMermaid } from "../src/exporters.js";
import { scoreDesign } from "../src/scoring.js";

test("Mermaid export is text-first and contains graph relations", () => {
  const design = createStarterDesign("url-shortener");
  const output = toMermaid(design);
  assert.match(output, /^flowchart LR/);
  assert.match(output, /n_client -->/);
  assert.match(output, /90% read/);
});

test("Mermaid export distinguishes optional nodes and paths", () => {
  const design = createStarterDesign("url-shortener");
  design.nodes.find((node) => node.id === "cache").critical = false;
  design.edges.find((edge) => edge.target === "cache").required = false;
  const output = toMermaid(design);
  assert.match(output, /cache · optional/);
  assert.match(output, /n_api -.->\|"90% read"\| n_cache/);
});

test("Markdown report includes assumptions, evidence, and thinking questions", () => {
  const design = createStarterDesign("url-shortener");
  const scenario = getScenario(design.scenarioId);
  const analysis = analyzeDesign(design, scenario);
  const scoring = scoreDesign(design, scenario, analysis);
  const output = toMarkdown(design, scenario, analysis, scoring);
  assert.match(output, /确定性启发式模型/);
  assert.match(output, /## 评分证据/);
  assert.match(output, /## 后续思考/);
  assert.match(output, /```mermaid/);
});
