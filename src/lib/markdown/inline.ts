import { toString } from 'hast-util-to-string';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { resolveDocLink } from './links';
import {
  getDefaultSourceLinkResolver,
  type DirectoryScope,
  type SourceLinkResolver,
  type TableRowScope,
} from './source-links';

export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

export interface WalkContext {
  inPre: boolean;
  inAnchor: boolean;
  inSummary: boolean;
  inHeading: boolean;
  inTd: boolean;
  isSymbolTd: boolean;
  scope?: DirectoryScope;
  rowScope?: TableRowScope;
}

const DEFAULT_WALK_CONTEXT: WalkContext = {
  inPre: false,
  inAnchor: false,
  inSummary: false,
  inHeading: false,
  inTd: false,
  isSymbolTd: false,
};

const SCOPE_BLOCK_TAGS = new Set([
  'p',
  'li',
  'td',
  'th',
  'blockquote',
  'dd',
  'dt',
]);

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

function makeWbr(): HastNode {
  return {
    type: 'element',
    tagName: 'wbr',
    properties: {},
    children: [],
  };
}

function splitPathWithWbr(text: string): HastNode[] {
  const out: HastNode[] = [];
  let chunkStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '/' && i < text.length - 1) {
      out.push({ type: 'text', value: text.slice(chunkStart, i + 1) });
      out.push(makeWbr());
      i += 1;
      chunkStart = i;
      continue;
    }
    if (text.startsWith('::', i) && i > chunkStart) {
      out.push({ type: 'text', value: text.slice(chunkStart, i) });
      out.push(makeWbr());
      chunkStart = i;
      i += 2;
      continue;
    }
    i += 1;
  }
  if (chunkStart < text.length) {
    out.push({ type: 'text', value: text.slice(chunkStart) });
  }
  return out;
}

function splitExprWithWbr(text: string): HastNode[] {
  const out: HastNode[] = [];
  let chunkStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text.startsWith(', ', i) && i + 2 < text.length) {
      out.push({ type: 'text', value: text.slice(chunkStart, i + 2) });
      out.push(makeWbr());
      i += 2;
      chunkStart = i;
      continue;
    }
    if (text[i] === '(' && i + 1 < text.length) {
      out.push({ type: 'text', value: text.slice(chunkStart, i + 1) });
      out.push(makeWbr());
      i += 1;
      chunkStart = i;
      continue;
    }
    i += 1;
  }
  if (chunkStart < text.length) {
    out.push({ type: 'text', value: text.slice(chunkStart) });
  }
  return out;
}

function stripPairedTdProps(td: HastNode): {
  isPairedPath: boolean;
  isPairedSymbol: boolean;
} {
  const props = td.properties;
  if (!props) {
    return { isPairedPath: false, isPairedSymbol: false };
  }
  const isPairedPath = Boolean(
    props.dataLgPairedPath || props['data-lg-paired-path']
  );
  const isPairedSymbol = Boolean(
    props.dataLgPairedSymbol || props['data-lg-paired-symbol']
  );
  delete props.dataLgPairedPath;
  delete props.dataLgPairedSymbol;
  delete props['data-lg-paired-path'];
  delete props['data-lg-paired-symbol'];
  return { isPairedPath, isPairedSymbol };
}

function collectInlineCodeTexts(node: HastNode, out: string[]): void {
  if (node.type !== 'element') return;
  const tag = (node.tagName || '').toLowerCase();
  if (tag === 'pre') return;
  if (tag === 'code') {
    out.push(toString(node as never));
    return;
  }
  if (node.children) {
    for (const child of node.children) {
      collectInlineCodeTexts(child, out);
    }
  }
}

function enrichCodeOrthography(
  codeNode: HastNode,
  rawText: string,
  ctx: WalkContext
): void {
  if (rawText.includes('/') || rawText.includes('::')) {
    addClass(codeNode, 'code-path');
    codeNode.children = splitPathWithWbr(rawText);
  } else if (
    ctx.inTd &&
    !ctx.isSymbolTd &&
    rawText.length > 36 &&
    (rawText.includes(', ') || rawText.includes('('))
  ) {
    addClass(codeNode, 'code-expr');
    codeNode.children = splitExprWithWbr(rawText);
  }
}

function makeExternalSourceLinkNode(url: string, children: HastNode[]): HastNode {
  return {
    type: 'element',
    tagName: 'a',
    properties: {
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    children,
  };
}

function walkChildren(
  parent: HastNode,
  currentDocPath: string,
  ctx: WalkContext,
  activeResolver: SourceLinkResolver
): void {
  const children = parent.children;
  if (!children || children.length === 0) return;

  const isExcludedFromLinking =
    ctx.inPre || ctx.inAnchor || ctx.inSummary || ctx.inHeading;
  const parentTag = (parent.tagName || '').toLowerCase();

  for (let i = 0; i < children.length; i++) {
    const child = children[i];

    if (child.type === 'element' && (child.tagName || '').toLowerCase() === 'code') {
      if (!ctx.inPre) {
        const rawText = toString(child as never);
        enrichCodeOrthography(child, rawText, ctx);

        if (!isExcludedFromLinking) {
          const resolved = ctx.rowScope
            ? activeResolver.resolveTableSymbol(rawText, ctx.rowScope, ctx.scope)
            : activeResolver.resolveInlineCode(rawText, ctx.scope);
          if (resolved !== null) {
            children[i] = makeExternalSourceLinkNode(resolved.url, [child]);
          }
        }
      }
      continue;
    }

    if (child.type === 'text') {
      if (!isExcludedFromLinking && parentTag !== 'code') {
        const rawVal = child.value || '';
        const segments = activeResolver.segmentPlainTextCitations(rawVal, ctx.scope);
        if (segments.some((s) => s.type === 'link')) {
          const replacementNodes: HastNode[] = [];
          for (const seg of segments) {
            if (seg.type === 'text') {
              if (seg.value.length > 0) {
                replacementNodes.push({ type: 'text', value: seg.value });
              }
            } else {
              replacementNodes.push(
                makeExternalSourceLinkNode(seg.resolved.url, [
                  { type: 'text', value: seg.text },
                ])
              );
            }
          }
          if (replacementNodes.length > 0) {
            children.splice(i, 1, ...replacementNodes);
            i += replacementNodes.length - 1;
          }
        }
      }
      continue;
    }

    if (child.type === 'element') {
      walkElement(child, currentDocPath, ctx, activeResolver);
    } else if (child.children) {
      walkChildren(child, currentDocPath, ctx, activeResolver);
    }
  }
}

function walkElement(
  el: HastNode,
  currentDocPath: string,
  ctx: WalkContext,
  activeResolver: SourceLinkResolver
): void {
  const tag = (el.tagName || '').toLowerCase();

  if (tag === 'a' && typeof el.properties?.href === 'string') {
    el.properties.href = resolveDocLink(currentDocPath, el.properties.href);
  }

  if (tag === 'code') {
    if (!ctx.inPre) {
      const rawText = toString(el as never);
      enrichCodeOrthography(el, rawText, ctx);
    }
    return;
  }

  if (tag === 'td') {
    stripPairedTdProps(el);
  }

  if (tag === 'tr') {
    if (!el.children || el.children.length === 0) return;

    const pathTds: HastNode[] = [];
    const pairedSymbolTds = new Set<HastNode>();
    for (const child of el.children) {
      if (child.type === 'element' && (child.tagName || '').toLowerCase() === 'td') {
        const { isPairedPath, isPairedSymbol } = stripPairedTdProps(child);
        if (isPairedPath) pathTds.push(child);
        if (isPairedSymbol) pairedSymbolTds.add(child);
      }
    }

    let trRowScope: TableRowScope | undefined;
    if (pathTds.length > 0 && pairedSymbolTds.size > 0) {
      const pathCodeTexts: string[] = [];
      for (const ptd of pathTds) {
        collectInlineCodeTexts(ptd, pathCodeTexts);
      }
      trRowScope = activeResolver.createTableRowScope(pathCodeTexts);
    }

    for (const child of el.children) {
      if (child.type !== 'element') continue;
      const childTag = (child.tagName || '').toLowerCase();
      if (childTag === 'td' || childTag === 'th') {
        const cellCtx: WalkContext = {
          inPre: ctx.inPre,
          inAnchor: ctx.inAnchor,
          inSummary: ctx.inSummary,
          inHeading: ctx.inHeading,
          inTd: ctx.inTd || childTag === 'td',
          isSymbolTd:
            ctx.isSymbolTd || (childTag === 'td' && hasClass(child, 'col-symbol')),
          scope: activeResolver.createScope(),
          rowScope:
            childTag === 'td' && pairedSymbolTds.has(child) ? trRowScope : undefined,
        };
        walkChildren(child, currentDocPath, cellCtx, activeResolver);
      } else {
        walkElement(child, currentDocPath, ctx, activeResolver);
      }
    }
    return;
  }

  const isHeadingTag = /^h[1-6]$/.test(tag);
  const isScopeBlock = SCOPE_BLOCK_TAGS.has(tag);
  const nextCtx: WalkContext = {
    inPre: ctx.inPre || tag === 'pre',
    inAnchor: ctx.inAnchor || tag === 'a',
    inSummary: ctx.inSummary || tag === 'summary',
    inHeading: ctx.inHeading || isHeadingTag,
    inTd: ctx.inTd || tag === 'td',
    isSymbolTd:
      ctx.isSymbolTd || (tag === 'td' && hasClass(el, 'col-symbol')),
    scope: isScopeBlock
      ? activeResolver.createScope()
      : (ctx.scope ?? activeResolver.createScope()),
    rowScope: tag === 'table' ? undefined : ctx.rowScope,
  };

  walkChildren(el, currentDocPath, nextCtx, activeResolver);
}

export function enrichHastLinksAndInlineCode(
  node: HastNode,
  currentDocPath: string,
  ctx: WalkContext = DEFAULT_WALK_CONTEXT,
  resolver?: SourceLinkResolver
): void {
  const activeResolver = resolver ?? getDefaultSourceLinkResolver();
  const normalizedCtx: WalkContext = {
    inPre: Boolean(ctx.inPre),
    inAnchor: Boolean(ctx.inAnchor),
    inSummary: Boolean(ctx.inSummary),
    inHeading: Boolean(ctx.inHeading),
    inTd: Boolean(ctx.inTd),
    isSymbolTd: Boolean(ctx.isSymbolTd),
    scope: ctx.scope,
    rowScope: ctx.rowScope,
  };

  if (node.type === 'element') {
    walkElement(node, currentDocPath, normalizedCtx, activeResolver);
    return;
  }

  const rootCtx: WalkContext = {
    ...normalizedCtx,
    scope: normalizedCtx.scope ?? activeResolver.createScope(),
  };
  walkChildren(node, currentDocPath, rootCtx, activeResolver);
}

export async function renderInlineMarkdown(
  markdown: string,
  currentDocPath: string
): Promise<string> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype)
    .use(() => (tree: HastNode) => {
      enrichHastLinksAndInlineCode(tree, currentDocPath);
      if (
        tree.children &&
        tree.children.length === 1 &&
        tree.children[0].type === 'element' &&
        tree.children[0].tagName === 'p'
      ) {
        tree.children = tree.children[0].children || [];
      }
    })
    .use(rehypeStringify);

  const file = await processor.process(markdown);
  return String(file).trim();
}
