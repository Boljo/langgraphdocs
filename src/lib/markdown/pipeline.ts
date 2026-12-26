import fs from 'node:fs/promises';
import path from 'node:path';
import { toString } from 'hast-util-to-string';
import rehypeRaw from 'rehype-raw';
import rehypeSlug from 'rehype-slug';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { type PageRouteDef, slugToUrl } from '../../data/curriculum';
import { escapeHtml } from '../shiki';
import { enrichHastLinksAndInlineCode, type HastNode } from './inline';
import { preprocessDocMarkdown } from './preprocess';

export interface TocItem {
  id: string;
  text: string;
}

export interface SearchEntry {
  c: string;
  l: string;
  t: 'Overview' | 'Internals';
  title: string;
  url: string;
  symbols: string[];
  snippet: string;
}

export interface CompiledDocPage {
  title: string;
  leadSummary: string;
  html: string;
  toc: TocItem[];
  hasMermaid: boolean;
  searchEntries: SearchEntry[];
}

const SYMBOL_COL_RE =
  /^(Symbol|Primary Symbols|Backing Symbols?|Channel Class|Lowering Method|Lowering Helper|`?StreamMode`?)$/i;
const PAIRED_SYMBOL_COL_RE =
  /^(Symbol|Primary Symbols|Backing Symbols?|Channel Class|Lowering Method|Lowering Helper)$/i;
const PATH_COL_RE = /^(Location|Package\s*&\s*Module Path|Owning Module)$/i;

function addClass(node: HastNode, cls: string): void {
  node.properties = node.properties || {};
  const existing = node.properties.className;
  if (Array.isArray(existing)) {
    if (!existing.includes(cls)) existing.push(cls);
  } else if (typeof existing === 'string' && existing.length > 0) {
    const parts = existing.split(/\s+/);
    if (!parts.includes(cls)) parts.push(cls);
    node.properties.className = parts;
  } else {
    node.properties.className = [cls];
  }
}

function hasClass(node: HastNode, cls: string): boolean {
  const existing = node.properties?.className;
  if (Array.isArray(existing)) return existing.includes(cls);
  if (typeof existing === 'string') return existing.split(/\s+/).includes(cls);
  return false;
}

function getPropString(node: HastNode, key: string): string | undefined {
  const val = node.properties?.[key];
  if (typeof val === 'string') return val;
  if (val === '' || val === true) return '';
  return undefined;
}

function hasProp(node: HastNode, key: string): boolean {
  return Boolean(node.properties && key in node.properties && node.properties[key] !== false && node.properties[key] !== undefined);
}

function findChildElements(node: HastNode, tagName: string): HastNode[] {
  return (node.children || []).filter((c) => c.type === 'element' && c.tagName === tagName);
}

function extractInlineCodeSymbols(cell: HastNode): string[] {
  const out: string[] = [];
  function walk(n: HastNode) {
    if (n.type === 'element' && n.tagName === 'code') {
      const sym = toString(n as never).trim();
      if (sym && !out.includes(sym)) out.push(sym);
      return;
    }
    if (n.children) {
      for (const c of n.children) walk(c);
    }
  }
  walk(cell);
  return out;
}

function truncateSnippet(text: string, maxLen = 148): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean
    .slice(0, maxLen)
    .replace(/\s+\S*$/, '')
    .replace(/[,;:\-–—/(]+$/, '')
    .trim();
  return `${cut || clean.slice(0, maxLen - 1)}…`;
}

function extractReadableSearchText(nodes: HastNode[]): string {
  const parts: string[] = [];

  function walk(node: HastNode): void {
    if (node.type === 'raw') return;
    if (node.type === 'text') {
      const val = (node.value || '').replace(/\s+/g, ' ').trim();
      if (val) parts.push(val);
      return;
    }
    if (node.type === 'element') {
      if (
        node.tagName === 'thead' ||
        node.tagName === 'wbr' ||
        hasClass(node, 'uth-eyebrow') ||
        hasClass(node, 'code-card-toolbar') ||
        hasClass(node, 'mermaid-card-toolbar') ||
        hasClass(node, 'mermaid-source')
      ) {
        return;
      }
      if (node.tagName === 'code') {
        const codeText = toString(node as never).replace(/\s+/g, ' ').trim();
        if (codeText) parts.push(codeText);
        return;
      }
      if (node.tagName === 'tr') {
        const rowCells = findChildElements(node, 'td')
          .map((td) => toString(td as never).replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        if (rowCells.length > 0) {
          parts.push(rowCells.join(' — '));
        }
        return;
      }
      if (node.children) {
        for (const c of node.children) walk(c);
      }
      if (
        node.tagName === 'summary' ||
        node.tagName === 'p' ||
        node.tagName === 'li' ||
        node.tagName === 'h3'
      ) {
        parts.push('·');
      }
    }
  }

  for (const n of nodes) walk(n);
  return parts
    .join(' ')
    .replace(/\s+([,.;:?!)\]])/g, '$1')
    .replace(/([(\[])\s+/g, '$1')
    .replace(/(?:\s*·\s*)+/g, ' · ')
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function serializeInnerHast(children: HastNode[]): string {
  const root: HastNode = { type: 'root', children };
  return String(
    unified()
      .use(rehypeStringify, { allowDangerousHtml: true })
      .stringify(root as never)
  ).trim();
}

function transformTablesAndCollectSymbols(
  parent: HastNode,
  route: PageRouteDef,
  symbolEntries: SearchEntry[],
  activeSectionId: () => string
): void {
  if (!parent.children) return;

  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.type === 'element' && child.tagName === 'table') {
      const thead = findChildElements(child, 'thead')[0];
      const tbody = findChildElements(child, 'tbody')[0];
      const isSymbolCol: boolean[] = [];
      const isPairedSymbolCol: boolean[] = [];
      const isPathCol: boolean[] = [];
      const colHeaders: string[] = [];

      if (thead) {
        const headerRow = findChildElements(thead, 'tr')[0];
        if (headerRow) {
          const ths = findChildElements(headerRow, 'th');
          ths.forEach((th, colIdx) => {
            const label = toString(th as never).trim();
            colHeaders[colIdx] = label;
            if (SYMBOL_COL_RE.test(label)) {
              isSymbolCol[colIdx] = true;
              addClass(th, 'col-symbol');
            } else if (PATH_COL_RE.test(label)) {
              isPathCol[colIdx] = true;
              addClass(th, 'col-path');
            }
            if (PAIRED_SYMBOL_COL_RE.test(label)) {
              isPairedSymbolCol[colIdx] = true;
            }
          });
        }
      }

      const hasPairedColumns =
        isPairedSymbolCol.some(Boolean) && isPathCol.some(Boolean);

      const isSourceMap =
        colHeaders.length >= 3 &&
        /^Symbol$/i.test(colHeaders[0] || '') &&
        /^Location$/i.test(colHeaders[1] || '');

      if (tbody) {
        const rows = findChildElements(tbody, 'tr');
        for (const row of rows) {
          const tds = findChildElements(row, 'td');
          tds.forEach((td, colIdx) => {
            if (isSymbolCol[colIdx]) addClass(td, 'col-symbol');
            else if (isPathCol[colIdx]) addClass(td, 'col-path');

            if (hasPairedColumns) {
              if (isPairedSymbolCol[colIdx]) {
                td.properties = td.properties || {};
                td.properties.dataLgPairedSymbol = 'true';
              } else if (isPathCol[colIdx]) {
                td.properties = td.properties || {};
                td.properties.dataLgPairedPath = 'true';
              }
            }
          });

          if (isSourceMap && tds.length >= 3) {
            const symbols = extractInlineCodeSymbols(tds[0]);
            const locationText = toString(tds[1] as never).trim();
            const respText = toString(tds[2] as never).replace(/\s+/g, ' ').trim();
            if (symbols.length > 0) {
              const secId = activeSectionId();
              symbolEntries.push({
                c: route.concept.code,
                l: route.layer.shortTitle,
                t: route.tier === 'internals' ? 'Internals' : 'Overview',
                title: `${symbols.join(', ')} (${route.concept.title})`,
                url: secId ? `${route.url}#${secId}` : route.url,
                symbols,
                snippet: truncateSnippet(`${locationText} — ${respText}`, 152),
              });
            }
          }
        }
      }

      // Wrap <table> in <div class="table-card"><div class="table-scroll"><table>...</table></div></div>
      const wrapped: HastNode = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-card'] },
        children: [
          {
            type: 'element',
            tagName: 'div',
            properties: { className: ['table-scroll'] },
            children: [child],
          },
        ],
      };
      parent.children[i] = wrapped;
    } else if (child.children) {
      transformTablesAndCollectSymbols(child, route, symbolEntries, activeSectionId);
    }
  }
}

function restorePlaceholders(
  parent: HastNode,
  codeCards: Map<string, string>,
  mermaidCards: Map<string, { html: string }>
): void {
  if (!parent.children) return;
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.type === 'element' && child.tagName === 'div') {
      const codeId =
        getPropString(child, 'dataLgCodePlaceholder') ??
        getPropString(child, 'data-lg-code-placeholder');
      if (codeId && codeCards.has(codeId)) {
        parent.children[i] = {
          type: 'raw',
          value: codeCards.get(codeId)!,
        };
        continue;
      }

      const mermaidId =
        getPropString(child, 'dataLgMermaidPlaceholder') ??
        getPropString(child, 'data-lg-mermaid-placeholder');
      if (mermaidId && mermaidCards.has(mermaidId)) {
        parent.children[i] = {
          type: 'raw',
          value: mermaidCards.get(mermaidId)!.html,
        };
        continue;
      }
    }
    if (child.children) {
      restorePlaceholders(child, codeCards, mermaidCards);
    }
  }
}

const pageCompileCache = new Map<string, Promise<CompiledDocPage>>();

export function compileDocPage(
  route: PageRouteDef,
  docsRootDir = path.resolve(process.cwd(), 'docs')
): Promise<CompiledDocPage> {
  const cacheKey = `${docsRootDir}::${route.docPath}`;
  const cached = pageCompileCache.get(cacheKey);
  if (cached) return cached;

  const job = (async (): Promise<CompiledDocPage> => {
    const absPath = path.join(docsRootDir, route.docPath);
    const rawMarkdown = await fs.readFile(absPath, 'utf8');
    const pre = await preprocessDocMarkdown(rawMarkdown, route.docPath);

    const toc: TocItem[] = [];
    const searchEntries: SearchEntry[] = [];
    const symbolEntries: SearchEntry[] = [];

    const processor = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeRaw)
      .use(rehypeSlug)
      .use(() => (tree: HastNode) => {
        if (!tree.children) return;

        // 1. Track active H2 id while transforming tables so Source Map symbols get exact #source-map anchor
        let currentH2Id = '';
        for (let i = 0; i < tree.children.length; i++) {
          const node = tree.children[i];
          if (node.type === 'element' && node.tagName === 'h2') {
            currentH2Id = getPropString(node, 'id') || '';
          }
          const holder: HastNode = { type: 'root', children: [node] };
          transformTablesAndCollectSymbols(
            holder,
            route,
            symbolEntries,
            () => currentH2Id || 'source-map'
          );
          tree.children[i] = holder.children![0];
        }

        // 2. Rewrite internal .md links and inject orthographic <wbr> inside inline <code> across prose & tables
        enrichHastLinksAndInlineCode(tree, route.docPath);

        // 3. Transform [data-portal-card] (and merge preceding <h2>Companion Internals</h2> into it)
        const nextTopChildren: HastNode[] = [];
        for (let i = 0; i < tree.children.length; i++) {
          const node = tree.children[i];
          if (
            node.type === 'element' &&
            node.tagName === 'div' &&
            (hasProp(node, 'dataPortalCard') || hasProp(node, 'data-portal-card'))
          ) {
            let portalAnchorId = 'companion-internals';
            // Check if the immediately preceding non-whitespace element in nextTopChildren is <h2>Companion Internals</h2>
            let prevIdx = nextTopChildren.length - 1;
            while (
              prevIdx >= 0 &&
              nextTopChildren[prevIdx].type === 'text' &&
              (nextTopChildren[prevIdx].value || '').trim() === ''
            ) {
              prevIdx -= 1;
            }
            if (
              prevIdx >= 0 &&
              nextTopChildren[prevIdx].type === 'element' &&
              nextTopChildren[prevIdx].tagName === 'h2'
            ) {
              const h2Text = toString(nextTopChildren[prevIdx] as never).trim();
              if (/^Companion Internals$/i.test(h2Text)) {
                portalAnchorId = getPropString(nextTopChildren[prevIdx], 'id') || portalAnchorId;
                nextTopChildren.splice(prevIdx, nextTopChildren.length - prevIdx);
              }
            }

            const innerHtml = serializeInnerHast(node.children || []);
            const internalsUrl = slugToUrl(route.concept.internalsSlug);
            const portalHtml = [
              `<aside id="${escapeHtml(portalAnchorId)}" class="internals-portal-card" data-toc-section data-toc-label="Source-Level Reference" aria-labelledby="portal-heading">`,
              `<div class="portal-card-eyebrow">Tier 2 · Source-Level Reference</div>`,
              `<div class="portal-card-main">`,
              `<div class="portal-card-copy">`,
              `<h2 id="portal-heading" class="portal-card-title">${escapeHtml(route.concept.title)} — Internals</h2>`,
              `<div class="portal-card-prose">${innerHtml}</div>`,
              `<ul class="portal-slot-pills" aria-label="Included internals sections">`,
              `<li>Source Map</li>`,
              `<li>Data Structures &amp; Invariants</li>`,
              `<li>Execution Walkthrough &amp; Call Graph</li>`,
              `</ul>`,
              `</div>`,
              `<a class="portal-card-cta" href="${escapeHtml(internalsUrl)}">`,
              `<span>Open Source Internals</span>`,
              `<span aria-hidden="true">→</span>`,
              `</a>`,
              `</div>`,
              `</aside>`,
            ].join('');

            nextTopChildren.push({
              type: 'raw',
              value: portalHtml,
              properties: {
                tocId: portalAnchorId,
                tocText: 'Source-Level Reference',
              },
            });
            continue;
          }
          nextTopChildren.push(node);
        }
        tree.children = nextTopChildren;

        // 4. Collect TOC slots, build section-level SearchEntries, and inject "Expand all (N)" controls for drawer groups
        const finalChildren: HastNode[] = [];
        let idx = 0;
        while (idx < tree.children.length) {
          const item = tree.children[idx];

          // Portal card TOC slot
          if (item.type === 'raw' && typeof item.properties?.tocId === 'string') {
            toc.push({
              id: String(item.properties.tocId),
              text: String(item.properties.tocText || 'Source-Level Reference'),
            });
            finalChildren.push(item);
            idx += 1;
            continue;
          }

          if (item.type === 'element' && item.tagName === 'h2') {
            const h2Id = getPropString(item, 'id') || '';
            const h2Text = toString(item as never).trim();
            if (h2Id && h2Text) {
              toc.push({ id: h2Id, text: h2Text });
            }

            // Gather section slice until next top-level h2 or portal card
            let secEnd = idx + 1;
            while (secEnd < tree.children.length) {
              const cand = tree.children[secEnd];
              if (cand.type === 'element' && cand.tagName === 'h2') break;
              if (cand.type === 'raw' && typeof cand.properties?.tocId === 'string') break;
              secEnd += 1;
            }
            const sectionNodes = tree.children.slice(idx + 1, secEnd);

            // Build section search entry
            const sectionText = extractReadableSearchText(sectionNodes);
            const sectionSymbols: string[] = [];
            for (const n of sectionNodes) {
              for (const sym of extractInlineCodeSymbols(n)) {
                if (!sym.includes('/') && !sym.includes(' ') && sym.length <= 42 && sectionSymbols.length < 12) {
                  if (!sectionSymbols.includes(sym)) sectionSymbols.push(sym);
                }
              }
            }
            if (h2Text) {
              searchEntries.push({
                c: route.concept.code,
                l: route.layer.shortTitle,
                t: route.tier === 'internals' ? 'Internals' : 'Overview',
                title: `${route.concept.title} · ${h2Text}`,
                url: h2Id ? `${route.url}#${h2Id}` : route.url,
                symbols: sectionSymbols,
                snippet: truncateSnippet(sectionText || pre.leadSummary, 148),
              });
            }

            const drawersInSection = sectionNodes.filter(
              (n) => n.type === 'element' && n.tagName === 'details' && hasClass(n, 'uth-drawer')
            );

            if (drawersInSection.length >= 2 && /^Under the Hood$/i.test(h2Text)) {
              finalChildren.push({
                type: 'element',
                tagName: 'div',
                properties: { className: ['section-heading-row'] },
                children: [
                  item,
                  {
                    type: 'element',
                    tagName: 'button',
                    properties: {
                      type: 'button',
                      className: ['uth-toggle-all'],
                      'data-uth-toggle-section': '',
                      'aria-expanded': 'false',
                    },
                    children: [{ type: 'text', value: `Expand all (${drawersInSection.length})` }],
                  },
                ],
              });
              finalChildren.push(...sectionNodes);
            } else if (drawersInSection.length >= 2) {
              finalChildren.push(item);
              let insertedGroupBar = false;
              for (const sn of sectionNodes) {
                if (
                  !insertedGroupBar &&
                  sn.type === 'element' &&
                  sn.tagName === 'details' &&
                  hasClass(sn, 'uth-drawer')
                ) {
                  insertedGroupBar = true;
                  finalChildren.push({
                    type: 'element',
                    tagName: 'div',
                    properties: { className: ['uth-group-bar'] },
                    children: [
                      {
                        type: 'element',
                        tagName: 'span',
                        properties: { className: ['uth-group-label'] },
                        children: [
                          {
                            type: 'text',
                            value: `Implementation Deep Dives (${drawersInSection.length})`,
                          },
                        ],
                      },
                      {
                        type: 'element',
                        tagName: 'button',
                        properties: {
                          type: 'button',
                          className: ['uth-toggle-all'],
                          'data-uth-toggle-group': '',
                          'aria-expanded': 'false',
                        },
                        children: [
                          { type: 'text', value: `Expand all (${drawersInSection.length})` },
                        ],
                      },
                    ],
                  });
                }
                finalChildren.push(sn);
              }
            } else {
              finalChildren.push(item);
              finalChildren.push(...sectionNodes);
            }

            idx = secEnd;
            continue;
          }

          finalChildren.push(item);
          idx += 1;
        }

        tree.children = finalChildren;

        // 5. Restore protected Shiki code cards and Mermaid diagram cards
        restorePlaceholders(tree, pre.codeCards, pre.mermaidCards);
      })
      .use(rehypeStringify, { allowDangerousHtml: true });

    const vfile = await processor.process(pre.markdown);
    const html = String(vfile);

    const pageTitle =
      pre.extractedTitle ||
      (route.tier === 'internals'
        ? `${route.concept.title} — Internals`
        : route.concept.title);

    // Primary page-level search record + section entries + Source Map symbol entries
    const topSearchEntry: SearchEntry = {
      c: route.concept.code,
      l: route.layer.shortTitle,
      t: route.tier === 'internals' ? 'Internals' : 'Overview',
      title: pageTitle,
      url: route.url,
      symbols: symbolEntries.flatMap((s) => s.symbols).slice(0, 16),
      snippet: truncateSnippet(pre.leadSummary, 148),
    };

    return {
      title: pageTitle,
      leadSummary: pre.leadSummary,
      html,
      toc,
      hasMermaid: pre.mermaidCards.size > 0,
      searchEntries: [topSearchEntry, ...symbolEntries, ...searchEntries],
    };
  })();

  pageCompileCache.set(cacheKey, job);
  return job;
}
