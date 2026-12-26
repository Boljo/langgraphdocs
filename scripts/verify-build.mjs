#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = path.join(ROOT, 'docs');
const DIST = path.join(ROOT, 'dist');
const CURRICULUM_PATH = path.join(ROOT, 'src', 'data', 'curriculum.ts');
const SOURCE_INDEX_PATH = path.join(ROOT, 'src', 'data', 'langgraph-1.3.6-source-index.json');

function fail(message) {
  console.error(`✖ verify-build failed: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
for (const arg of args) {
  if (arg !== '--frozen-docs') {
    fail(`Unknown CLI option "${arg}". Supported options: --frozen-docs`);
  }
}
const FROZEN_DOCS = args.includes('--frozen-docs');

// 1. Optional frozen-docs invariant (for non-content / tooling verification)
if (FROZEN_DOCS) {
  try {
    const diffHead = execFileSync('git', ['-C', ROOT, 'diff', 'HEAD', '--', 'docs/'], {
      encoding: 'utf8',
    }).trim();
    if (diffHead) {
      fail(`./docs/ has uncommitted modifications:\n${diffHead.slice(0, 500)}`);
    }

    const untrackedDocs = execFileSync(
      'git',
      ['-C', ROOT, 'ls-files', '--others', '--exclude-standard', '--', 'docs/'],
      { encoding: 'utf8' }
    ).trim();
    if (untrackedDocs) {
      fail(`./docs/ contains untracked files:\n${untrackedDocs}`);
    }

    let hasOriginMaster = false;
    try {
      execFileSync('git', ['-C', ROOT, 'rev-parse', '--verify', 'origin/master'], {
        stdio: 'ignore',
      });
      hasOriginMaster = true;
    } catch {
      // origin/master ref not fetched in shallow clones
    }

    if (hasOriginMaster) {
      const diffOrigin = execFileSync(
        'git',
        ['-C', ROOT, 'diff', 'origin/master', '--', 'docs/'],
        { encoding: 'utf8' }
      ).trim();
      if (diffOrigin) {
        fail(`./docs/ differs from origin/master:\n${diffOrigin.slice(0, 500)}`);
      }
    }
  } catch (err) {
    fail(`Git frozen-docs verification failed: ${err.message}`);
  }
}

// 2. Load canonical routes from src/data/curriculum.ts & verify 1:1 ./docs/ bijection
function loadCurriculumRoutes() {
  if (!fs.existsSync(CURRICULUM_PATH)) {
    fail(`Missing curriculum registry at ${CURRICULUM_PATH}`);
  }
  const src = fs.readFileSync(CURRICULUM_PATH, 'utf8');
  const baseMatch = src.match(/export\s+const\s+BASE_PATH\s*=\s*['"]([^'"]+)['"]/);
  const basePrefix = baseMatch ? baseMatch[1] : '/langgraphdocs';

  const conceptsIdx = src.indexOf('export const CONCEPTS');
  if (conceptsIdx === -1) {
    fail('Could not locate CONCEPTS export in src/data/curriculum.ts');
  }
  const arrayStart = src.indexOf('[', conceptsIdx);
  const arrayEnd = src.indexOf('];', arrayStart);
  if (arrayStart === -1 || arrayEnd === -1) {
    fail('Could not locate CONCEPTS array bounds in src/data/curriculum.ts');
  }
  const conceptsBody = src.slice(arrayStart + 1, arrayEnd);

  const objectBlocks = conceptsBody.match(/\{[\s\S]*?\}/g) || [];
  const routes = [];
  for (const block of objectBlocks) {
    const conceptDocMatch = block.match(/\bconceptDocPath:\s*['"]([^'"]+)['"]/);
    const internalsDocMatch = block.match(/\binternalsDocPath:\s*['"]([^'"]+)['"]/);
    const conceptSlugMatch = block.match(/\bconceptSlug:\s*(undefined|['"][^'"]+['"])/);
    const internalsSlugMatch = block.match(/\binternalsSlug:\s*['"]([^'"]+)['"]/);

    if (!conceptDocMatch || !internalsDocMatch || !conceptSlugMatch || !internalsSlugMatch) {
      fail(`Malformed ConceptDef entry in src/data/curriculum.ts:\n${block}`);
    }

    const conceptDocPath = conceptDocMatch[1];
    const internalsDocPath = internalsDocMatch[1];
    const rawConceptSlug = conceptSlugMatch[1];
    const conceptSlug =
      rawConceptSlug === 'undefined' ? '' : `${rawConceptSlug.slice(1, -1)}/`;
    const internalsSlug = `${internalsSlugMatch[1]}/`;

    routes.push({
      docPath: conceptDocPath,
      slug: conceptSlug,
      url: `${basePrefix}/${conceptSlug}`,
    });
    routes.push({
      docPath: internalsDocPath,
      slug: internalsSlug,
      url: `${basePrefix}/${internalsSlug}`,
    });
  }

  if (routes.length < 26) {
    fail(`Expected at least 26 routes in src/data/curriculum.ts, parsed ${routes.length}`);
  }
  return { basePrefix, routes };
}

function listMarkdownFiles(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listMarkdownFiles(path.join(dir, entry.name), relPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(relPath);
    }
  }
  return out.sort();
}

function listHtmlFiles(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listHtmlFiles(path.join(dir, entry.name), relPath));
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      out.push(relPath);
    }
  }
  return out.sort();
}

function parseBlockCounts(lines, counts, docPath) {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // PyMdown container: ??? info "..." or !!! abstract "..."
    const admMatch = line.match(/^(\?\?\?|!!!)\s+(info|abstract)\s+"([^"]+)"\s*$/);
    if (admMatch) {
      if (admMatch[1] === '???' && admMatch[2] === 'info') {
        counts.drawers += 1;
      } else if (admMatch[1] === '!!!' && admMatch[2] === 'abstract') {
        counts.portals += 1;
      }
      i += 1;
      const bodyLines = [];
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
      parseBlockCounts(bodyLines, counts, docPath);
      continue;
    }

    // Python code fence with optional # (n)! annotations
    if (/^```python\s*$/.test(line)) {
      i += 1;
      const expectedBadges = new Set();
      let markerOccurrences = 0;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        const annMatch = lines[i].match(/^(.*?)\s*#\s*\((\d+)\)!\s*$/);
        if (annMatch) {
          markerOccurrences += 1;
          expectedBadges.add(Number(annMatch[2]));
        }
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }

      if (expectedBadges.size > 0) {
        if (markerOccurrences !== expectedBadges.size) {
          fail(`${docPath} contains duplicate # (n)! badge numbers inside a single Python fence`);
        }

        let cursor = i;
        while (cursor < lines.length && /^\s*$/.test(lines[cursor])) {
          cursor += 1;
        }

        const maxBadge = Math.max(...expectedBadges);
        const foundBadges = [];
        while (cursor < lines.length) {
          const itemMatch = lines[cursor].match(/^(\d+)\.\s+(.*)$/);
          if (!itemMatch) break;
          const itemNum = Number(itemMatch[1]);
          if (!expectedBadges.has(itemNum) && itemNum > maxBadge) break;

          foundBadges.push(itemNum);
          cursor += 1;

          while (cursor < lines.length && /^(?: {2,}|\t)+\S/.test(lines[cursor])) {
            cursor += 1;
          }

          let peek = cursor;
          while (peek < lines.length && /^\s*$/.test(lines[peek])) {
            peek += 1;
          }
          if (peek > cursor && peek < lines.length) {
            const nextMatch = lines[peek].match(/^(\d+)\.\s+/);
            if (
              nextMatch &&
              expectedBadges.has(Number(nextMatch[1])) &&
              foundBadges.length < expectedBadges.size
            ) {
              cursor = peek;
              continue;
            }
          }
          if (peek > cursor) {
            break;
          }
        }

        if (
          foundBadges.length !== expectedBadges.size ||
          new Set(foundBadges).size !== expectedBadges.size ||
          !foundBadges.every((num) => expectedBadges.has(num))
        ) {
          fail(
            `${docPath} has ${expectedBadges.size} # (n)! code marker(s) ([${[...expectedBadges].join(', ')}]) but mismatched annotation list item(s) ([${foundBadges.join(', ')}])`
          );
        }

        counts.annotations += foundBadges.length;
        i = cursor;
      }
      continue;
    }

    // Mermaid code fence
    if (/^```mermaid\s*$/.test(line)) {
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }
      counts.mermaids += 1;
      continue;
    }

    // Other code fences
    if (/^```\S*/.test(line)) {
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      continue;
    }

    i += 1;
  }
}

const { basePrefix: BASE_PREFIX, routes: EXPECTED_ROUTES } = loadCurriculumRoutes();

if (!fs.existsSync(DOCS)) {
  fail(`docs/ directory missing at ${DOCS}`);
}

const registeredDocs = new Set(EXPECTED_ROUTES.map((r) => r.docPath));
const diskDocs = listMarkdownFiles(DOCS);

for (const diskDoc of diskDocs) {
  if (!registeredDocs.has(diskDoc)) {
    fail(`Orphaned Markdown file in ./docs/ not registered in curriculum.ts: docs/${diskDoc}`);
  }
}
for (const route of EXPECTED_ROUTES) {
  const absDoc = path.join(DOCS, route.docPath);
  if (!fs.existsSync(absDoc)) {
    fail(`Missing source Markdown file registered in curriculum.ts: ${absDoc}`);
  }
}

// 3. Verify dist/ output, search-index.json, and all compiled HTML routes
if (!fs.existsSync(DIST)) {
  fail(`dist/ directory missing at ${DIST}. Run npm run build first.`);
}

const searchIndexPath = path.join(DIST, 'search-index.json');
if (!fs.existsSync(searchIndexPath)) {
  fail('Missing dist/search-index.json');
}
const searchEntries = JSON.parse(fs.readFileSync(searchIndexPath, 'utf8'));
if (!Array.isArray(searchEntries) || searchEntries.length < EXPECTED_ROUTES.length) {
  fail(
    `dist/search-index.json expected >= ${EXPECTED_ROUTES.length} entries, got ${searchEntries?.length}`
  );
}

const htmlByRoute = new Map();
const idsByRoute = new Map();

let totalAnnotations = 0;
let totalDrawers = 0;
let totalMermaids = 0;
let totalPortals = 0;

for (const route of EXPECTED_ROUTES) {
  const rawMd = fs.readFileSync(path.join(DOCS, route.docPath), 'utf8');
  const mdLines = rawMd.replace(/\r\n/g, '\n').split('\n');
  const expected = { annotations: 0, drawers: 0, mermaids: 0, portals: 0 };
  parseBlockCounts(mdLines, expected, `docs/${route.docPath}`);

  const filePath = path.join(DIST, route.slug, 'index.html');
  if (!fs.existsSync(filePath)) {
    fail(`Missing compiled HTML route: ${filePath}`);
  }
  const html = fs.readFileSync(filePath, 'utf8');
  htmlByRoute.set(route.url, html);

  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }
  idsByRoute.set(route.url, ids);

  // Polarity & zero-leak checks
  if (!html.includes('<html lang="en" data-theme="light"')) {
    fail(`${route.url} does not declare <html lang="en" data-theme="light">`);
  }
  if (/prefers-color-scheme/.test(html)) {
    fail(`${route.url} contains prefers-color-scheme inside HTML/inline scripts`);
  }
  if (/#\s*\(\d+\)!/.test(html)) {
    fail(`${route.url} leaked raw PyMdown code annotation marker # (n)!`);
  }
  if (/\?\?\?\s+info\b/.test(html) || /!!!\s+abstract\b/.test(html)) {
    fail(`${route.url} leaked raw PyMdown ??? info or !!! abstract directive`);
  }
  if (/data-lg-(code|mermaid)-placeholder/.test(html)) {
    fail(`${route.url} leaked unreplaced placeholder element`);
  }

  // Per-route source-to-HTML compilation parity
  const pageAnnotations = (html.match(/\bdata-annotation-item\b/g) || []).length;
  const pageDrawers = (html.match(/<details\b/g) || []).length;
  const pageMermaids = (html.match(/\bdata-mermaid-stage\b/g) || []).length;
  const pagePortals = (html.match(/\bclass="internals-portal-card"/g) || []).length;

  if (pageAnnotations !== expected.annotations) {
    fail(
      `${route.url} (docs/${route.docPath}): expected ${expected.annotations} compiled annotation items, found ${pageAnnotations}`
    );
  }
  if (pageDrawers !== expected.drawers) {
    fail(
      `${route.url} (docs/${route.docPath}): expected ${expected.drawers} compiled <details> drawers, found ${pageDrawers}`
    );
  }
  if (pageMermaids !== expected.mermaids) {
    fail(
      `${route.url} (docs/${route.docPath}): expected ${expected.mermaids} compiled Mermaid stages, found ${pageMermaids}`
    );
  }
  if (pagePortals !== expected.portals) {
    fail(
      `${route.url} (docs/${route.docPath}): expected ${expected.portals} compiled portal cards, found ${pagePortals}`
    );
  }

  totalAnnotations += pageAnnotations;
  totalDrawers += pageDrawers;
  totalMermaids += pageMermaids;
  totalPortals += pagePortals;
}

// 4. 100% internal link, anchor, and static asset integrity
for (const [routeUrl, html] of htmlByRoute.entries()) {
  for (const m of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|mailto:|tel:|data:)/i.test(ref)) continue;

    if (!ref.startsWith('#') && !ref.startsWith(`${BASE_PREFIX}/`)) {
      fail(`${routeUrl} contains unprefixed or invalid internal reference "${ref}"`);
    }
    if (/\.md(#|$)/i.test(ref)) {
      fail(`${routeUrl} contains unrewritten Markdown reference "${ref}"`);
    }

    if (ref.startsWith('#')) {
      const hash = ref.slice(1);
      if (hash && !idsByRoute.get(routeUrl)?.has(hash)) {
        fail(`${routeUrl} links to missing local anchor #${hash}`);
      }
      continue;
    }

    const [pathPart, hashPart] = ref.split('#');
    if (/\.[a-z0-9]+$/i.test(pathPart)) {
      const relAsset = pathPart.slice(BASE_PREFIX.length);
      const assetPath = path.join(DIST, relAsset);
      if (!fs.existsSync(assetPath)) {
        fail(`${routeUrl} references missing static asset ${ref} (${assetPath})`);
      }
      continue;
    }

    const normalizedRoute = pathPart.endsWith('/') ? pathPart : `${pathPart}/`;
    if (!htmlByRoute.has(normalizedRoute)) {
      fail(`${routeUrl} links to unknown route ${ref}`);
    }
    if (hashPart && !idsByRoute.get(normalizedRoute)?.has(hashPart)) {
      fail(`${routeUrl} links to missing target anchor ${ref}`);
    }
  }
}

// 5. LangGraph 1.3.6 Source-Reference Link & HTML Nesting Verification
if (!fs.existsSync(SOURCE_INDEX_PATH)) {
  fail(`Missing committed source index manifest at ${SOURCE_INDEX_PATH}`);
}

let sourceManifest;
try {
  sourceManifest = JSON.parse(fs.readFileSync(SOURCE_INDEX_PATH, 'utf8'));
} catch (err) {
  fail(`Failed to parse ${SOURCE_INDEX_PATH}: ${err.message}`);
}

if (sourceManifest.repo !== 'https://github.com/langchain-ai/langgraph') {
  fail(
    `Invalid source index repo "${sourceManifest.repo}" (expected "https://github.com/langchain-ai/langgraph")`
  );
}
if (sourceManifest.tag !== '1.3.6') {
  fail(`Invalid source index tag "${sourceManifest.tag}" (expected exact tag "1.3.6")`);
}
if (sourceManifest.commit !== '2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26') {
  fail(
    `Invalid source index commit "${sourceManifest.commit}" (expected "2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26")`
  );
}
if (
  !sourceManifest.files ||
  typeof sourceManifest.files !== 'object' ||
  Array.isArray(sourceManifest.files)
) {
  fail('Source index manifest missing valid "files" dictionary');
}
if (!Array.isArray(sourceManifest.directories)) {
  fail('Source index manifest missing valid "directories" array');
}
if (
  !sourceManifest.symbols ||
  typeof sourceManifest.symbols !== 'object' ||
  Array.isArray(sourceManifest.symbols)
) {
  fail('Source index manifest missing valid "symbols" dictionary');
}

const manifestFileEntries = Object.entries(sourceManifest.files);
if (manifestFileEntries.length !== 714) {
  fail(`Expected 714 tracked files in source index manifest, got ${manifestFileEntries.length}`);
}
if (sourceManifest.directories.length !== 161) {
  fail(
    `Expected 161 directories in source index manifest, got ${sourceManifest.directories.length}`
  );
}

for (const [fp, lineCount] of manifestFileEntries) {
  if (fp.includes('__pycache__') || fp.endsWith('.pyc')) {
    fail(`Source index manifest contains forbidden __pycache__/.pyc entry: ${fp}`);
  }
  if (!Number.isInteger(lineCount) || lineCount < 0) {
    fail(`Source index manifest has invalid line count ${lineCount} for ${fp}`);
  }
}

const manifestDirSet = new Set(sourceManifest.directories);
if (manifestDirSet.size !== 161) {
  fail('Source index manifest "directories" contains duplicate entries');
}
for (const dp of sourceManifest.directories) {
  if (typeof dp !== 'string' || dp.includes('__pycache__') || dp.endsWith('.pyc')) {
    fail(`Source index manifest contains invalid directory entry: ${dp}`);
  }
}

for (const [mapLabel, mapObj] of [
  ['symbols', sourceManifest.symbols],
  ['reexports', sourceManifest.reexports || {}],
]) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) {
    fail(`Source index manifest "${mapLabel}" must be an object`);
  }
  for (const [fp, symTable] of Object.entries(mapObj)) {
    if (!Object.hasOwn(sourceManifest.files, fp)) {
      fail(`Source index manifest ${mapLabel} references unknown file "${fp}"`);
    }
    const maxLine = sourceManifest.files[fp];
    for (const [sym, ln] of Object.entries(symTable || {})) {
      if (!Number.isInteger(ln) || ln < 1 || ln > maxLine) {
        fail(
          `Source index manifest ${mapLabel}["${fp}"]["${sym}"] line ${ln} out of bounds (1..${maxLine})`
        );
      }
    }
  }
}

const allDistHtmlFiles = listHtmlFiles(DIST);
if (allDistHtmlFiles.length < EXPECTED_ROUTES.length) {
  fail(
    `Expected at least ${EXPECTED_ROUTES.length} HTML files in dist/, found ${allDistHtmlFiles.length}`
  );
}
const distHtmlSet = new Set(allDistHtmlFiles);
for (const route of EXPECTED_ROUTES) {
  const expectedRel = route.slug ? `${route.slug}index.html` : 'index.html';
  if (!distHtmlSet.has(expectedRel)) {
    fail(`Expected route HTML file missing from recursive dist/ scan: dist/${expectedRel}`);
  }
}

const BLOB_PREFIX = 'https://github.com/langchain-ai/langgraph/blob/1.3.6/';
const TREE_PREFIX = 'https://github.com/langchain-ai/langgraph/tree/1.3.6/';
let totalSourceLinks = 0;

for (const relHtml of allDistHtmlFiles) {
  const htmlLabel = `dist/${relHtml}`;
  const rawHtml = fs.readFileSync(path.join(DIST, relHtml), 'utf8');
  const cleanHtml = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

  // 5a. Balanced <a>...</a> and zero nested <a> tags
  let anchorDepth = 0;
  for (const m of cleanHtml.matchAll(/<a(?=[\s>/])[^>]*>|<\/a\s*>/gi)) {
    const token = m[0];
    if (token.startsWith('</')) {
      anchorDepth -= 1;
      if (anchorDepth < 0) {
        fail(`${htmlLabel} contains unmatched closing </a> tag`);
      }
    } else if (!token.endsWith('/>')) {
      anchorDepth += 1;
      if (anchorDepth > 1) {
        fail(`${htmlLabel} contains nested <a>...<a> tags near: ${token.slice(0, 140)}`);
      }
    }
  }
  if (anchorDepth !== 0) {
    fail(`${htmlLabel} has ${anchorDepth} unclosed <a> tag(s) at EOF`);
  }

  // 5b. Per-element exclusion zones (NEVER cross-block regexes!)
  for (const m of cleanHtml.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
    if (/<a(?=[\s>/])/i.test(m[1])) {
      fail(`${htmlLabel} contains interactive <a> inside <summary>: ${m[0].slice(0, 160)}`);
    }
  }

  for (const m of cleanHtml.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)) {
    if (/<a(?=[\s>/])|langchain-ai\/langgraph/i.test(m[1])) {
      fail(`${htmlLabel} contains source link inside <pre>`);
    }
  }

  for (const m of cleanHtml.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    if (/<a(?=[\s>/])[^>]*langchain-ai\/langgraph/i.test(m[2])) {
      fail(`${htmlLabel} contains source link inside <${m[1]}>`);
    }
  }

  if (/data-lg-paired-(symbol|path)|dataLgPaired(Symbol|Path)/i.test(cleanHtml)) {
    fail(`${htmlLabel} leaked transient data-lg-paired-(symbol|path) attribute`);
  }

  // 5c. 100% LangGraph GitHub URL & line-bound validation
  for (const m of cleanHtml.matchAll(/<a(?=[\s>/])([^>]*)>/gi)) {
    const attrs = m[1];
    const hrefMatch = attrs.match(/\bhref=(?:"([^"]*)"|'([^']*)')/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1] ?? hrefMatch[2] ?? '';

    if (!/langchain-ai\/langgraph|\/v1\.3\.6(?:\/|$)/i.test(href)) {
      continue;
    }

    if (/\/(?:v1\.3\.6|main|master)(?:\/|$)/i.test(href)) {
      fail(`${htmlLabel} contains forbidden ref (v1.3.6/main/master) in source URL: ${href}`);
    }

    const isBlob = href.startsWith(BLOB_PREFIX);
    const isTree = href.startsWith(TREE_PREFIX);
    if (!isBlob && !isTree) {
      fail(`${htmlLabel} contains non-canonical LangGraph GitHub URL: ${href}`);
    }

    if (!/\btarget=(?:"_blank"|'_blank')/i.test(attrs)) {
      fail(`${htmlLabel} source link missing target="_blank": ${href}`);
    }
    if (!/\brel=(?:"noopener noreferrer"|'noopener noreferrer')/i.test(attrs)) {
      fail(`${htmlLabel} source link missing rel="noopener noreferrer": ${href}`);
    }

    const rest = href.slice(isBlob ? BLOB_PREFIX.length : TREE_PREFIX.length);
    if (!rest || rest.startsWith('/') || rest.endsWith('/') || rest.includes('//')) {
      fail(`${htmlLabel} source link has malformed path slashes: ${href}`);
    }

    const hashParts = rest.split('#');
    if (hashParts.length > 2) {
      fail(`${htmlLabel} source link contains multiple # fragments: ${href}`);
    }

    if (isTree) {
      if (hashParts.length > 1) {
        fail(`${htmlLabel} directory tree link must not carry # fragment: ${href}`);
      }
      if (!manifestDirSet.has(rest)) {
        fail(`${htmlLabel} directory tree link points to unknown directory "${rest}": ${href}`);
      }
    } else {
      const [repoPath, hashPart] = hashParts;
      if (!repoPath || repoPath.endsWith('/') || !Object.hasOwn(sourceManifest.files, repoPath)) {
        fail(`${htmlLabel} blob link points to unknown file "${repoPath}": ${href}`);
      }
      if (hashPart !== undefined) {
        const lm = hashPart.match(/^L([1-9]\d*)(?:-L([1-9]\d*))?$/);
        if (!lm) {
          fail(`${htmlLabel} blob link has invalid #L fragment "#${hashPart}": ${href}`);
        }
        const start = Number(lm[1]);
        const end = lm[2] !== undefined ? Number(lm[2]) : undefined;
        const maxLine = sourceManifest.files[repoPath];
        if (
          maxLine < 1 ||
          start < 1 ||
          start > maxLine ||
          (end !== undefined && (end <= start || end > maxLine))
        ) {
          fail(
            `${htmlLabel} blob link line range #${hashPart} out of bounds (1..${maxLine}) for ${repoPath}: ${href}`
          );
        }
      }
    }

    totalSourceLinks += 1;
  }
}

// 5d. Search index purity & total source-link coverage guard
const FORBIDDEN_SEARCH_RE =
  /<a(?=[\s>/])|href=|noopener|github\.com\/langchain-ai\/langgraph/i;
for (const entry of searchEntries) {
  const fieldsToCheck = [
    entry?.title || '',
    entry?.snippet || '',
    ...(Array.isArray(entry?.symbols) ? entry.symbols : []),
  ];
  for (const val of fieldsToCheck) {
    if (typeof val === 'string' && FORBIDDEN_SEARCH_RE.test(val)) {
      fail(`dist/search-index.json leaked link HTML/URL in entry "${entry?.url}": ${val}`);
    }
  }
}

if (totalSourceLinks < 1050) {
  fail(
    `Expected >= 1050 verified LangGraph 1.3.6 source links across compiled HTML, found ${totalSourceLinks}`
  );
}

const frozenNote = FROZEN_DOCS ? ', 0 docs/ diff (--frozen-docs)' : '';
console.log(
  `✓ Build verified: ${EXPECTED_ROUTES.length} routes${frozenNote}, ${totalAnnotations} annotations, ${totalDrawers} drawers, ${totalMermaids} diagrams, ${totalPortals} portal cards, ${totalSourceLinks} source links, 100% internal link & anchor integrity.`
);
