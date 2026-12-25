# Contributing to LangGraph Internals

Contributions that fix technical inaccuracies, update sections for newer upstream LangGraph releases, clarify diagrams, or improve the Astro compiler and reader UI are welcome. Every contribution must preserve the source-grounded precision and clean compilation invariants of the published reference at <https://boljo.github.io/langgraphdocs/>.

## Upstream Source Grounding

The 26-page reference corpus is audited directly against the upstream [`langchain-ai/langgraph`](https://github.com/langchain-ai/langgraph) Python monorepo at the baseline surfaced in [`src/components/TopBar.astro`](src/components/TopBar.astro) and [`docs/index.md`](docs/index.md):

- `langgraph` `1.3.6` (`libs/langgraph/`)
- `langgraph-checkpoint` `4.4.2` (`libs/checkpoint/`)
- `langgraph-prebuilt` `1.2.0` (`libs/prebuilt/`)

When authoring or revising documentation under `./docs/`:

1. **Cite exact upstream module paths and symbols**: Anchor every architectural claim, class layout, `__slots__` field, sentinel value, exception type, or call-graph step to concrete upstream files (`libs/langgraph/...`, `libs/checkpoint/...`, `libs/prebuilt/...`) and qualified symbols (`module.py::ClassName.method`).
2. **Verify behavior against upstream Python source**: Do not paraphrase marketing descriptions or infer internal mechanics from high-level docstrings when implementation code differs.
3. **High-value contribution areas**:
   - Reporting or fixing source drift, inaccurate signatures, or incomplete edge-case coverage.
   - Updating affected Tier 1 / Tier 2 pages and version references when auditing newer upstream releases.
   - Improving Mermaid flowcharts and sequence diagrams for legibility.
   - Fixing compiler, search, keyboard navigation, accessibility, or responsive layout bugs in `src/`.

## Two-Tier Page Anatomy

All 13 concepts in [`src/data/curriculum.ts`](src/data/curriculum.ts) follow an invariant two-tier section anatomy so progressive disclosure and automated compilation behave identically across the entire site.

### Tier 1 — Concept Overview (`docs/index.md` and `docs/*/index.md`)

1. **Leading `# Title` and architectural lead paragraph**:
   - Start with `# Concept Title` (for example, `# The Super-Step Loop`), followed immediately by a concise single-paragraph architectural summary.
   - [`src/lib/markdown/preprocess.ts`](src/lib/markdown/preprocess.ts) strips the leading `# H1` (because [`src/components/ConceptHeader.astro`](src/components/ConceptHeader.astro) renders the canonical page header) and extracts the first paragraph (truncated to `<= 200` characters) into `<meta name="description">` and search index snippets.
2. **`## Conceptual Model`**:
   - High-level runtime framing plus one fenced `mermaid` architecture topology diagram (`flowchart LR` or `flowchart TD`).
3. **`## Core Mechanism`**:
   - Core runtime abstractions, an `# (n)!`-annotated `python` code walkthrough followed immediately by matching numbered explanation items, and a comparative GFM semantics table.
4. **`## Under the Hood`**:
   - Two or more collapsible `??? info "Under the hood: ..."` drawers examining subtle runtime edge cases, lowering mechanics, and internal invariants.
5. **`## Companion Internals`**:
   - Closes the Tier 1 page with a `!!! abstract "Source-Level Reference"` block linking directly to the concept's Tier 2 `internals.md` page (or `overview/internals.md` from [`docs/index.md`](docs/index.md)).

### Tier 2 — Source Internals (`docs/overview/internals.md` and `docs/*/internals.md`)

1. **Leading `# Title — Internals`, reciprocal back-link, and scope paragraph**:
   - Start with `# Concept Title — Internals`, followed on the next non-blank line by the reciprocal Markdown back-link (`[← The Super-Step Loop](index.md)`, or `[← Architecture Overview](../index.md)` in [`docs/overview/internals.md`](docs/overview/internals.md)), followed by a concise paragraph naming the owning upstream packages and modules.
2. **`## Source Map`**:
   - A 3-column GFM table with headers `| Symbol | Location | Responsibility |`.
   - [`src/lib/markdown/pipeline.ts`](src/lib/markdown/pipeline.ts) automatically harvests every backticked symbol in the `Symbol` column into `dist/search-index.json` with a direct `#source-map` anchor so `⌘K` / `/` symbol lookups jump straight to the table.
3. **`## Data Structures, Types, and Invariants`**:
   - `# (n)!`-annotated `python` class and function excerpts from upstream source, slot/state tables, and bulleted runtime invariants.
4. **`## Execution Walkthrough and Call Graph`**:
   - A fenced `mermaid` `sequenceDiagram` (or execution `flowchart`), numbered step-by-step call trace citing exact upstream functions, and optional `??? info "Under the hood: ..."` drawers.

## Markdown Authoring & Compiler Conventions

Files under `./docs/**/*.md` are never mutated on disk. [`src/lib/markdown/preprocess.ts`](src/lib/markdown/preprocess.ts), [`src/lib/markdown/inline.ts`](src/lib/markdown/inline.ts), [`src/lib/markdown/links.ts`](src/lib/markdown/links.ts), and [`src/lib/markdown/pipeline.ts`](src/lib/markdown/pipeline.ts) transform the following authoring constructs in memory during `astro dev` and `astro build`:

### 1. Bidirectional Python Code Annotations (`# (n)!`)

Place `# (1)!`, `# (2)!`, etc. at the end of annotated lines inside a fenced `python` block, then place a matching numbered list (`1.`, `2.`, ...) immediately after the closing fence:

````markdown
```python
def step(state: State, runtime: Runtime[Deps]) -> dict[str, str]:  # (1)!
    return {"out": f"{runtime.context.tenant}:{runtime.execution_info.task_id}"}

compiled: Pregel = builder.compile()  # (2)!
```

1. Signature reflection in `libs/langgraph/langgraph/_internal/_runnable.py` injects the task-scoped `Runtime[Deps]`.
2. `StateGraph.compile()` lowers schemas and edges into `CompiledStateGraph`, a direct `Pregel` subclass.
````

- Every `# (n)!` badge inside a Python block **must** match a numbered list item immediately below the block 1:1 (exact badge-set equality).
- [`scripts/verify-build.mjs`](scripts/verify-build.mjs) fails the build on any mismatched annotation count, non-contiguous badge mismatch, or leaked `# (n)!` marker in compiled HTML.
- Stripped clean Python code is automatically preserved in `data-clean-source` so the reader's **Copy** button copies valid Python without `# (n)!` comments.

### 2. Collapsible Drawers (`??? info`)

Write `??? info "Under the hood: Topic"` and indent the entire drawer body—including nested paragraphs, fenced `python` blocks, numbered annotation lists, and GFM tables—by **4 spaces** (`    `):

````markdown
??? info "Under the hood: Fresh intra-task overlays in local_read"
    Calling `ChannelRead.do_read(config, select=..., fresh=True)` invokes `local_read()`
    (`libs/langgraph/langgraph/pregel/_algo.py`) and replays uncommitted `task.writes`
    onto cloned channels without mutating the step-start snapshot.
````

- Titles prefixed with `Under the hood:` render the `Under the hood` eyebrow; titles without that prefix render `Deep Dive`.
- Any H2 section containing `2` or more drawers automatically receives an `Expand all (N)` toggle button.

### 3. Tier 2 Portal Cards (`!!! abstract`)

At the end of every Tier 1 page, pair `## Companion Internals` with a 4-space-indented `!!! abstract "Source-Level Reference"` container:

````markdown
## Companion Internals

!!! abstract "Source-Level Reference"
    See [The Super-Step Loop — Internals](internals.md) for the symbol-to-file source map, `PregelExecutableTask` and `apply_writes` invariants, and the step-by-step super-step call graph.
````

The compiler folds the `## Companion Internals` heading and `!!! abstract` container into `<aside id="companion-internals" class="internals-portal-card">` and registers `Source-Level Reference` in the page table of contents.

### 4. Mermaid Diagrams (`mermaid` Code Fences)

- The first non-comment line (`%%` comments ignored) controls diagram card classification:
  - `sequenceDiagram` renders the `Call Graph · Sequence` toolbar label (`data-mermaid-kind="sequence"`).
  - `flowchart TD` / `TB` (or `graph TD` / `TB`) renders `Architecture · Flow` (`data-mermaid-kind="flowchart-td"`).
  - `flowchart LR` renders `Architecture · Flow` (`data-mermaid-kind="flowchart-lr"`).
- Wrap node labels, participant aliases, and sequence message labels containing parentheses, brackets, colons, arrows, or semicolons in double quotes (`"..."`), for example `CSG["CompiledStateGraph(Pregel)"]` or `M->>L: "__enter__() -> _first()"`.

### 5. GFM Pipe Tables

- Unescaped `|` characters inside backticked inline code on table rows (such as `str | list[str]` or `Checkpoint | Any`) are automatically escaped before GFM table parsing by `normalizeTableRowPipes()` in [`src/lib/markdown/preprocess.ts`](src/lib/markdown/preprocess.ts).
- Columns titled `Symbol`, `Primary Symbols`, `Backing Symbol`, `Backing Symbols`, `Channel Class`, `Lowering Method`, `Lowering Helper`, or `StreamMode` automatically receive `.col-symbol` styling; columns titled `Location`, `Package & Module Path`, or `Owning Module` receive `.col-path` styling.

### 6. Internal Links & Anchors

- Always write relative `.md` links inside `./docs/` (for example, `[Channels](channels/index.md)`, `[The Super-Step Loop — Internals](internals.md)`, or `[The Super-Step Loop](../super-step-loop/index.md#core-mechanism)`).
- Never hardcode `/langgraphdocs/...` route prefixes inside `./docs/`. [`src/lib/markdown/links.ts`](src/lib/markdown/links.ts) rewrites relative `.md` links (preserving `#anchor` fragments) to canonical `/langgraphdocs/<slug>/` URLs, and `npm run verify` validates every target route and anchor ID in `./dist/`.

### 7. Line Endings & Formatting

- Keep `LF` (`\n`) line endings across all files (enforced by [`.gitattributes`](.gitattributes)) because [`src/lib/markdown/preprocess.ts`](src/lib/markdown/preprocess.ts) and [`scripts/verify-build.mjs`](scripts/verify-build.mjs) parse directives line-by-line.
- Follow [`.editorconfig`](.editorconfig) formatting: UTF-8 encoding, 2-space indentation for TypeScript, Astro, CSS, JSON, and YAML, trailing newline at EOF, and `trim_trailing_whitespace = false` in `*.md`.

## Adding or Modifying Curriculum Routes

[`src/data/curriculum.ts`](src/data/curriculum.ts) (`LAYERS` and `CONCEPTS`) is the single source of truth for static route generation, sidebar navigation, Tier 1 ↔ Tier 2 depth-lens switching, sequential pagination, search indexing, and build verification.

Every `.md` file under `./docs/` must correspond to a `conceptDocPath` or `internalsDocPath` entry in `CONCEPTS`. `npm run verify` enforces an exact 1:1 bijection between `./docs/**/*.md`, `src/data/curriculum.ts`, and `./dist/**/index.html`, rejecting both orphaned Markdown files and missing registered paths.

## Local Workflow & Pull Request Verification

Run the full build and verification gate locally (using Node.js `24`, pinned in [`.nvmrc`](.nvmrc)) before opening a pull request:

```bash
npm ci
npm run build
npm run verify
```

If your pull request modifies compiler logic, UI components, styles, verification scripts, or CI workflows without changing documentation prose, also run the frozen-corpus check:

```bash
node scripts/verify-build.mjs --frozen-docs
```

Additional checks for `src/` changes (see [`ARCHITECTURE.md`](ARCHITECTURE.md) for module contracts):

- Preserve light-first theme polarity (`<html lang="en" data-theme="light">` with explicit `localStorage` user choice only; `npm run verify` rejects `prefers-color-scheme` inside compiled HTML and inline scripts).
- Preview UI or styling changes across both light and dark modes and desktop/mobile viewports via `npm run preview`.
- Keep `package-lock.json` untouched unless a dependency change is explicitly required and explained in the pull request summary.
