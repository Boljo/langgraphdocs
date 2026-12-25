import {
  escapeHtml,
  highlightPythonWithAnnotations,
  type RenderedAnnotationItem,
} from '../shiki';
import { renderInlineMarkdown } from './inline';

export type MermaidKind = 'flowchart-lr' | 'flowchart-td' | 'sequence';

export interface MermaidBlockRecord {
  id: string;
  kind: MermaidKind;
  rawSource: string;
  html: string;
}

export interface ExtractedBackLink {
  label: string;
  rawHref: string;
}

export interface PreprocessResult {
  markdown: string;
  extractedTitle: string;
  extractedBackLink: ExtractedBackLink | null;
  leadSummary: string;
  codeCards: Map<string, string>;
  mermaidCards: Map<string, MermaidBlockRecord>;
  annotationCount: number;
}

interface PreprocessState {
  currentDocPath: string;
  codeSeq: number;
  mermaidSeq: number;
  codeCards: Map<string, string>;
  mermaidCards: Map<string, MermaidBlockRecord>;
  annotationCount: number;
}

function classifyMermaidKind(rawSource: string): MermaidKind {
  const firstLine =
    rawSource
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('%%')) || '';
  if (/^sequenceDiagram\b/i.test(firstLine)) return 'sequence';
  if (/^(flowchart|graph)\s+(TD|TB)\b/i.test(firstLine)) return 'flowchart-td';
  return 'flowchart-lr';
}

function buildMermaidCardHtml(id: string, kind: MermaidKind, rawSource: string): string {
  const label = kind === 'sequence' ? 'Call Graph · Sequence' : 'Architecture · Flow';
  return [
    `<figure class="mermaid-card" data-mermaid-card data-mermaid-kind="${kind}" id="${escapeHtml(id)}">`,
    `<div class="mermaid-card-toolbar">`,
    `<span class="mermaid-kind-label">${label}</span>`,
    `<button type="button" class="mermaid-expand-btn" data-mermaid-expand aria-label="Expand diagram fullscreen">`,
    `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`,
    `<span>Expand</span>`,
    `</button>`,
    `</div>`,
    `<div class="mermaid-stage mermaid-diagram" data-mermaid data-mermaid-stage data-mermaid-pending="true">`,
    `<pre class="mermaid-source" data-mermaid-src>${escapeHtml(rawSource)}</pre>`,
    `</div>`,
    `</figure>`,
  ].join('');
}

function normalizeTableRowPipes(line: string): string {
  if (!/^\s*\|.*\|\s*$/.test(line)) return line;
  return line.replace(/(`+)([^`]+)\1/g, (_full, ticks: string, inner: string) => {
    const fixedInner = inner.replace(/(?<!\\)\|/g, '\\|');
    return `${ticks}${fixedInner}${ticks}`;
  });
}

function stripMarkdownFormatting(md: string): string {
  const codeSlots: string[] = [];
  const protectedMd = md.replace(/(`+)([^`]+)\1/g, (_full, _ticks: string, code: string) => {
    const idx = codeSlots.length;
    codeSlots.push(code.replace(/\\\|/g, '|'));
    return `\u0000CODE${idx}\u0000`;
  });
  return protectedMd
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSlots[Number(idx)])
    .replace(/\s+/g, ' ')
    .trim();
}

function extractLeadSummary(lines: string[]): string {
  const paraLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('## ')) break;
    if (trimmed.length === 0) {
      if (paraLines.length > 0) break;
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('???') || trimmed.startsWith('!!!') || trimmed.startsWith('|')) {
      if (paraLines.length > 0) break;
      continue;
    }
    paraLines.push(trimmed);
  }
  const clean = stripMarkdownFormatting(paraLines.join(' '));
  if (clean.length <= 200) return clean;
  return `${clean.slice(0, 197).replace(/\s+\S*$/, '')}...`;
}

async function processBlockLines(lines: string[], state: PreprocessState): Promise<string> {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. PyMdown container: ??? info "..." or !!! abstract "..."
    const admMatch = line.match(/^(\?\?\?|!!!)\s+(info|abstract)\s+"([^"]+)"\s*$/);
    if (admMatch) {
      const marker = admMatch[1];
      const kind = admMatch[2];
      const fullTitle = admMatch[3];
      i += 1;

      const bodyLines: string[] = [];
      while (i < lines.length) {
        const nextLine = lines[i];
        if (/^\s*$/.test(nextLine)) {
          bodyLines.push('');
          i += 1;
        } else if (nextLine.startsWith('    ')) {
          bodyLines.push(nextLine.slice(4));
          i += 1;
        } else {
          break;
        }
      }

      while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
      while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();

      const processedInner = await processBlockLines(bodyLines, state);

      if (marker === '???' && kind === 'info') {
        const topicMatch = fullTitle.match(/^Under the hood:\s*(.+)$/i);
        const eyebrow = topicMatch ? 'Under the hood' : 'Deep Dive';
        const topic = topicMatch ? topicMatch[1].trim() : fullTitle.trim();

        out.push('');
        out.push('<details class="uth-drawer" data-uth-drawer>');
        out.push(
          `<summary class="uth-summary"><span class="uth-eyebrow">${escapeHtml(eyebrow)}</span><span class="uth-title">${escapeHtml(topic)}</span><span class="uth-chevron" aria-hidden="true"></span></summary>`
        );
        out.push('<div class="uth-body">');
        out.push('');
        out.push(processedInner);
        out.push('');
        out.push('</div>');
        out.push('</details>');
        out.push('');
      } else {
        out.push('');
        out.push(`<div data-portal-card data-portal-title="${escapeHtml(fullTitle)}">`);
        out.push('');
        out.push(processedInner);
        out.push('');
        out.push('</div>');
        out.push('');
      }
      continue;
    }

    // 2. Python code fence with optional # (n)! annotations + trailing <ol>
    if (/^```python\s*$/.test(line)) {
      i += 1;
      const rawCodeLines: string[] = [];
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        rawCodeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }

      const cleanCodeLines: string[] = [];
      const lineAnnotations = new Map<number, number>();
      const expectedBadges = new Set<number>();

      for (let idx = 0; idx < rawCodeLines.length; idx++) {
        const rawLine = rawCodeLines[idx];
        const annMatch = rawLine.match(/^(.*?)\s*#\s*\((\d+)\)!\s*$/);
        if (annMatch) {
          cleanCodeLines.push(annMatch[1]);
          const badgeNum = Number(annMatch[2]);
          lineAnnotations.set(idx + 1, badgeNum);
          expectedBadges.add(badgeNum);
        } else {
          cleanCodeLines.push(rawLine);
        }
      }

      const annotationItems: RenderedAnnotationItem[] = [];

      if (expectedBadges.size > 0) {
        let cursor = i;
        while (cursor < lines.length && /^\s*$/.test(lines[cursor])) {
          cursor += 1;
        }

        const maxBadge = Math.max(...expectedBadges);
        while (cursor < lines.length) {
          const itemMatch = lines[cursor].match(/^(\d+)\.\s+(.*)$/);
          if (!itemMatch) break;
          const itemNum = Number(itemMatch[1]);
          if (!expectedBadges.has(itemNum) && itemNum > maxBadge) break;

          const itemParts = [itemMatch[2]];
          cursor += 1;

          while (cursor < lines.length && /^(?: {2,}|\t)+\S/.test(lines[cursor])) {
            itemParts.push(lines[cursor].trim());
            cursor += 1;
          }

          const html = await renderInlineMarkdown(itemParts.join(' '), state.currentDocPath);
          annotationItems.push({ num: itemNum, html });

          // Peek across blank lines ONLY if the next non-blank line continues the expected annotation list
          let peek = cursor;
          while (peek < lines.length && /^\s*$/.test(lines[peek])) {
            peek += 1;
          }
          if (peek > cursor && peek < lines.length) {
            const nextMatch = lines[peek].match(/^(\d+)\.\s+/);
            if (nextMatch && expectedBadges.has(Number(nextMatch[1])) && annotationItems.length < expectedBadges.size) {
              cursor = peek;
              continue;
            }
          }
          if (peek > cursor) {
            break;
          }
        }

        if (annotationItems.length > 0) {
          i = cursor;
        }
      }

      state.codeSeq += 1;
      state.annotationCount += annotationItems.length;
      const blockId = `code-block-${state.codeSeq}`;
      const cleanCode = cleanCodeLines.join('\n');
      const cardHtml = await highlightPythonWithAnnotations(
        cleanCode,
        lineAnnotations,
        annotationItems,
        blockId
      );
      state.codeCards.set(blockId, cardHtml);

      out.push('');
      out.push(`<div data-lg-code-placeholder="${blockId}"></div>`);
      out.push('');
      continue;
    }

    // 3. Mermaid code fence
    if (/^```mermaid\s*$/.test(line)) {
      i += 1;
      const mermaidLines: string[] = [];
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        mermaidLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }

      state.mermaidSeq += 1;
      const id = `mermaid-${state.mermaidSeq}`;
      const rawSource = mermaidLines.join('\n').trim();
      const kind = classifyMermaidKind(rawSource);
      const html = buildMermaidCardHtml(id, kind, rawSource);
      state.mermaidCards.set(id, { id, kind, rawSource, html });

      out.push('');
      out.push(`<div data-lg-mermaid-placeholder="${id}"></div>`);
      out.push('');
      continue;
    }

    // 4. Other code fences (defensive pass-through without touching pipe chars)
    if (/^```\S*/.test(line)) {
      out.push(line);
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        out.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        out.push(lines[i]);
        i += 1;
      }
      continue;
    }

    // 5. GFM pipe-table inline-code pipe normalization
    out.push(normalizeTableRowPipes(line));
    i += 1;
  }

  return out.join('\n');
}

export async function preprocessDocMarkdown(
  rawMarkdown: string,
  currentDocPath: string
): Promise<PreprocessResult> {
  const lines = rawMarkdown.replace(/\r\n/g, '\n').split('\n');
  let cursor = 0;

  while (cursor < lines.length && lines[cursor].trim() === '') {
    cursor += 1;
  }

  let extractedTitle = '';
  if (cursor < lines.length) {
    const h1Match = lines[cursor].match(/^#\s+(.+)$/);
    if (h1Match) {
      extractedTitle = h1Match[1].trim();
      cursor += 1;
    }
  }

  while (cursor < lines.length && lines[cursor].trim() === '') {
    cursor += 1;
  }

  let extractedBackLink: ExtractedBackLink | null = null;
  if (cursor < lines.length) {
    const backMatch = lines[cursor].match(/^\[←\s*([^\]]+)\]\(([^)]+)\)\s*$/);
    if (backMatch) {
      extractedBackLink = {
        label: backMatch[1].trim(),
        rawHref: backMatch[2].trim(),
      };
      cursor += 1;
    }
  }

  while (cursor < lines.length && lines[cursor].trim() === '') {
    cursor += 1;
  }

  const remainingLines = lines.slice(cursor);
  const leadSummary = extractLeadSummary(remainingLines);

  const state: PreprocessState = {
    currentDocPath,
    codeSeq: 0,
    mermaidSeq: 0,
    codeCards: new Map(),
    mermaidCards: new Map(),
    annotationCount: 0,
  };

  const markdown = await processBlockLines(remainingLines, state);

  return {
    markdown,
    extractedTitle,
    extractedBackLink,
    leadSummary,
    codeCards: state.codeCards,
    mermaidCards: state.mermaidCards,
    annotationCount: state.annotationCount,
  };
}
