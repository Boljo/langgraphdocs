#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const BASE_PREFIX = '/langgraphdocs';

const EXPECTED_ROUTES = [
  '',
  'overview/internals/',
  'channels/',
  'channels/internals/',
  'super-step-loop/',
  'super-step-loop/internals/',
  'state-schema/',
  'state-schema/internals/',
  'compilation/',
  'compilation/internals/',
  'send-and-command/',
  'send-and-command/internals/',
  'checkpointing/',
  'checkpointing/internals/',
  'interrupts/',
  'interrupts/internals/',
  'streaming/',
  'streaming/internals/',
  'retries-caching-timeouts/',
  'retries-caching-timeouts/internals/',
  'subgraphs/',
  'subgraphs/internals/',
  'functional-api/',
  'functional-api/internals/',
  'capstone-react-trace/',
  'capstone-react-trace/internals/',
];

function fail(message) {
  console.error(`✖ verify-build failed: ${message}`);
  process.exit(1);
}

// 1. Zero docs/ diff invariant
try {
  const diffHead = execFileSync('git', ['-C', ROOT, 'diff', 'HEAD', '--', 'docs/'], {
    encoding: 'utf8',
  }).trim();
  if (diffHead) {
    fail(`./docs/ has uncommitted modifications:\n${diffHead.slice(0, 500)}`);
  }
  try {
    execFileSync('git', ['-C', ROOT, 'rev-parse', '--verify', 'origin/master'], {
      stdio: 'ignore',
    });
    const diffOrigin = execFileSync('git', ['-C', ROOT, 'diff', 'origin/master', '--', 'docs/'], {
      encoding: 'utf8',
    }).trim();
    if (diffOrigin) {
      fail(`./docs/ differs from origin/master:\n${diffOrigin.slice(0, 500)}`);
    }
  } catch {
    // origin/master ref not fetched in shallow clones
  }
} catch (err) {
  fail(`Git verification failed: ${err.message}`);
}

// 2. All 26 canonical routes + search-index.json present
if (!fs.existsSync(DIST)) {
  fail(`dist/ directory missing at ${DIST}. Run npm run build first.`);
}

const searchIndexPath = path.join(DIST, 'search-index.json');
if (!fs.existsSync(searchIndexPath)) {
  fail('Missing dist/search-index.json');
}
const searchEntries = JSON.parse(fs.readFileSync(searchIndexPath, 'utf8'));
if (!Array.isArray(searchEntries) || searchEntries.length < 26) {
  fail(`dist/search-index.json expected >= 26 entries, got ${searchEntries?.length}`);
}

const htmlByRoute = new Map();
const idsByRoute = new Map();

for (const slug of EXPECTED_ROUTES) {
  const filePath = path.join(DIST, slug, 'index.html');
  if (!fs.existsSync(filePath)) {
    fail(`Missing compiled HTML route: ${filePath}`);
  }
  const html = fs.readFileSync(filePath, 'utf8');
  const canonicalUrl = `${BASE_PREFIX}/${slug}`;
  htmlByRoute.set(canonicalUrl, html);

  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }
  idsByRoute.set(canonicalUrl, ids);
}

// 3. Zero unparsed PyMdown leaks + Light-first polarity + corpus counts
let totalAnnotations = 0;
let totalDrawers = 0;
let totalMermaids = 0;

for (const [routeUrl, html] of htmlByRoute.entries()) {
  if (!html.includes('<html lang="en" data-theme="light"')) {
    fail(`${routeUrl} does not declare <html lang="en" data-theme="light">`);
  }
  if (/prefers-color-scheme/.test(html)) {
    fail(`${routeUrl} contains prefers-color-scheme inside HTML/inline scripts`);
  }
  if (/#\s*\(\d+\)!/.test(html)) {
    fail(`${routeUrl} leaked raw PyMdown code annotation marker # (n)!`);
  }
  if (/\?\?\?\s+info\b/.test(html) || /!!!\s+abstract\b/.test(html)) {
    fail(`${routeUrl} leaked raw PyMdown ??? info or !!! abstract directive`);
  }
  if (/data-lg-(code|mermaid)-placeholder/.test(html)) {
    fail(`${routeUrl} leaked unreplaced placeholder element`);
  }

  totalAnnotations += (html.match(/\bdata-annotation-item\b/g) || []).length;
  totalDrawers += (html.match(/<details\b/g) || []).length;
  totalMermaids += (html.match(/\bdata-mermaid-stage\b/g) || []).length;
}

if (totalAnnotations !== 240) {
  fail(`Expected 240 annotation items across 26 pages, found ${totalAnnotations}`);
}
if (totalDrawers !== 78) {
  fail(`Expected 78 <details> drawers across 26 pages, found ${totalDrawers}`);
}
if (totalMermaids !== 26) {
  fail(`Expected 26 Mermaid diagram stages across 26 pages, found ${totalMermaids}`);
}

// 4. 100% internal link and anchor integrity
for (const [routeUrl, html] of htmlByRoute.entries()) {
  for (const m of html.matchAll(/\bhref="([^"]+)"/g)) {
    const href = m[1];
    if (/^(https?:|mailto:|tel:)/i.test(href)) continue;

    if (!href.startsWith('#') && !href.startsWith(`${BASE_PREFIX}/`)) {
      fail(`${routeUrl} contains unprefixed or invalid internal href="${href}"`);
    }
    if (/\.md(#|$)/i.test(href)) {
      fail(`${routeUrl} contains unrewritten Markdown href="${href}"`);
    }

    if (href.startsWith('#')) {
      const hash = href.slice(1);
      if (hash && !idsByRoute.get(routeUrl)?.has(hash)) {
        fail(`${routeUrl} links to missing local anchor #${hash}`);
      }
      continue;
    }

    const [pathPart, hashPart] = href.split('#');
    // Static assets (_astro/*, favicon.svg, search-index.json)
    if (/\.[a-z0-9]+$/i.test(pathPart)) {
      const relAsset = pathPart.slice(BASE_PREFIX.length);
      const assetPath = path.join(DIST, relAsset);
      if (!fs.existsSync(assetPath)) {
        fail(`${routeUrl} references missing static asset ${href} (${assetPath})`);
      }
      continue;
    }

    const normalizedRoute = pathPart.endsWith('/') ? pathPart : `${pathPart}/`;
    if (!htmlByRoute.has(normalizedRoute)) {
      fail(`${routeUrl} links to unknown route ${href}`);
    }
    if (hashPart && !idsByRoute.get(normalizedRoute)?.has(hashPart)) {
      fail(`${routeUrl} links to missing target anchor ${href}`);
    }
  }
}

console.log(
  `✓ Build verified: 26 routes, 0 docs/ diff, ${totalAnnotations} annotations, ${totalDrawers} drawers, ${totalMermaids} diagrams, 100% internal link & anchor integrity.`
);
