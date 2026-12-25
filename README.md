# LangGraph Internals

Architectural and source-level technical specification of the [LangGraph](https://github.com/langchain-ai/langgraph) runtime (`langgraph`, `langgraph-checkpoint`, and `langgraph-prebuilt`), covering Bulk Synchronous Parallel (BSP) super-step execution, channel algebra, graph-to-Pregel compilation, checkpoint persistence, interrupts, streaming, subgraphs, the functional API, and prebuilt ReAct tool execution.

The 26-page Markdown corpus in `./docs/` is compiled to a static site by Astro (`astro@^6`) and published at <https://boljo.github.io/langgraphdocs/>.

## Local Development

Requires Node.js 24 (or `>= 22`).

```bash
npm install
npm run dev
```

The development server runs at <http://localhost:4321/langgraphdocs/>.

## Production Build and Verification

```bash
npm run build
npm run verify
```

`npm run build` outputs the static site to `./dist/`. `npm run verify` validates route completeness across all 26 pages, internal link and anchor resolution, syntax transformation integrity, and zero modifications to `./docs/`.

## Deployment

Pull requests against `master` run `.github/workflows/ci.yml` (`npm ci`, `npm run build`, `npm run verify`). Pushes to `master` trigger `.github/workflows/deploy.yml`, deploying `./dist/` to GitHub Pages.
