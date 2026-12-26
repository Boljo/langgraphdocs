// src/lib/markdown/source-links.ts
// Pure, zero-dependency, erasable-TypeScript resolver for LangGraph 1.3.6 GitHub source links.

import rawManifest from '../../data/langgraph-1.3.6-source-index.json' with { type: 'json' };

export interface SourceIndexManifest {
  repo: string; // "https://github.com/langchain-ai/langgraph"
  tag: string; // "1.3.6"
  commit: string; // "2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26"
  packages: Record<string, string>;
  files: Record<string, number>;
  directories: string[];
  symbols: Record<string, Record<string, number>>;
  reexports?: Record<string, Record<string, number>>;
}

export type SourceLinkKind = 'file' | 'directory' | 'symbol' | 'line';

export interface ResolvedSourceLink {
  /** Full GitHub URL pinned to tag 1.3.6 (never v1.3.6, main, or master). */
  url: string;
  /** Classification of what matched. */
  kind: SourceLinkKind;
  /** Canonical repo-relative file or directory path (no leading or trailing slash). */
  repoPath: string;
  /** 1-indexed start line when deep-linking to #L<start> or #L<start>-L<end>. */
  lineStart?: number;
  /** 1-indexed end line when deep-linking to #L<start>-L<end> (strictly > lineStart). */
  lineEnd?: number;
  /** Normalized symbol key when resolved via Form B (path::Symbol) or Form E (paired table symbol). */
  symbol?: string;
}

export interface DirectoryScope {
  /** Currently active repo-relative directory within the enclosing block/cell, or null. */
  activeDir: string | null;
}

export interface TableRowScope {
  /** Explicitly cited .py files resolved from the row's path cell(s), in appearance order. */
  explicitFiles: string[];
  /** Directories / package globs resolved from the row's path cell(s), in appearance order. */
  directories: string[];
  /** Ordered union of explicitFiles + expanded .py files under directories for Form E lookup. */
  candidateFiles: string[];
}

export type PlainTextSegment =
  | { type: 'text'; value: string }
  | { type: 'link'; text: string; resolved: ResolvedSourceLink };

export interface SourceLinkResolver {
  readonly manifest: SourceIndexManifest;

  /** Create a fresh mutable block-level directory scope ({ activeDir: null }). */
  createScope(initialDir?: string | null): DirectoryScope;

  /**
   * Resolve an inline <code>...</code> text span under Forms A, B, C, or D, mutating `scope`
   * when a package scope token (`langgraph`, `langgraph-checkpoint`, etc.), directory path,
   * or directory-bearing / uniquely-named file path is encountered.
   *
   * Returns `null` when `codeText` is not a verifiable file/dir/file::Symbol reference
   * (including when `codeText` is a bare package-name scope setter like `langgraph`).
   */
  resolveInlineCode(codeText: string, scope?: DirectoryScope): ResolvedSourceLink | null;

  /**
   * Build a Form E `TableRowScope` from the ordered inline `<code>` strings inside a table row's
   * path column cell(s) (`Location`, `Package & Module Path`, `Owning Module`).
   */
  createTableRowScope(pathCellCodeSpans: readonly string[]): TableRowScope;

  /**
   * Resolve an inline `<code>` symbol pill inside a paired table symbol cell (`Symbol`,
   * `Primary Symbols`, etc.) against the row's `TableRowScope` (Form E).
   * If `codeText` is already a Form A–D path or `path::Symbol`, delegates to `resolveInlineCode`.
   */
  resolveTableSymbol(
    codeText: string,
    rowScope: TableRowScope,
    cellScope?: DirectoryScope
  ): ResolvedSourceLink | null;

  /**
   * Split a prose text node around plain-text `libs/...` citations (Form C plain-text citations,
   * e.g. `libs/langgraph/langgraph/pregel/_loop.py:120-135`), preserving surrounding punctuation.
   * If no verifiable `libs/...` citation is present, returns a single `[{ type: 'text', value: text }]`.
   */
  segmentPlainTextCitations(text: string, scope?: DirectoryScope): PlainTextSegment[];

  /** Format a verified file URL (validating optional line bounds against `manifest.files[repoPath]`). */
  formatFileUrl(repoPath: string, lineStart?: number, lineEnd?: number): string;

  /** Format a verified directory URL (`.../tree/1.3.6/<repoDir>`). */
  formatDirectoryUrl(repoDir: string): string;
}

export const PACKAGE_SCOPE_ROOTS: Readonly<Record<string, string>> = {
  langgraph: 'libs/langgraph/langgraph',
  'langgraph-checkpoint': 'libs/checkpoint/langgraph',
  'langgraph-prebuilt': 'libs/prebuilt/langgraph',
  'langgraph-sdk': 'libs/sdk-py/langgraph_sdk',
  'langgraph-cli': 'libs/cli/langgraph_cli',
};

const PACKAGE_SCOPE_ROOT_VALUES: readonly string[] = Object.values(PACKAGE_SCOPE_ROOTS);

export const DEPRECATED_SHIM_FILES: ReadonlySet<string> = new Set([
  'libs/langgraph/langgraph/pregel/types.py',
  'libs/langgraph/langgraph/utils/config.py',
]);

const GLOB_DIR_RE = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/\*$/;
const FORM_B_RE = /^([A-Za-z0-9_./-]+\.py)::([A-Za-z_][A-Za-z0-9_.*]*)(?:\(\))?$/;
const TRAILING_SLASH_DIR_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/$/;
const REPO_FILE_LINE_RE =
  /^(libs\/[A-Za-z0-9_./-]+?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?$/;
const PY_FILE_LINE_RE =
  /^([A-Za-z0-9_./-]+\.py)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?$/;
const TABLE_SYMBOL_RE =
  /^(?:@?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\(\))?|[A-Za-z_][A-Za-z0-9_]*\*)$/;
const PLAIN_TEXT_LIBS_RE =
  /(?<![A-Za-z0-9_./:-])(libs\/[A-Za-z0-9_./-]+(?:::[A-Za-z_][A-Za-z0-9_.*]*(?:\(\))?|:\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?)/g;
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

function slashCount(p: string): number {
  let count = 0;
  for (let i = 0; i < p.length; i++) {
    if (p.charCodeAt(i) === 47) count += 1;
  }
  return count;
}

function dirname(p: string): string | null {
  const idx = p.lastIndexOf('/');
  return idx > 0 ? p.slice(0, idx) : null;
}

function isTestOrExample(p: string): number {
  const wrapped = `/${p}/`;
  return wrapped.includes('/tests/') ||
    wrapped.includes('/examples/') ||
    wrapped.includes('/integration/') ||
    wrapped.includes('example')
    ? 1
    : 0;
}

function packageRank(p: string): number {
  if (p === 'libs/langgraph/langgraph' || p.startsWith('libs/langgraph/langgraph/')) return 0;
  if (p === 'libs/checkpoint/langgraph' || p.startsWith('libs/checkpoint/langgraph/')) return 1;
  if (p === 'libs/prebuilt/langgraph' || p.startsWith('libs/prebuilt/langgraph/')) return 2;
  if (p.startsWith('libs/checkpoint-')) return 3;
  if (p === 'libs/sdk-py' || p.startsWith('libs/sdk-py/')) return 4;
  if (p === 'libs/cli' || p.startsWith('libs/cli/')) return 5;
  return 6;
}

function hasInvalidPathHygiene(rawPath: string, allowSingleTrailingSlash: boolean): boolean {
  if (!rawPath || rawPath.startsWith('/') || rawPath.includes('//')) {
    return true;
  }
  if (!allowSingleTrailingSlash && rawPath.endsWith('/')) {
    return true;
  }
  const core = allowSingleTrailingSlash && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  if (!core || DOT_SEGMENT_RE.test(core)) {
    return true;
  }
  return false;
}

function appendTextSegment(segments: PlainTextSegment[], value: string): void {
  if (!value) return;
  const last = segments[segments.length - 1];
  if (last && last.type === 'text') {
    last.value += value;
  } else {
    segments.push({ type: 'text', value });
  }
}

let cachedManifest: SourceIndexManifest | null = null;
let defaultResolver: SourceLinkResolver | null = null;

/** Load and parse `src/data/langgraph-1.3.6-source-index.json` (cached singleton). */
export function loadCommittedSourceIndex(): SourceIndexManifest {
  if (!cachedManifest) {
    cachedManifest = rawManifest as unknown as SourceIndexManifest;
  }
  return cachedManifest;
}

/** Construct a pure `SourceLinkResolver` from any `SourceIndexManifest` (real or synthetic test fixture). */
export function createSourceLinkResolver(manifest: SourceIndexManifest): SourceLinkResolver {
  if (!manifest || typeof manifest.repo !== 'string' || !manifest.repo.trim()) {
    throw new Error('Invalid SourceIndexManifest: missing repo URL');
  }
  if (manifest.tag !== '1.3.6') {
    throw new Error(
      `Invalid SourceIndexManifest tag "${String(manifest.tag)}": expected exact release tag "1.3.6" (never "v1.3.6", "main", or "master")`
    );
  }

  const baseRepo = manifest.repo.replace(/\/+$/, '');
  const dirSet = new Set<string>(manifest.directories);
  const filesBySuffix = new Map<string, string[]>();
  const dirsBySuffix = new Map<string, string[]>();

  const compareFileCandidates = (a: string, b: string): number => {
    const testDiff = isTestOrExample(a) - isTestOrExample(b);
    if (testDiff !== 0) return testDiff;

    const emptyA = manifest.files[a] === 0 ? 1 : 0;
    const emptyB = manifest.files[b] === 0 ? 1 : 0;
    if (emptyA !== emptyB) return emptyA - emptyB;

    const shimA = DEPRECATED_SHIM_FILES.has(a) ? 1 : 0;
    const shimB = DEPRECATED_SHIM_FILES.has(b) ? 1 : 0;
    if (shimA !== shimB) return shimA - shimB;

    const pkgDiff = packageRank(a) - packageRank(b);
    if (pkgDiff !== 0) return pkgDiff;

    const slashDiff = slashCount(a) - slashCount(b);
    if (slashDiff !== 0) return slashDiff;

    const subpkgA = a.includes('/pregel/') ? 0 : 1;
    const subpkgB = b.includes('/pregel/') ? 0 : 1;
    if (subpkgA !== subpkgB) return subpkgA - subpkgB;

    return a.localeCompare(b);
  };

  const compareDirCandidates = (a: string, b: string): number => {
    const testDiff = isTestOrExample(a) - isTestOrExample(b);
    if (testDiff !== 0) return testDiff;

    const pkgDiff = packageRank(a) - packageRank(b);
    if (pkgDiff !== 0) return pkgDiff;

    const slashDiff = slashCount(a) - slashCount(b);
    if (slashDiff !== 0) return slashDiff;

    return a.localeCompare(b);
  };

  for (const fp of Object.keys(manifest.files)) {
    const parts = fp.split('/');
    for (let k = 0; k < parts.length; k++) {
      const suffix = parts.slice(k).join('/');
      const bucket = filesBySuffix.get(suffix);
      if (bucket) {
        bucket.push(fp);
      } else {
        filesBySuffix.set(suffix, [fp]);
      }
    }
  }
  for (const bucket of filesBySuffix.values()) {
    if (bucket.length > 1) {
      bucket.sort(compareFileCandidates);
    }
  }

  for (const dp of manifest.directories) {
    const parts = dp.split('/');
    for (let k = 0; k < parts.length; k++) {
      const suffix = parts.slice(k).join('/');
      const bucket = dirsBySuffix.get(suffix);
      if (bucket) {
        bucket.push(dp);
      } else {
        dirsBySuffix.set(suffix, [dp]);
      }
    }
  }
  for (const bucket of dirsBySuffix.values()) {
    if (bucket.length > 1) {
      bucket.sort(compareDirCandidates);
    }
  }

  // Precompute indexed Python files (union of symbols and reexports keys) for Form E directory expansion
  const indexedPythonFileSet = new Set<string>(Object.keys(manifest.symbols));
  if (manifest.reexports) {
    for (const fp of Object.keys(manifest.reexports)) {
      indexedPythonFileSet.add(fp);
    }
  }
  const allIndexedPythonFiles = Array.from(indexedPythonFileSet);

  function formatDirectoryUrl(repoDir: string): string {
    if (
      !repoDir ||
      repoDir.startsWith('/') ||
      repoDir.endsWith('/') ||
      repoDir.includes('//') ||
      DOT_SEGMENT_RE.test(repoDir) ||
      !dirSet.has(repoDir)
    ) {
      throw new Error(`Invalid or unknown LangGraph 1.3.6 directory path: "${String(repoDir)}"`);
    }
    return `${baseRepo}/tree/1.3.6/${repoDir}`;
  }

  function formatFileUrl(repoPath: string, lineStart?: number, lineEnd?: number): string {
    if (
      !repoPath ||
      repoPath.startsWith('/') ||
      repoPath.endsWith('/') ||
      repoPath.includes('//') ||
      DOT_SEGMENT_RE.test(repoPath) ||
      !Object.hasOwn(manifest.files, repoPath)
    ) {
      throw new Error(`Invalid or unknown LangGraph 1.3.6 file path: "${String(repoPath)}"`);
    }
    const baseUrl = `${baseRepo}/blob/1.3.6/${repoPath}`;
    const maxLine = manifest.files[repoPath];

    if (
      maxLine >= 1 &&
      lineStart !== undefined &&
      lineEnd !== undefined &&
      Number.isInteger(lineStart) &&
      Number.isInteger(lineEnd) &&
      lineStart >= 1 &&
      lineEnd > lineStart &&
      lineEnd <= maxLine
    ) {
      return `${baseUrl}#L${lineStart}-L${lineEnd}`;
    }

    if (
      maxLine >= 1 &&
      lineStart !== undefined &&
      Number.isInteger(lineStart) &&
      lineStart >= 1 &&
      lineStart <= maxLine &&
      (lineEnd === undefined || lineEnd === lineStart)
    ) {
      return `${baseUrl}#L${lineStart}`;
    }

    return baseUrl;
  }

  function isUsableScopedCandidate(candidateFp: string, query: string): boolean {
    if (!query.includes('/')) {
      return manifest.files[candidateFp] > 0 && !DEPRECATED_SHIM_FILES.has(candidateFp);
    }
    return true;
  }

  function resolveDirectoryPath(rawDir: string, activeDir: string | null): string | null {
    if (hasInvalidPathHygiene(rawDir, true)) {
      return null;
    }
    const d = rawDir.endsWith('/') ? rawDir.slice(0, -1) : rawDir;
    if (!d) return null;

    const isExplicitLibs = d === 'libs' || d.startsWith('libs/');
    if (isExplicitLibs && dirSet.has(d)) {
      return d;
    }

    if (activeDir !== null) {
      const direct = `${activeDir}/${d}`;
      if (dirSet.has(direct) && isTestOrExample(direct) === 0) {
        return direct;
      }

      const parent = dirname(activeDir);
      if (parent) {
        const sibling = `${parent}/${d}`;
        if (dirSet.has(sibling) && isTestOrExample(sibling) === 0) {
          return sibling;
        }
      }

      for (const pkgRoot of PACKAGE_SCOPE_ROOT_VALUES) {
        if (activeDir === pkgRoot || activeDir.startsWith(`${pkgRoot}/`)) {
          const pkgChild = `${pkgRoot}/${d}`;
          if (dirSet.has(pkgChild) && isTestOrExample(pkgChild) === 0) {
            return pkgChild;
          }
        }
      }
    }

    const candidates = dirsBySuffix.get(d);
    if (!candidates) return null;

    if (isExplicitLibs) {
      return candidates[0] ?? null;
    }

    for (const cand of candidates) {
      if (cand.startsWith('libs/') && isTestOrExample(cand) === 0) {
        return cand;
      }
    }
    return null;
  }

  function resolveFilePath(rawFile: string, activeDir: string | null): string | null {
    if (hasInvalidPathHygiene(rawFile, false)) {
      return null;
    }
    const p = rawFile;
    const isExplicitLibs = p.startsWith('libs/');

    if (isExplicitLibs && Object.hasOwn(manifest.files, p)) {
      return p;
    }

    if (activeDir !== null) {
      const direct = `${activeDir}/${p}`;
      if (
        Object.hasOwn(manifest.files, direct) &&
        isTestOrExample(direct) === 0 &&
        isUsableScopedCandidate(direct, p)
      ) {
        return direct;
      }

      const suffixMatches = filesBySuffix.get(p);
      if (suffixMatches) {
        const activePrefix = `${activeDir}/`;
        for (const cand of suffixMatches) {
          if (
            cand.startsWith(activePrefix) &&
            isTestOrExample(cand) === 0 &&
            isUsableScopedCandidate(cand, p)
          ) {
            return cand;
          }
        }
      }

      const parent = dirname(activeDir);
      if (parent) {
        const sib = `${parent}/${p}`;
        if (
          Object.hasOwn(manifest.files, sib) &&
          isTestOrExample(sib) === 0 &&
          isUsableScopedCandidate(sib, p)
        ) {
          return sib;
        }
      }
    }

    const candidates = filesBySuffix.get(p);
    if (!candidates) return null;

    if (isExplicitLibs) {
      return candidates[0] ?? null;
    }

    for (const cand of candidates) {
      if (cand.startsWith('libs/') && isTestOrExample(cand) === 0) {
        return cand;
      }
    }
    return null;
  }

  function maybeUpdateScopeFromFile(
    scope: DirectoryScope | undefined,
    pathPart: string,
    resolvedFilePath: string
  ): void {
    if (!scope) return;
    if (pathPart.includes('/') || (filesBySuffix.get(pathPart)?.length ?? 0) === 1) {
      scope.activeDir = dirname(resolvedFilePath);
    }
  }

  function findWildcardSymbolLine(
    smap: Record<string, number>,
    prefix: string
  ): number | undefined {
    let bestLine: number | undefined;
    let bestKey: string | undefined;
    for (const [key, ln] of Object.entries(smap)) {
      if (!key.startsWith(prefix)) continue;
      if (
        bestLine === undefined ||
        ln < bestLine ||
        (ln === bestLine && bestKey !== undefined && key < bestKey)
      ) {
        bestLine = ln;
        bestKey = key;
      }
    }
    return bestLine;
  }

  function lookupSymbolInSingleFile(filePath: string, sym: string): number | undefined {
    const smap = manifest.symbols[filePath];
    if (smap) {
      if (Object.hasOwn(smap, sym)) {
        return smap[sym];
      }
      if (sym.endsWith('*')) {
        const prefix = sym.slice(0, -1);
        const wildLine = findWildcardSymbolLine(smap, prefix);
        if (wildLine !== undefined) return wildLine;
      } else if (sym.includes('.')) {
        const leaf = sym.split('.').pop();
        if (leaf && Object.hasOwn(smap, leaf)) {
          return smap[leaf];
        }
      }
    }

    if (!sym.endsWith('*')) {
      const rmap = manifest.reexports?.[filePath];
      if (rmap && Object.hasOwn(rmap, sym)) {
        return rmap[sym];
      }
    }
    return undefined;
  }

  function createScope(initialDir: string | null = null): DirectoryScope {
    return { activeDir: initialDir };
  }

  function resolveInlineCode(
    codeText: string,
    scope?: DirectoryScope
  ): ResolvedSourceLink | null {
    const text = codeText.trim();
    if (!text || /\s/.test(text) || /^(?:https?:|mailto:|#)/i.test(text)) {
      return null;
    }

    // 1. Package Scope Setter
    if (Object.hasOwn(PACKAGE_SCOPE_ROOTS, text)) {
      if (scope) {
        scope.activeDir = PACKAGE_SCOPE_ROOTS[text];
      }
      return null;
    }

    // 2. Form D Package Glob (<dir>/*)
    const globMatch = text.match(GLOB_DIR_RE);
    if (globMatch) {
      const dirPart = globMatch[1];
      if (hasInvalidPathHygiene(dirPart, false)) return null;
      const dir = resolveDirectoryPath(dirPart, scope?.activeDir ?? null);
      if (!dir) return null;
      return {
        url: formatDirectoryUrl(dir),
        kind: 'directory',
        repoPath: dir,
      };
    }

    // 3. Form B (<path.py>::<Symbol>)
    const formBMatch = text.match(FORM_B_RE);
    if (formBMatch) {
      const pathPart = formBMatch[1];
      const symbolName = formBMatch[2];
      if (hasInvalidPathHygiene(pathPart, false)) return null;
      const filePath = resolveFilePath(pathPart, scope?.activeDir ?? null);
      if (!filePath) return null;
      maybeUpdateScopeFromFile(scope, pathPart, filePath);

      const line = lookupSymbolInSingleFile(filePath, symbolName);
      const maxLine = manifest.files[filePath] ?? 0;
      if (line !== undefined && Number.isInteger(line) && line >= 1 && line <= maxLine) {
        return {
          url: formatFileUrl(filePath, line),
          kind: 'symbol',
          repoPath: filePath,
          lineStart: line,
          symbol: symbolName,
        };
      }
      return {
        url: formatFileUrl(filePath),
        kind: 'file',
        repoPath: filePath,
        symbol: symbolName,
      };
    }

    // 4a. Form A / Form D Directory with trailing slash (<dir>/)
    if (text.endsWith('/')) {
      if (hasInvalidPathHygiene(text, true) || !TRAILING_SLASH_DIR_RE.test(text)) {
        return null;
      }
      const dir = resolveDirectoryPath(text, scope?.activeDir ?? null);
      if (!dir) return null;
      if (scope) {
        scope.activeDir = dir;
      }
      return {
        url: formatDirectoryUrl(dir),
        kind: 'directory',
        repoPath: dir,
      };
    }

    // 4b. Form A Monorepo Directory without trailing slash (libs/<dir>)
    if (
      (text === 'libs' || text.startsWith('libs/')) &&
      !text.includes('::') &&
      !text.includes(':') &&
      !text.includes('#')
    ) {
      if (hasInvalidPathHygiene(text, false)) return null;
      if (dirSet.has(text)) {
        if (scope) {
          scope.activeDir = text;
        }
        return {
          url: formatDirectoryUrl(text),
          kind: 'directory',
          repoPath: text,
        };
      }
    }

    // 5. Form A / Form C / Form D File & Line/Range Citations
    const fileMatch = text.match(REPO_FILE_LINE_RE) ?? text.match(PY_FILE_LINE_RE);
    if (fileMatch) {
      const pathPart = fileMatch[1];
      if (hasInvalidPathHygiene(pathPart, false)) return null;
      const filePath = resolveFilePath(pathPart, scope?.activeDir ?? null);
      if (!filePath) return null;
      maybeUpdateScopeFromFile(scope, pathPart, filePath);

      const rawStart = fileMatch[2] ?? fileMatch[4];
      const rawEnd = fileMatch[3] ?? fileMatch[5];

      if (rawStart !== undefined) {
        const start = Number(rawStart);
        const end = rawEnd !== undefined ? Number(rawEnd) : undefined;
        const maxLine = manifest.files[filePath] ?? 0;

        if (
          maxLine >= 1 &&
          Number.isInteger(start) &&
          start >= 1 &&
          start <= maxLine &&
          (end === undefined || (Number.isInteger(end) && end >= start && end <= maxLine))
        ) {
          const normEnd = end !== undefined && end > start ? end : undefined;
          return {
            url: formatFileUrl(filePath, start, normEnd),
            kind: 'line',
            repoPath: filePath,
            lineStart: start,
            ...(normEnd !== undefined ? { lineEnd: normEnd } : {}),
          };
        }

        return {
          url: formatFileUrl(filePath),
          kind: 'file',
          repoPath: filePath,
        };
      }

      return {
        url: formatFileUrl(filePath),
        kind: 'file',
        repoPath: filePath,
      };
    }

    return null;
  }

  function createTableRowScope(pathCellCodeSpans: readonly string[]): TableRowScope {
    const scope = createScope();
    const explicitFiles: string[] = [];
    const directories: string[] = [];

    for (const raw of pathCellCodeSpans) {
      const res = resolveInlineCode(raw, scope);
      if (!res) continue;
      if (res.kind === 'directory') {
        if (!directories.includes(res.repoPath)) {
          directories.push(res.repoPath);
        }
      } else if (!explicitFiles.includes(res.repoPath)) {
        explicitFiles.push(res.repoPath);
      }
    }

    const candidateFiles = [...explicitFiles];
    for (const dir of directories) {
      const dirPrefix = `${dir}/`;
      const dirFiles = allIndexedPythonFiles.filter((fp) => fp.startsWith(dirPrefix));
      dirFiles.sort((a, b) => {
        const slashDiff = slashCount(a) - slashCount(b);
        if (slashDiff !== 0) return slashDiff;
        const initA = a.endsWith('/__init__.py') ? 1 : 0;
        const initB = b.endsWith('/__init__.py') ? 1 : 0;
        if (initA !== initB) return initA - initB;
        return a.localeCompare(b);
      });
      for (const fp of dirFiles) {
        if (!candidateFiles.includes(fp)) {
          candidateFiles.push(fp);
        }
      }
    }

    return {
      explicitFiles,
      directories,
      candidateFiles,
    };
  }

  function resolveTableSymbol(
    codeText: string,
    rowScope: TableRowScope,
    cellScope?: DirectoryScope
  ): ResolvedSourceLink | null {
    const direct = resolveInlineCode(codeText, cellScope);
    if (direct) return direct;

    if (rowScope.candidateFiles.length === 0) {
      return null;
    }

    const trimmed = codeText.trim();
    if (!TABLE_SYMBOL_RE.test(trimmed)) {
      return null;
    }
    const clean = trimmed.replace(/^@/, '').replace(/\(\)$/, '');
    const isWildcard = clean.endsWith('*');

    // Pass 1: Exact or wildcard declaration in manifest.symbols across all candidateFiles
    for (const fp of rowScope.candidateFiles) {
      const smap = manifest.symbols[fp];
      if (!smap) continue;
      const maxLine = manifest.files[fp] ?? 0;

      if (isWildcard) {
        const prefix = clean.slice(0, -1);
        const ln = findWildcardSymbolLine(smap, prefix);
        if (ln !== undefined && ln >= 1 && ln <= maxLine) {
          return {
            url: formatFileUrl(fp, ln),
            kind: 'symbol',
            repoPath: fp,
            lineStart: ln,
            symbol: clean,
          };
        }
      } else if (Object.hasOwn(smap, clean)) {
        const ln = smap[clean];
        if (ln >= 1 && ln <= maxLine) {
          return {
            url: formatFileUrl(fp, ln),
            kind: 'symbol',
            repoPath: fp,
            lineStart: ln,
            symbol: clean,
          };
        }
      }
    }

    // Pass 2: Dotted leaf method/attribute fallback in manifest.symbols
    if (!isWildcard && clean.includes('.')) {
      const leaf = clean.split('.').pop();
      if (leaf) {
        for (const fp of rowScope.candidateFiles) {
          const smap = manifest.symbols[fp];
          if (!smap || !Object.hasOwn(smap, leaf)) continue;
          const ln = smap[leaf];
          const maxLine = manifest.files[fp] ?? 0;
          if (ln >= 1 && ln <= maxLine) {
            return {
              url: formatFileUrl(fp, ln),
              kind: 'symbol',
              repoPath: fp,
              lineStart: ln,
              symbol: clean,
            };
          }
        }
      }
    }

    // Pass 3: Module-level import / re-export fallback in manifest.reexports
    if (!isWildcard && manifest.reexports) {
      for (const fp of rowScope.candidateFiles) {
        const rmap = manifest.reexports[fp];
        if (!rmap || !Object.hasOwn(rmap, clean)) continue;
        const ln = rmap[clean];
        const maxLine = manifest.files[fp] ?? 0;
        if (ln >= 1 && ln <= maxLine) {
          return {
            url: formatFileUrl(fp, ln),
            kind: 'symbol',
            repoPath: fp,
            lineStart: ln,
            symbol: clean,
          };
        }
      }
    }

    return null;
  }

  function segmentPlainTextCitations(
    text: string,
    scope?: DirectoryScope
  ): PlainTextSegment[] {
    if (!text.includes('libs/')) {
      return [{ type: 'text', value: text }];
    }

    const segments: PlainTextSegment[] = [];
    let cursor = 0;
    PLAIN_TEXT_LIBS_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = PLAIN_TEXT_LIBS_RE.exec(text)) !== null) {
      const matchStart = match.index;
      const rawMatched = match[1];
      const candidateToken = rawMatched.replace(/[.,;:!?]+$/, '');

      if (matchStart > cursor) {
        appendTextSegment(segments, text.slice(cursor, matchStart));
      }

      const resolved = candidateToken ? resolveInlineCode(candidateToken, scope) : null;
      if (resolved) {
        segments.push({
          type: 'link',
          text: candidateToken,
          resolved,
        });
        const trailingPunct = rawMatched.slice(candidateToken.length);
        if (trailingPunct) {
          appendTextSegment(segments, trailingPunct);
        }
      } else {
        appendTextSegment(segments, rawMatched);
      }

      cursor = matchStart + rawMatched.length;
    }

    if (cursor < text.length) {
      appendTextSegment(segments, text.slice(cursor));
    }

    return segments.length > 0 ? segments : [{ type: 'text', value: text }];
  }

  return {
    manifest,
    createScope,
    resolveInlineCode,
    createTableRowScope,
    resolveTableSymbol,
    segmentPlainTextCitations,
    formatFileUrl,
    formatDirectoryUrl,
  };
}

/** Return the process-wide cached `SourceLinkResolver` backed by `loadCommittedSourceIndex()`. */
export function getDefaultSourceLinkResolver(): SourceLinkResolver {
  if (!defaultResolver) {
    defaultResolver = createSourceLinkResolver(loadCommittedSourceIndex());
  }
  return defaultResolver;
}
