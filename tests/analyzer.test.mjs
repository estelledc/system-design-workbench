import test from "node:test";
import assert from "node:assert/strict";
import { analyzeDesign, simulateIncident } from "../src/analyzer.js";
import { createStarterDesign, getScenario } from "../src/catalog.js";
import { createEdge } from "../src/model.js";

test("analysis propagates configured traffic percentages deterministically", () => {
  const design = createStarterDesign("url-shortener");
  const analysis = analyzeDesign(design, getScenario(design.scenarioId));
  assert.equal(analysis.nodeMetrics.api.rps, 5000);
  assert.equal(analysis.nodeMetrics.cache.rps, 4500);
  assert.equal(analysis.nodeMetrics.database.rps, 500);
  assert.deepEqual(analysis.cycleNodeIds, []);
  assert.deepEqual(analysis.disconnectedNodeIds, []);
});

test("analysis reports cycles without pretending to evaluate them", () => {
  const design = createStarterDesign("url-shortener");
  design.edges.push(createEdge("database", "api", { id: "cycle" }));
  const analysis = analyzeDesign(design, getScenario(design.scenarioId));
  assert.deepEqual(analysis.cycleNodeIds.sort(), ["api", "cache", "database"]);
  assert.match(analysis.warnings.join("\n"), /存在环/);
});

test("incident selection and degraded result are stable for the same seed", () => {
  const design = createStarterDesign("url-shortener");
  const scenario = getScenario(design.scenarioId);
  const first = simulateIncident(design, scenario, "fixed-seed");
  const second = simulateIncident(design, scenario, "fixed-seed");
  assert.equal(first.failedNodeId, second.failedNodeId);
  assert.equal(first.mode, second.mode);
  assert.deepEqual(first.degraded.bottleneckNodeIds, second.degraded.bottleneckNodeIds);
});
