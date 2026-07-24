# Contributing

## Development

```bash
npm install --ignore-scripts
npm run dev
npm run check
```

The project intentionally has no runtime dependencies. Before adding one, show the current user-facing requirement, why platform APIs are insufficient, the license and security impact, and the smallest rollback path.

## Change gates

| Change | Minimum evidence |
|---|---|
| Schema or import validation | malformed and valid fixture tests |
| Traffic, latency, availability, or incident semantics | deterministic analyzer tests and updated assumptions |
| Scoring rule | exact dimension test and migration note if historical scores change |
| Export | deterministic snapshot assertions |
| Document transformation | valid/error JSON envelopes, traversal/symlink rejection, overwrite protection, and escaped HTML |
| Browser interaction | keyboard path plus manual browser check |
| Scenario content | original wording, explicit constraints, and review questions |

Do not describe a passing build as proof of production capacity or architecture quality.
