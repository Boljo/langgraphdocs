#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = path.join(ROOT, 'docs');
const DIST = path.join(ROOT, 'dist');
const CURRICULUM_PATH = path.join(ROOT, 'src', 'data', 'curriculum.ts');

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

const frozenNote = FROZEN_DOCS ? ', 0 docs/ diff (--frozen-docs)' : '';
console.log(
  `✓ Build verified: ${EXPECTED_ROUTES.length} routes${frozenNote}, ${totalAnnotations} annotations, ${totalDrawers} drawers, ${totalMermaids} diagrams, ${totalPortals} portal cards, 100% internal link & anchor integrity.`
);
