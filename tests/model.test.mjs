import test from "node:test";
import assert from "node:assert/strict";
import { createEdge, createEmptyDesign, createNode, validateDesign } from "../src/model.js";

test("validateDesign normalizes supported fields and strips unknown runtime data", () => {
  const design = createEmptyDesign();
  design.nodes = [createNode("client", { id: "client", secret: "ignored" })];
  design.edges = [];
  design.unknown = "ignored";

  const result = validateDesign(design);
  assert.equal(result.valid, true);
  assert.equal("unknown" in result.design, false);
  assert.equal("secret" in result.design.nodes[0], false);
});

test("validateDesign rejects dangling and self-loop edges", () => {
  const design = createEmptyDesign();
  design.nodes = [createNode("service", { id: "service" })];
  design.edges = [
    createEdge("service", "missing", { id: "dangling" }),
    createEdge("service", "service", { id: "self-loop" }),
  ];

  const result = validateDesign(design);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /target 不存在/);
  assert.match(result.errors.join("\n"), /不能自环/);
});

test("validateDesign requires complete tradeoff evidence", () => {
  const design = createEmptyDesign();
  design.tradeoffs = [{ id: "x", decision: "cache", alternative: "database", rationale: "" }];
  const result = validateDesign(design);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /需要 decision、alternative 和 rationale/);
});

test("critical node and required edge semantics survive validation", () => {
  const design = createEmptyDesign();
  design.nodes = [
    createNode("client", { id: "client" }),
    createNode("cache", { id: "optional-cache", critical: false }),
  ];
  design.edges = [createEdge("client", "optional-cache", { required: false })];
  const result = validateDesign(design);
  assert.equal(result.valid, true, result.errors.join("\n"));
  assert.equal(result.design.nodes[1].critical, false);
  assert.equal(result.design.edges[0].required, false);
});

test("critical and required flags reject non-boolean input", () => {
  const design = createEmptyDesign();
  design.nodes = [createNode("client", { id: "client" })];
  design.nodes[0].critical = "false";
  design.edges = [{
    id: "bad-edge",
    source: "client",
    target: "client",
    trafficPercent: 100,
    required: "false",
  }];
  const result = validateDesign(design);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /critical 必须是布尔值/);
  assert.match(result.errors.join("\n"), /required 必须是布尔值/);
});
