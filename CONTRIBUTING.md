# Contributing

Fixes for technical inaccuracies, updates for newer LangGraph releases, diagram improvements, and Astro site fixes are welcome.

## Source Accuracy

Verify every technical claim directly against the [`langchain-ai/langgraph`](https://github.com/langchain-ai/langgraph) Python source at the pinned versions:

- `langgraph 1.3.6` — `libs/langgraph/`
- `langgraph-checkpoint 4.4.2` — `libs/checkpoint/`
- `langgraph-prebuilt 1.2.0` — `libs/prebuilt/`

Cite module paths and symbols in backticks (e.g., `libs/langgraph/langgraph/pregel/_algo.py` or `pregel/_algo.py::apply_writes`). The build auto-links verified citations to GitHub at tag `1.3.6` — do not write raw `github.com/langchain-ai/langgraph` links in `docs/`.

## Page Structure

Every `.md` file in `docs/` must be registered in [`src/data/curriculum.ts`](src/data/curriculum.ts).

### Tier 1 — Concept Overview (`docs/index.md`, `docs/<concept>/index.md`)

- `# Concept Title` followed by a one-paragraph summary
- `## Conceptual Model` — framing + Mermaid architecture flowchart
- `## Core Mechanism` — `# (n)!`-annotated Python walkthrough + comparison table
- `## Under the Hood` — two or more `??? info "Under the hood: ..."` drawers
- `## Companion Internals` — `!!! abstract "Source-Level Reference"` link to `internals.md` (`overview/internals.md` in `docs/index.md`)

### Tier 2 — Source Internals (`docs/overview/internals.md`, `docs/<concept>/internals.md`)

- `# Concept Title — Internals`, `[← Concept Title](index.md)` back-link (`../index.md` in `docs/overview/internals.md`), and a one-paragraph module summary
- `## Source Map` — `| Symbol | Location | Responsibility |` table
- `## Data Structures, Types, and Invariants` — `# (n)!`-annotated Python excerpts + invariants
- `## Execution Walkthrough and Call Graph` — Mermaid diagram + numbered call trace

## Markdown Syntax

**Code annotations (`# (n)!`)** — Mark lines in a Python block with unique `# (1)!`, `# (2)!`, followed immediately by a matching numbered list:

````markdown
```python
def step(state: State, runtime: Runtime[Deps]) -> dict[str, str]:  # (1)!
    return {"out": runtime.execution_info.task_id}
```

1. Signature inspection in `libs/langgraph/langgraph/_internal/_runnable.py` injects `Runtime[Deps]`.
````

**Collapsible drawers (`??? info`)** — Indent the entire body (including nested code blocks, lists, and tables) by **4 spaces**:

```markdown
??? info "Under the hood: Fresh intra-task reads"
    `ChannelRead.do_read(..., fresh=True)` calls `pregel/_algo.py::local_read` to replay
    uncommitted `task.writes` onto cloned channels.
```

**Tier 2 link card (`!!! abstract`)** — Close every Tier 1 page with a 4-space-indented link block:

```markdown
## Companion Internals

!!! abstract "Source-Level Reference"
    See [The Super-Step Loop — Internals](internals.md) for the source map, data structures, and call graph.
```

**Other rules:**

- **Mermaid labels**: Double-quote labels containing `()`, `[]`, `:`, `->`, or `;` (e.g., `CSG["CompiledStateGraph(Pregel)"]`).
- **Internal links**: Use relative `.md` links inside `docs/` (e.g., `[Channels](../channels/index.md)`), never `/langgraphdocs/...`.
- **Headings & drawer titles**: Plain text only — no links, backticks, or inner `"` quotes in `#` headings or `??? info` titles.
- **Formatting**: Keep `LF` (`\n`) line endings across all files (see [`.editorconfig`](.editorconfig)).

## Before Opening a PR

Run with **Node.js 24** ([`.nvmrc`](.nvmrc)):

```bash
npm ci
npm run build
npm run verify
node --test tests/*.test.mjs
```

- **Site / tooling-only PRs**: Also run `node scripts/verify-build.mjs --frozen-docs` to confirm `docs/` is untouched.
- **UI changes**: Keep the light-first default (`data-theme="light"`, no `prefers-color-scheme`) and check light and dark modes with `npm run preview`.
- **Compiler internals**: See [`ARCHITECTURE.md`](ARCHITECTURE.md) before editing `src/lib/` or `scripts/`.
