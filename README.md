# LangGraph Internals

Architectural and source-level technical reference for the [LangGraph](https://github.com/langchain-ai/langgraph) Python runtime, audited directly against `langgraph` `1.3.6`, `langgraph-checkpoint` `4.4.2`, and `langgraph-prebuilt` `1.2.0`.

**Live Site:** <https://boljo.github.io/langgraphdocs/>

Coverage spans the full execution stack from public authoring APIs down to runtime data structures and barrier invariants: Bulk Synchronous Parallel (BSP) super-step scheduling on `Pregel`, `BaseChannel` barrier state machines, `StateGraph` schema-to-channel compilation, dynamic `Send` / `Command` control flow, `Checkpoint` persistence and scratchpad-indexed `interrupt()` replay, 8-mode stream multiplexing, per-task retry/cache/timeout policies, hierarchical subgraph composition, `@entrypoint` / `@task` functional lowering, and `ToolNode` ReAct agent execution.

## Progressive-Disclosure Structure

The corpus is organized into **4 architectural layers** spanning **13 sequential concepts** (**26 pages** total). Every concept is split into two reciprocal depth tiers so readers can establish the runtime mental model first or jump straight to exact upstream module paths and call graphs:

- **Tier 1 — Concept Overview** (`docs/index.md` and `docs/<concept>/index.md`): Establishes the architectural mental model with a Mermaid topology diagram, an interactive `# (n)!`-annotated Python mechanism walkthrough, a comparative semantics table, collapsible `Under the Hood` implementation drawers, and a portal card into Tier 2.
- **Tier 2 — Source Internals** (`docs/overview/internals.md` and `docs/<concept>/internals.md`): Provides a symbol-to-module `Source Map` across `libs/langgraph/`, `libs/checkpoint/`, and `libs/prebuilt/`, concrete class layouts (`__slots__`, sentinels, wire contracts, runtime invariants), and a step-by-step execution call graph.

## Curriculum Map

Each cell links the source Markdown file and lists its published route under `https://boljo.github.io/langgraphdocs`:

| # | Layer | Concept | Tier 1 (Concept Overview) | Tier 2 (Source Internals) |
| :--- | :--- | :--- | :--- | :--- |
| `01` | **I. Pregel Runtime Foundation** | Architecture Overview | [`docs/index.md`](docs/index.md) (`/`) | [`docs/overview/internals.md`](docs/overview/internals.md) (`/overview/internals/`) |
| `02` | **I. Pregel Runtime Foundation** | Channels | [`docs/channels/index.md`](docs/channels/index.md) (`/channels/`) | [`docs/channels/internals.md`](docs/channels/internals.md) (`/channels/internals/`) |
| `03` | **I. Pregel Runtime Foundation** | The Super-Step Loop | [`docs/super-step-loop/index.md`](docs/super-step-loop/index.md) (`/super-step-loop/`) | [`docs/super-step-loop/internals.md`](docs/super-step-loop/internals.md) (`/super-step-loop/internals/`) |
| `04` | **II. Graph Authoring & Routing** | State Schemas and Reducers | [`docs/state-schema/index.md`](docs/state-schema/index.md) (`/state-schema/`) | [`docs/state-schema/internals.md`](docs/state-schema/internals.md) (`/state-schema/internals/`) |
| `05` | **II. Graph Authoring & Routing** | Graph to Pregel Compilation | [`docs/compilation/index.md`](docs/compilation/index.md) (`/compilation/`) | [`docs/compilation/internals.md`](docs/compilation/internals.md) (`/compilation/internals/`) |
| `06` | **II. Graph Authoring & Routing** | Send and Command | [`docs/send-and-command/index.md`](docs/send-and-command/index.md) (`/send-and-command/`) | [`docs/send-and-command/internals.md`](docs/send-and-command/internals.md) (`/send-and-command/internals/`) |
| `07` | **III. Persistence, Control & Observation** | Checkpointing and Persistence | [`docs/checkpointing/index.md`](docs/checkpointing/index.md) (`/checkpointing/`) | [`docs/checkpointing/internals.md`](docs/checkpointing/internals.md) (`/checkpointing/internals/`) |
| `08` | **III. Persistence, Control & Observation** | Interrupts, Replay, and Resume | [`docs/interrupts/index.md`](docs/interrupts/index.md) (`/interrupts/`) | [`docs/interrupts/internals.md`](docs/interrupts/internals.md) (`/interrupts/internals/`) |
| `09` | **III. Persistence, Control & Observation** | Streaming | [`docs/streaming/index.md`](docs/streaming/index.md) (`/streaming/`) | [`docs/streaming/internals.md`](docs/streaming/internals.md) (`/streaming/internals/`) |
| `10` | **III. Persistence, Control & Observation** | Retries, Caching, and Timeouts | [`docs/retries-caching-timeouts/index.md`](docs/retries-caching-timeouts/index.md) (`/retries-caching-timeouts/`) | [`docs/retries-caching-timeouts/internals.md`](docs/retries-caching-timeouts/internals.md) (`/retries-caching-timeouts/internals/`) |
| `11` | **IV. Composition & Agent Assembly** | Subgraphs | [`docs/subgraphs/index.md`](docs/subgraphs/index.md) (`/subgraphs/`) | [`docs/subgraphs/internals.md`](docs/subgraphs/internals.md) (`/subgraphs/internals/`) |
| `12` | **IV. Composition & Agent Assembly** | Functional API | [`docs/functional-api/index.md`](docs/functional-api/index.md) (`/functional-api/`) | [`docs/functional-api/internals.md`](docs/functional-api/internals.md) (`/functional-api/internals/`) |
| `13` | **IV. Composition & Agent Assembly** | Prebuilt Agent and End-to-End Trace | [`docs/capstone-react-trace/index.md`](docs/capstone-react-trace/index.md) (`/capstone-react-trace/`) | [`docs/capstone-react-trace/internals.md`](docs/capstone-react-trace/internals.md) (`/capstone-react-trace/internals/`) |

## Repository Layout

```text
langgraphdocs/
├── .github/                      # GitHub Actions CI & Pages workflows, issue forms, and PR template
├── docs/                         # 26 portable Markdown source pages (13 concepts × 2 tiers)
├── public/                       # Static assets (vector directed-graph favicon.svg)
├── scripts/
│   └── verify-build.mjs          # Post-build route, directive, polarity, and link/anchor verifier
├── src/
│   ├── components/               # TopBar, SidebarNav, ConceptHeader, TocRail, ConceptPagination, modals
│   ├── data/
│   │   └── curriculum.ts         # Canonical 4-layer × 13-concept × 26-route registry
│   ├── layouts/
│   │   └── DocLayout.astro       # Light-first HTML shell, client runtime, and Mermaid v11 renderer
│   ├── lib/
│   │   ├── markdown/             # In-memory preprocessor, link resolver, and Unified/Rehype pipeline
│   │   └── shiki.ts              # Dual-theme Shiki Python highlighter with bidirectional annotations
│   ├── pages/
│   │   ├── [...slug].astro       # Static route generator emitting 26 directory-formatted HTML pages
│   │   └── search-index.json.ts  # Static JSON endpoint emitting dist/search-index.json
│   └── styles/                   # Design tokens (tokens.css) and responsive editorial layout (global.css)
└── astro.config.mjs              # Static site config (/langgraphdocs base path, directory URLs)
```

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for a full technical breakdown of the in-memory Markdown compilation pipeline, HAST transformations, client runtime, and build verification invariants.

## Local Development & Verification

Requires **Node.js `24`** (pinned in [`.nvmrc`](.nvmrc); Node.js `>= 22.12.0` is supported via [`package.json`](package.json) `engines`).

Install exact lockfile dependencies and start the local Astro development server:

```bash
npm ci
npm run dev
```

The development server runs at <http://localhost:4321/langgraphdocs/>.

Compile the production static site to `./dist/`, run the post-build integrity suite, and preview the compiled output locally:

```bash
npm run build
npm run verify
npm run preview
```

`npm run verify` ([`scripts/verify-build.mjs`](scripts/verify-build.mjs)) enforces:

- **Three-way route bijection** across [`src/data/curriculum.ts`](src/data/curriculum.ts), `./docs/**/*.md`, and `./dist/**/index.html` (rejecting orphaned Markdown files and missing routes).
- **Dynamic directive compilation parity** per route across `# (n)!` Python code annotations, `??? info` drawers, fenced `mermaid` diagrams, and `!!! abstract` portal cards, with zero leaked raw directives or placeholder tags.
- **Light-first theme polarity** (`<html lang="en" data-theme="light">` and zero `prefers-color-scheme` auto-switching in HTML or inline scripts) and `dist/search-index.json` generation.
- **100% internal link, `#anchor` ID, and static asset integrity** across all compiled HTML routes.

When verifying tooling, compiler, UI, or CI changes that are not intended to modify documentation prose, pass `--frozen-docs` to assert zero uncommitted, untracked, or branch-level diffs under `./docs/`:

```bash
node scripts/verify-build.mjs --frozen-docs
```

## Deployment

- **Continuous Integration** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)): Runs `npm ci`, `npm run build`, and `npm run verify` on pull requests targeting `master` and manual `workflow_dispatch` runs.
- **GitHub Pages Deployment** ([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)): Runs the full build and verification gate on pushes to `master` (and manual dispatches) before publishing `./dist/` to GitHub Pages at <https://boljo.github.io/langgraphdocs/>.

## Contributing

Corrections for upstream LangGraph source drift, coverage updates for newer package releases, diagram refinements, and Astro compiler or UI fixes are welcome.

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for upstream source-grounding rules, the two-tier page anatomy, custom Markdown authoring conventions, and pull request verification steps.
- Read [`ARCHITECTURE.md`](ARCHITECTURE.md) before modifying the Markdown preprocessor, HAST pipeline, styling tokens, or client-side reader scripts.

## License & Attribution

This repository's documentation corpus and Astro site source code are licensed under the [MIT + No Capture License (`MITNC-1.1`)](LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`, `Copyright (c) 2026 Boljo`), a source-available license (not OSI open source).

The audited runtime codebase is the [LangGraph](https://github.com/langchain-ai/langgraph) project by LangChain, Inc. (distributed under the MIT License). This repository is an independent technical reference and is not affiliated with or endorsed by LangChain, Inc.
