# LangGraph Core Concepts — Documentation Site

Human-friendly documentation of [LangGraph](https://github.com/langchain-ai/langgraph)'s
core concepts, grounded in the real source and built with
[MkDocs Material](https://squidfunk.github.io/mkdocs-material/).

## Local development

```bash
pip install -r requirements.txt
mkdocs serve
```

Then open <http://127.0.0.1:8000/>.

## Deployment

Pushes to `master` trigger `.github/workflows/deploy.yml`, which builds the site
and publishes it to GitHub Pages at <https://boljo.github.io/langgraphdocs/>.
Pull requests are validated by `.github/workflows/ci.yml` (`mkdocs build --strict`).
