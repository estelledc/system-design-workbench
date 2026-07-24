import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findScenario, resolveScenario } from "../src/catalog.js";
import { validateDesign } from "../src/model.js";

const fixtureUrl = new URL("../examples/custom-content-pipeline.json", import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));

test("embedded custom scenario is validated and preserved", () => {
  const result = validateDesign(fixture);
  assert.equal(result.valid, true, result.errors.join("\n"));
  assert.equal(result.design.scenario.id, "content-evidence-pipeline");
  assert.equal(result.design.scenario.trafficUnit, "内容变更/s");
  assert.equal(result.design.scenario.costUnit, "维护点/周期");
  assert.equal(resolveScenario(result.design), result.design.scenario);
});

test("custom scenario rejects id mismatch and unsupported component types", () => {
  const invalid = structuredClone(fixture);
  invalid.scenario.id = "different-id";
  invalid.scenario.requiredTypes.push("magic-box");
  const result = validateDesign(invalid);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), /不受支持/);
  assert.match(result.errors.join("\n"), /必须与 scenarioId 一致/);
});

test("scenario resolver distinguishes built-in, embedded, and unknown designs", () => {
  assert.equal(findScenario("url-shortener")?.id, "url-shortener");
  assert.equal(resolveScenario({ scenarioId: "missing" }), null);
  assert.equal(resolveScenario({
    scenarioId: "embedded",
    scenario: { id: "embedded", title: "Embedded" },
  })?.title, "Embedded");
});

test("CLI scores a portable custom scenario", () => {
  const cli = fileURLToPath(new URL("../bin/sdw.mjs", import.meta.url));
  const fixturePath = fileURLToPath(fixtureUrl);
  const result = spawnSync(process.execPath, [cli, "score", fixturePath], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.scenario, "content-evidence-pipeline");
  assert.equal(payload.score, 100);
  assert.deepEqual(payload.bottlenecks, []);
});

test("CLI runs a deterministic targeted incident", () => {
  const cli = fileURLToPath(new URL("../bin/sdw.mjs", import.meta.url));
  const fixturePath = fileURLToPath(fixtureUrl);
  const args = [cli, "incident", fixturePath, "--seed", "fixture", "--node", "builder"];
  const first = spawnSync(process.execPath, args, { encoding: "utf8" });
  const second = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
  const payload = JSON.parse(first.stdout);
  assert.equal(payload.failedNodeId, "builder");
  assert.equal(payload.mode, "one-replica-lost");
  assert.match(payload.disclaimer, /启发式/);
});
