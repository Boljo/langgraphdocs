import { toString } from 'hast-util-to-string';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { resolveDocLink } from './links';

export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

export interface WalkContext {
  inPre: boolean;
  inTd: boolean;
  isSymbolTd: boolean;
}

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

export function enrichHastLinksAndInlineCode(
  node: HastNode,
  currentDocPath: string,
  ctx: WalkContext = { inPre: false, inTd: false, isSymbolTd: false }
): void {
  if (node.type === 'element') {
    if (node.tagName === 'a' && typeof node.properties?.href === 'string') {
      node.properties.href = resolveDocLink(currentDocPath, node.properties.href);
    }

    if (node.tagName === 'code' && !ctx.inPre) {
      const text = toString(node as never);
      if (text.includes('/') || text.includes('::')) {
        addClass(node, 'code-path');
        node.children = splitPathWithWbr(text);
      } else if (
        ctx.inTd &&
        !ctx.isSymbolTd &&
        text.length > 36 &&
        (text.includes(', ') || text.includes('('))
      ) {
        addClass(node, 'code-expr');
        node.children = splitExprWithWbr(text);
      }
      return;
    }

    const nextCtx: WalkContext = {
      inPre: ctx.inPre || node.tagName === 'pre',
      inTd: ctx.inTd || node.tagName === 'td',
      isSymbolTd:
        ctx.isSymbolTd || (node.tagName === 'td' && hasClass(node, 'col-symbol')),
    };

    if (node.children) {
      for (const child of node.children) {
        enrichHastLinksAndInlineCode(child, currentDocPath, nextCtx);
      }
    }
    return;
  }

  if (node.children) {
    for (const child of node.children) {
      enrichHastLinksAndInlineCode(child, currentDocPath, ctx);
    }
  }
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
