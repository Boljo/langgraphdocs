# LangGraph Internals

Architectural and source-level technical reference for the [LangGraph](https://github.com/langchain-ai/langgraph) Python runtime, audited against `langgraph 1.3.6`, `langgraph-checkpoint 4.4.2`, and `langgraph-prebuilt 1.2.0`.

**Live site:** <https://boljo.github.io/langgraphdocs/>

## What's Inside

The reference covers 13 concepts across 4 layers (26 pages in [`docs/`](docs/)), with two pages per concept:

- **Concept Overview** — runtime mental model, architecture diagram, and annotated Python walkthrough.
- **Source Internals** — upstream symbol map, data structures, invariants, and execution call graph.

1. **Pregel Runtime Foundation** — Architecture Overview · Channels · The Super-Step Loop
2. **Graph Authoring & Routing** — State Schemas and Reducers · Graph to Pregel Compilation · Send and Command
3. **Persistence, Control & Observation** — Checkpointing and Persistence · Interrupts, Replay, and Resume · Streaming · Retries, Caching, and Timeouts
4. **Composition & Agent Assembly** — Subgraphs · Functional API · Prebuilt Agent and End-to-End Trace

## Local Development

Requires **Node.js 24** (`>= 22.12.0`).

```bash
npm ci
npm run dev      # http://localhost:4321/langgraphdocs/
```

Build and verify the static site:

```bash
npm run build
npm run verify
```

## Contributing

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — authoring rules and pull request checks.
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — Astro static build and Markdown compiler internals.

## License

Copyright © 2026 Boljo. Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE) (`LicenseRef-MITNC-1.1`) — source-available, not OSI open source.

[LangGraph](https://github.com/langchain-ai/langgraph) is developed by LangChain, Inc. under the MIT License. This repository is an independent technical reference and is not affiliated with or endorsed by LangChain, Inc.
