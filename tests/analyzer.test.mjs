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

test("optional sinks can fail without collapsing the critical end-to-end SLO", () => {
  const design = createStarterDesign("url-shortener");
  const cache = design.nodes.find((node) => node.id === "cache");
  cache.critical = false;
  cache.replicas = 1;
  design.edges.find((edge) => edge.target === "cache").required = false;
  const scenario = getScenario(design.scenarioId);
  const incident = simulateIncident(design, scenario, "optional", "cache");
  assert.equal(incident.failedNodeCritical, false);
  assert.equal(
    incident.degraded.estimatedAvailability,
    incident.baseline.estimatedAvailability,
  );
  assert.deepEqual(incident.degraded.criticalBottleneckNodeIds, []);
  assert.deepEqual(incident.degraded.optionalBottleneckNodeIds, ["cache"]);
});

test("a critical node remains an SLO endpoint when it only emits optional work", () => {
  const design = createStarterDesign("url-shortener");
  for (const id of ["cache", "database"]) {
    design.nodes.find((node) => node.id === id).critical = false;
    design.edges.find((edge) => edge.target === id).required = false;
  }
  const analysis = analyzeDesign(design, getScenario(design.scenarioId));
  assert.deepEqual(analysis.sinkNodeIds, ["cache", "database"]);
  assert.deepEqual(analysis.criticalSinkNodeIds, ["api"]);
  assert.equal(
    analysis.estimatedAvailability,
    analysis.nodeMetrics.api.pathAvailability,
  );
});

test("observability nodes are valid targeted incident candidates", () => {
  const design = createStarterDesign("url-shortener");
  design.nodes.push({
    id: "receipt",
    type: "observability",
    label: "Receipt",
    x: 850,
    y: 600,
    capacityRps: 10000,
    latencyMs: 2,
    replicas: 1,
    availability: 0.99,
    hourlyCost: 1,
    critical: true,
    notes: "",
  });
  design.edges.push(createEdge("api", "receipt", { id: "edge-api-receipt" }));
  const incident = simulateIncident(
    design,
    getScenario(design.scenarioId),
    "receipt",
    "receipt",
  );
  assert.equal(incident.failedNodeId, "receipt");
  assert.equal(incident.failedNodeCritical, true);
  assert.equal(incident.degraded.estimatedAvailability, 0);
});
