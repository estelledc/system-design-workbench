import test from "node:test";
import assert from "node:assert/strict";
import { analyzeDesign } from "../src/analyzer.js";
import { createStarterDesign, getScenario } from "../src/catalog.js";
import { scoreDesign } from "../src/scoring.js";

test("score exposes five transparent dimensions totaling 100", () => {
  const design = createStarterDesign("url-shortener");
  const scenario = getScenario(design.scenarioId);
  const result = scoreDesign(design, scenario, analyzeDesign(design, scenario));
  assert.equal(result.dimensions.length, 5);
  assert.equal(result.dimensions.reduce((sum, item) => sum + item.max, 0), 100);
  assert.equal(result.score, result.dimensions.reduce((sum, item) => sum + item.score, 0));
  assert.match(result.disclaimer, /启发式/);
});

test("complete checklists and tradeoffs improve decision evidence score", () => {
  const design = createStarterDesign("url-shortener");
  const scenario = getScenario(design.scenarioId);
  const before = scoreDesign(design, scenario, analyzeDesign(design, scenario));
  design.tradeoffs.push({
    id: "second",
    decision: "多副本",
    alternative: "单副本",
    rationale: "故障时保留服务能力。",
  });
  design.checklist.deepDive = true;
  design.checklist.failureReview = true;
  const after = scoreDesign(design, scenario, analyzeDesign(design, scenario));
  assert.ok(after.score > before.score);
});
