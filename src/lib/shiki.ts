import { createHighlighter, type Highlighter, type ThemeRegistrationRaw } from 'shiki';

const lgEditorialLight: ThemeRegistrationRaw = {
  name: 'lg-editorial-light',
  type: 'light',
  colors: {
    'editor.background': '#F3F2EC',
    'editor.foreground': '#1A212E',
  },
  settings: [
    {
      settings: {
        background: '#F3F2EC',
        foreground: '#1A212E',
      },
    },
    {
      name: 'Comments',
      scope: ['comment', 'punctuation.definition.comment'],
      settings: {
        foreground: '#5D6778',
        fontStyle: 'italic',
      },
    },
    {
      name: 'Structural Keywords',
      scope: [
        'keyword.control',
        'keyword.other',
        'keyword.operator.logical',
        'keyword.operator.wordlike',
        'storage',
        'storage.type',
        'storage.modifier',
      ],
      settings: {
        foreground: '#164E63',
      },
    },
    {
      name: 'Types, Classes & Decorators',
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.other.inherited-class',
        'support.type',
        'support.class',
        'entity.name.function.decorator',
        'meta.function.decorator',
        'punctuation.definition.decorator',
      ],
      settings: {
        foreground: '#5B3278',
      },
    },
    {
      name: 'Functions & Methods',
      scope: [
        'entity.name.function',
        'meta.function-call.generic',
        'support.function',
      ],
      settings: {
        foreground: '#1E40AF',
      },
    },
    {
      name: 'Literals (Strings, Numbers, Constants)',
      scope: [
        'string',
        'punctuation.definition.string',
        'constant.numeric',
        'constant.language',
        'constant.character',
        'support.constant',
      ],
      settings: {
        foreground: '#1F5E3B',
      },
    },
  ],
};

const lgEditorialDark: ThemeRegistrationRaw = {
  name: 'lg-editorial-dark',
  type: 'dark',
  colors: {
    'editor.background': '#171C27',
    'editor.foreground': '#DCE3EE',
  },
  settings: [
    {
      settings: {
        background: '#171C27',
        foreground: '#DCE3EE',
      },
    },
    {
      name: 'Comments',
      scope: ['comment', 'punctuation.definition.comment'],
      settings: {
        foreground: '#96A3B6',
        fontStyle: 'italic',
      },
    },
    {
      name: 'Structural Keywords',
      scope: [
        'keyword.control',
        'keyword.other',
        'keyword.operator.logical',
        'keyword.operator.wordlike',
        'storage',
        'storage.type',
        'storage.modifier',
      ],
      settings: {
        foreground: '#7DD3E8',
      },
    },
    {
      name: 'Types, Classes & Decorators',
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.other.inherited-class',
        'support.type',
        'support.class',
        'entity.name.function.decorator',
        'meta.function.decorator',
        'punctuation.definition.decorator',
      ],
      settings: {
        foreground: '#C9B3F5',
      },
    },
    {
      name: 'Functions & Methods',
      scope: [
        'entity.name.function',
        'meta.function-call.generic',
        'support.function',
      ],
      settings: {
        foreground: '#93C5FD',
      },
    },
    {
      name: 'Literals (Strings, Numbers, Constants)',
      scope: [
        'string',
        'punctuation.definition.string',
        'constant.numeric',
        'constant.language',
        'constant.character',
        'support.constant',
      ],
      settings: {
        foreground: '#8ED4A8',
      },
    },
  ],
};

let highlighterPromise: Promise<Highlighter> | null = null;

export function getShikiHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      langs: ['python'],
      themes: [lgEditorialLight, lgEditorialDark],
    });
  }
  return highlighterPromise;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttrWithNewlines(str: string): string {
  return escapeHtml(str).replace(/\n/g, '&#10;');
}

function styleObjectToString(style?: Record<string, string> | string): string {
  if (!style) return '';
  if (typeof style === 'string') return style;
  return Object.entries(style)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

export interface RenderedAnnotationItem {
  num: number;
  html: string;
}

export async function highlightPythonWithAnnotations(
  cleanCode: string,
  lineAnnotations: Map<number, number>,
  annotationItems: RenderedAnnotationItem[],
  blockId: string
): Promise<string> {
  const highlighter = await getShikiHighlighter();
  const { tokens } = highlighter.codeToTokens(cleanCode, {
    lang: 'python',
    themes: {
      light: 'lg-editorial-light',
      dark: 'lg-editorial-dark',
    },
    defaultColor: false,
  });

  const lineSpans: string[] = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const lineNum = idx + 1;
    const lineTokens = tokens[idx];
    const annNum = lineAnnotations.get(lineNum);

    let inner = '';
    if (!lineTokens || lineTokens.length === 0) {
      inner = '&#8203;';
    } else {
      for (const tok of lineTokens) {
        const styleStr = styleObjectToString(tok.htmlStyle);
        const escaped = escapeHtml(tok.content);
        inner += styleStr ? `<span style="${escapeHtml(styleStr)}">${escaped}</span>` : `<span>${escaped}</span>`;
      }
      if (inner.length === 0) {
        inner = '&#8203;';
      }
    }

    const annAttr = annNum !== undefined ? ` data-ann="${annNum}"` : '';
    const badgeHtml =
      annNum !== undefined
        ? `<button type="button" class="code-ann-badge" data-ann-trigger="${annNum}" aria-label="Highlight annotation ${annNum}">${annNum}</button>`
        : '';

    lineSpans.push(
      `<span class="code-line" data-line="${lineNum}"${annAttr}><span class="code-line-content">${inner}</span>${badgeHtml}</span>`
    );
  }

  const annCount = annotationItems.length;
  const hintHtml =
    annCount > 0
      ? `<span class="code-ann-hint">${annCount} source ${annCount === 1 ? 'annotation' : 'annotations'}</span>`
      : '';

  const dockHtml =
    annCount > 0
      ? `<figcaption class="code-annotations" aria-label="Code annotations"><ol class="code-ann-list">${annotationItems
          .map(
            (item) =>
              `<li class="code-ann-item code-annotation-item" data-annotation-item data-ann-note="${item.num}" tabindex="0"><span class="code-ann-num" aria-hidden="true">${item.num}</span><div class="code-ann-prose">${item.html}</div></li>`
          )
          .join('')}</ol></figcaption>`
      : '';

  return [
    `<figure class="code-card" data-code-card id="${escapeHtml(blockId)}">`,
    `<div class="code-card-toolbar">`,
    `<span class="code-lang-label">Python</span>`,
    hintHtml,
    `<button type="button" class="code-copy-btn" data-copy-code aria-label="Copy Python code">`,
    `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
    `<span data-copy-label>Copy</span>`,
    `</button>`,
    `</div>`,
    `<div class="code-scroll-viewport">`,
    `<pre class="shiki" tabindex="0" role="region" aria-label="Python source code"><code data-clean-source="${escapeAttrWithNewlines(cleanCode)}">${lineSpans.join('')}</code></pre>`,
    `</div>`,
    dockHtml,
    `</figure>`,
  ].join('');
}
