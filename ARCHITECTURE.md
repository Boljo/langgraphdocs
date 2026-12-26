# Site & Compiler Architecture

LangGraph Internals is a static technical reference compiled from 26 Markdown files in `./docs/` into `./dist/` by Astro (`astro@^6`) and a custom Unified/Remark/Rehype + Shiki pipeline. This document specifies the architectural invariants, module boundaries, client-side reader runtime, and post-build verification checks governing the site. For upstream source-grounding rules, page anatomy, and authoring syntax, see [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Core Design Invariants

1. **Immutable Source Corpus**: `./docs/**/*.md` stores clean, portable Markdown using PyMdown-style authoring constructs (`# (n)!` Python code annotations, 4-space `??? info` collapsible drawers, `!!! abstract` companion portal cards) and relative `.md` links. All transformations execute purely in memory during `astro dev` and `astro build`; source files on disk are never mutated.
2. **Single Curriculum Registry**: [`src/data/curriculum.ts`](src/data/curriculum.ts) defines the 4 architectural `LAYERS` (`I`–`IV`) and 13 sequential `CONCEPTS` (`01`–`13`), expanding via `getAllPageRoutes()` into 26 `PageRouteDef` descriptors consumed identically by static route generation, sidebar navigation, reciprocal Tier 1 ↔ Tier 2 depth-lens controls, sequential pagination, search indexing, and [`scripts/verify-build.mjs`](scripts/verify-build.mjs).
3. **Light-First Editorial Polarity**: Every compiled HTML page emits `<html lang="en" data-theme="light">` by default, pairing warm editorial paper surfaces (`#FAF9F5`) with APCA-calibrated deep petrol teal accents (`#0E5A6D`). An inline `<head>` script in [`src/layouts/DocLayout.astro`](src/layouts/DocLayout.astro) restores `localStorage.getItem('lg-theme')` only when the reader has explicitly chosen `'dark'` or `'light'`, never auto-switching polarity via `prefers-color-scheme`.

## Compilation Pipeline

```mermaid
flowchart LR
  Docs["docs/**/*.md (26 files)"] --> Pre["preprocess.ts"]
  Curr["curriculum.ts (LAYERS + CONCEPTS)"] --> Pipe["pipeline.ts (compileDocPage)"]
  Pre <--> Shiki["shiki.ts (Dual-Theme Python Cards)"]
  Pre <--> Inline["inline.ts + links.ts"]
  Pre --> Pipe
  Inline --> Pipe
  Pipe --> Slug["[...slug].astro + DocLayout.astro"]
  Pipe --> Search["search-index.json.ts"]
  Slug --> Html["dist/**/index.html (26 routes)"]
  Search --> Index["dist/search-index.json"]
  Curr --> Verify["scripts/verify-build.mjs"]
  Docs --> Verify
  Html --> Verify
  Index --> Verify
```

### 1. Curriculum Registry (`src/data/curriculum.ts`)

[`src/data/curriculum.ts`](src/data/curriculum.ts) exports:

- `BASE_PATH` (`'/langgraphdocs'`) — sub-path prefix matching `base` in [`astro.config.mjs`](astro.config.mjs).
- `LAYERS` (`LayerDef[]`) — the 4 architectural layers (`layer-1` through `layer-4`, Roman numerals `I`–`IV`).
- `CONCEPTS` (`ConceptDef[]`) — the 13 ordered concepts (`01`–`13`), mapping each concept to its `layerId`, `conceptDocPath`, `internalsDocPath`, `conceptSlug` (`undefined` for root `docs/index.md`), and `internalsSlug`.
- `slugToUrl(slug)` — maps `undefined` to `'/langgraphdocs/'` and defined slugs to `'/langgraphdocs/<slug>/'`.
- `getLayerById(layerId)` — resolves a `ConceptDef['layerId']` to its `LayerDef` (throwing on unknown IDs).
- `getAllPageRoutes()` — expands `CONCEPTS` into all 26 `PageRouteDef` objects (interleaving `'concept'` and `'internals'` tiers per concept).
- `getNeighborConcepts(order)` — returns `{ prev, next }` `ConceptDef` neighbors for sequential pagination.

### 2. Line-Oriented Preprocessor (`src/lib/markdown/preprocess.ts`)

`preprocessDocMarkdown(rawMarkdown, currentDocPath)` in [`src/lib/markdown/preprocess.ts`](src/lib/markdown/preprocess.ts) handles block-level constructs before standard Remark parsing:

- **Front-Matter-Free Header Extraction**: Normalizes `\r\n` to `\n`, strips the leading `# H1` into `extractedTitle`, strips an optional Tier 2 reciprocal back-link (`[← ...](...)`) into `extractedBackLink`, and strips Markdown formatting from the opening paragraph to build `leadSummary` (truncated to `<= 200` characters).
- **Recursive 4-Space Containers**: Parses `??? info "..."` and `!!! abstract "..."` headers, strips 4 leading spaces from indented body lines, and recursively processes nested containers, Python blocks, Mermaid blocks, and tables:
  - `??? info "..."` emits `<details class="uth-drawer" data-uth-drawer>` with `<summary class="uth-summary">` (`Under the hood` eyebrow when prefixed with `Under the hood:`, otherwise `Deep Dive`).
  - `!!! abstract "..."` emits `<div data-portal-card data-portal-title="...">` for downstream portal assembly in `pipeline.ts`.
- **Annotated Python Code Extraction**: Matches fenced `python` blocks, strips trailing `# (n)!` markers into a `1`-indexed `lineNumber -> badgeNumber` map, consumes the immediately following numbered list (`1. ...`) through `renderInlineMarkdown()`, renders syntax-highlighted card HTML via `highlightPythonWithAnnotations()`, and inserts `<div data-lg-code-placeholder="code-block-N"></div>` so Rehype never alters pre-rendered code tokens.
- **Mermaid Card Extraction**: Matches fenced `mermaid` blocks, classifies diagram kind (`sequence` for `sequenceDiagram`, `flowchart-td` for `flowchart`/`graph` `TD`/`TB`, `flowchart-lr` otherwise), builds `<figure class="mermaid-card">`, and inserts `<div data-lg-mermaid-placeholder="mermaid-N"></div>`.
- **Table Pipe Normalization & Fence Pass-Through**: Passes non-Python/non-Mermaid code fences through untouched and escapes unescaped `|` characters inside backticked code spans on GFM table rows (`normalizeTableRowPipes`).

### 3. Dual-Theme Shiki Highlighter (`src/lib/shiki.ts`)

[`src/lib/shiki.ts`](src/lib/shiki.ts) maintains a cached singleton Shiki highlighter (`getShikiHighlighter()`) configured for `python` with two bespoke editorial themes:

- `lg-editorial-light` (`#F3F2EC` background, `#1A212E` foreground)
- `lg-editorial-dark` (`#171C27` background, `#DCE3EE` foreground)

`highlightPythonWithAnnotations()` calls `highlighter.codeToTokens()` with `defaultColor: false`, emitting inline `--shiki-light` and `--shiki-dark` CSS custom properties on token spans so switching themes flips syntax colors instantaneously via CSS without re-running JavaScript tokenization. Each `.code-card` figure contains:

- Per-line `.code-line[data-line]` spans (tagged with `data-ann="N"` and a `.code-ann-badge[data-ann-trigger="N"]` button on annotated lines).
- A marker-free `code[data-clean-source]` attribute storing clean Python source for clipboard copying.
- A `<figcaption class="code-annotations">` dock containing `<ol class="code-ann-list">` items (`[data-annotation-item][data-ann-note="N"]`).

### 4. Link Rewriting & Inline Code Typography (`src/lib/markdown/links.ts`, `src/lib/markdown/inline.ts`)

- `resolveDocLink(currentDocPath, rawHref)` ([`src/lib/markdown/links.ts`](src/lib/markdown/links.ts)) leaves external (`https?:`, `mailto:`, `tel:`) and pure `#hash` links untouched, resolves relative `.md` paths POSIX-wise against `currentDocPath`, maps `index.md` to `/langgraphdocs/`, `<slug>/index.md` to `/langgraphdocs/<slug>/`, and `<slug>/internals.md` to `/langgraphdocs/<slug>/internals/`, and re-attaches any `#hash` fragment.
- `enrichHastLinksAndInlineCode()` ([`src/lib/markdown/inline.ts`](src/lib/markdown/inline.ts)) walks HAST subtrees (skipping `<pre>`) to rewrite `<a href>` attributes via `resolveDocLink()` and inject orthographic `<wbr>` break opportunities into inline `<code>`:
  - Module and qualified symbol paths containing `/` or `::` receive `.code-path` with `<wbr>` after `/` and before `::`.
  - Non-symbol table cell expressions exceeding `36` characters and containing `, ` or `(` receive `.code-expr` with `<wbr>` after `, ` and `(`.
- `renderInlineMarkdown()` runs a compact Unified inline processor (`remark-parse` → `remark-gfm` → `remark-rehype` → `enrichHastLinksAndInlineCode` → `rehype-stringify`, unwrapping a single outer `<p>`) for Python annotation items.

### 5. Unified / Rehype HAST Pipeline (`src/lib/markdown/pipeline.ts`)

`compileDocPage(route, docsRootDir)` in [`src/lib/markdown/pipeline.ts`](src/lib/markdown/pipeline.ts) memoizes compilation promises in `pageCompileCache` (`Map<string, Promise<CompiledDocPage>>`) so [`src/pages/[...slug].astro`](src/pages/[...slug].astro) and [`src/pages/search-index.json.ts`](src/pages/search-index.json.ts) compile each of the 26 Markdown files only once per build.

After `preprocessDocMarkdown()`, `compileDocPage()` runs `remark-parse` → `remark-gfm` → `remark-rehype` (`allowDangerousHtml: true`) → `rehype-raw` → `rehype-slug` → custom HAST plugin → `rehype-stringify` (`allowDangerousHtml: true`):

1. **Table Styling & `Source Map` Symbol Harvesting**: Classifies symbol columns (`.col-symbol` via `SYMBOL_COL_RE`) and module-path columns (`.col-path` via `PATH_COL_RE`), wraps every `<table>` in `<div class="table-card"><div class="table-scroll">...</div></div>`, and harvests inline-code symbols, `Location`, and `Responsibility` from 3-column `Source Map` tables into symbol-level `SearchEntry` records anchored to `#source-map`.
2. **Link & Inline-Code Enrichment**: Applies `enrichHastLinksAndInlineCode()` across the document HAST tree.
3. **Portal Card Folding**: Replaces `[data-portal-card]` (folding in an immediately preceding `<h2>Companion Internals</h2>` and preserving its slug ID) with `<aside class="internals-portal-card">`, linking directly to `slugToUrl(route.concept.internalsSlug)` and registering a `Source-Level Reference` TOC entry.
4. **TOC Collection, Section Search Snippets & Batch Drawer Controls**: Collects top-level `<h2>` `TocItem` entries, extracts clean prose/table search snippets (`extractReadableSearchText`) and inline symbols into section-level `SearchEntry` records, and injects batch drawer toggles whenever an H2 section contains `>= 2` `.uth-drawer` elements (`.section-heading-row` with `[data-uth-toggle-section]` on `## Under the Hood`, or `.uth-group-bar` with `[data-uth-toggle-group]` on other sections).
5. **Placeholder Restoration**: Replaces `data-lg-code-placeholder` and `data-lg-mermaid-placeholder` nodes with their protected raw HTML figures and returns `{ title, leadSummary, html, toc, hasMermaid, searchEntries }`.

## Static Endpoints, Layout Shell & Client Runtime

### Static Endpoints (`astro.config.mjs`, `src/pages/`)

- [`astro.config.mjs`](astro.config.mjs): Configures `site: 'https://boljo.github.io'`, `base: '/langgraphdocs'`, `trailingSlash: 'always'`, `output: 'static'`, `build.format: 'directory'`, and `compressHTML: false`.
- [`src/pages/[...slug].astro`](src/pages/[...slug].astro): Maps `getAllPageRoutes()` through `getStaticPaths()`, compiling each `PageRouteDef` via `compileDocPage(route)` and rendering it inside `DocLayout.astro` to emit 26 HTML files (`dist/index.html` through `dist/capstone-react-trace/internals/index.html`).
- [`src/pages/search-index.json.ts`](src/pages/search-index.json.ts): Iterates over `getAllPageRoutes()`, collects `compiled.searchEntries` (page record + `Source Map` symbol records + H2 section records), and emits `dist/search-index.json`.

### Layout Shell & Components (`src/layouts/DocLayout.astro`, `src/components/*.astro`)

- [`src/layouts/DocLayout.astro`](src/layouts/DocLayout.astro): Renders the light-first HTML shell, three-column desktop grid (`.app-shell`), mobile curriculum `<dialog>` (`[data-mobile-nav-drawer]`), search and diagram modals, and delegated client scripts.
- [`src/components/TopBar.astro`](src/components/TopBar.astro): Sticky `56px` editorial header housing the mobile menu button, brand home link, audited upstream baseline badge (`v1.3.6`), `⌘K` search trigger, GitHub repository link, and light/dark theme button.
- [`src/components/SidebarNav.astro`](src/components/SidebarNav.astro): Collapsible 4-layer curriculum navigation preserving the active tier when switching concepts and rendering `Overview` / `Internals` subpills under the active concept.
- [`src/components/ConceptHeader.astro`](src/components/ConceptHeader.astro): Displays the layer/concept eyebrow (`Layer I–IV` / `Concept 01–13 of 13`), canonical `<h1>`, reciprocal Tier 1 / Tier 2 `.depth-lens-bar`, and compact collapsible TOC bar (`[data-compact-toc]`) for viewports `< 1340px`.
- [`src/components/TocRail.astro`](src/components/TocRail.astro): Right sticky "On this page" rail (`>= 1340px`) paired with a reciprocal `Depth Lens` switch link and back-to-top button.
- [`src/components/ConceptPagination.astro`](src/components/ConceptPagination.astro): Renders a Tier 2 reciprocal return strip and sequential previous/next concept cards staying within the active tier.
- [`src/components/SearchModal.astro`](src/components/SearchModal.astro) & [`src/components/MermaidModal.astro`](src/components/MermaidModal.astro): Native `<dialog>` modals for keyboard-driven symbol/section search and fullscreen diagram zoom (`100%`, `135%`, `175%`).

### Client-Side Reader Runtime

`DocLayout.astro` ships a lightweight, event-delegated TypeScript runtime with zero UI framework dependencies:

- **Theme Polarity Persistence**: Toggles `data-theme` between `'light'` and `'dark'` on `document.documentElement` and persists explicit reader choice to `localStorage` (`'lg-theme'`).
- **Bidirectional Code Annotations & Clean Copy**: Synchronizes hover/focus (`data-active-ann`) and click-to-pin (`data-pinned-ann`) states between `.code-line[data-ann]` badges and `[data-ann-note]` dock items with smooth `scrollIntoView`, and copies clean Python from `code[data-clean-source]`.
- **Batch Drawer Toggling & Navigation**: Drives `Expand all (N)` / `Collapse all (N)` drawer buttons, collapsible sidebar layers, compact mobile TOC dropdown, and the `<dialog>` mobile navigation drawer.
- **Deterministic TOC Scroll-Spy**: Uses `requestAnimationFrame`-throttled scroll/resize listeners (`132px` top offset threshold plus page-bottom detection) to highlight the active `[data-toc-link]`.
- **Scored Client-Side Search (`⌘K` / `/`)**: Lazily fetches `/langgraphdocs/search-index.json` on first modal open and scores multi-term queries (`scoreRecord`), prioritizing exact `#source-map` symbol definitions (`170`), exact top-level page titles (`145`), and exact non-Source-Map symbol matches (`120`).
- **Conditional Mermaid v11 Renderer**: Loaded only on pages where `hasMermaid` is `true`. Waits for `document.fonts.ready`, initializes Mermaid (`securityLevel: 'strict'`, `theme: 'base'`) with custom `LIGHT_VARS` or `DARK_VARS`, normalizes semicolons (`;` → `#59;`) inside quoted `sequenceDiagram` labels via `normalizeMermaidDisplaySource()`, re-renders diagrams live via `MutationObserver` when `data-theme` changes, and synchronizes open fullscreen modal SVGs.

### Design Tokens & Responsive Styles (`src/styles/tokens.css`, `src/styles/global.css`)

- [`src/styles/tokens.css`](src/styles/tokens.css): Defines self-hosted variable font stacks (`Source Serif 4 Variable` display headings, `Inter Variable` body/UI, `JetBrains Mono Variable` code/tables) and semantic CSS custom properties for light mode (`#FAF9F5` paper canvas, `#0E5A6D` deep petrol teal accent) and dark mode (`#12161F` deep slate canvas, `#79D2E6` luminous petrol cyan accent).
- [`src/styles/global.css`](src/styles/global.css): Implements the 3-column editorial layout and component styles, stepping down cleanly across `@media (max-width: 1339px)` (collapsing the right TOC rail into `compact-toc-bar`), `@media (max-width: 1023px)` (moving the left curriculum rail into `mobile-nav-drawer`), `@media (max-width: 700px)` (compact mobile spacing and card toolbars), and `@media print`.

## Post-Build Verification (`scripts/verify-build.mjs`)

[`scripts/verify-build.mjs`](scripts/verify-build.mjs) runs after `astro build` (`npm run verify`) and enforces four structural invariants before any pull request merges or deploys to GitHub Pages:

1. **Optional Frozen-Corpus Guard (`--frozen-docs`)**: Rejects unknown CLI flags and, when invoked with `--frozen-docs`, asserts zero uncommitted changes (`git diff HEAD -- docs/`), zero untracked files (`git ls-files --others --exclude-standard -- docs/`), and zero diff against `origin/master` (`git diff origin/master -- docs/` when `origin/master` is present).
2. **Three-Way Route Bijection & Search Index Integrity**: Parses `BASE_PATH` and `CONCEPTS` directly from [`src/data/curriculum.ts`](src/data/curriculum.ts), verifies an exact 1:1 bijection with all `.md` files under `./docs/` (failing on orphaned Markdown files or missing registered paths), and confirms `dist/search-index.json` exists with `>= routes.length` records.
3. **Dynamic Source-to-HTML Directive Parity & Zero-Leak Assertions**: Parses every `./docs/<docPath>` file using the preprocessor's recursive 4-space container and fence rules (enforcing exact `# (n)!` badge-set equality against trailing numbered list items) and asserts 1:1 per-route parity in `dist/<slug>/index.html` across `[data-annotation-item]`, `<details>`, `[data-mermaid-stage]`, and `.internals-portal-card` (`240` annotations, `78` drawers, `26` diagrams, and `13` portal cards across the current `26` routes). Verifies `<html lang="en" data-theme="light">`, zero `prefers-color-scheme` inside HTML/inline scripts, and zero leaked `# (n)!`, `??? info`, `!!! abstract`, or `data-lg-(code|mermaid)-placeholder` markers.
4. **100% Internal Link, Anchor & Static Asset Integrity**: Scans every `href="..."` and `src="..."` attribute across all compiled HTML routes, rejecting unrewritten `.md` links or unprefixed internal paths and confirming that every target route, `#anchor` ID, and static asset under `./dist/` resolves cleanly.
