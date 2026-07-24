# System Design Workbench contributor guide

- Keep the project offline-first and dependency-light.
- Treat JSON designs as the source of truth; rendered diagrams and reports are derived artifacts.
- Label simulations and scores as deterministic heuristics, not production capacity proofs.
- Do not copy content or source from research repositories with no license, ND terms, or restrictive licenses.
- Add or update Node tests for changes to schema validation, analysis, scoring, or export behavior.
- Run `npm test` and `npm run check` before handoff.
