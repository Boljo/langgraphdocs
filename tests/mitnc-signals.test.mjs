import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_ROBOTS = path.join(ROOT, 'public', 'robots.txt');
const DIST = path.join(ROOT, 'dist');

const REQUIRED_AI_AGENTS = [
  'GPTBot',
  'ChatGPT-User',
  'ClaudeBot',
  'anthropic-ai',
  'Claude-Web',
  'Google-Extended',
  'CCBot',
  'PerplexityBot',
  'Bytespider',
  'Amazonbot',
  'Meta-ExternalAgent',
];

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

function parseRobotsStanzas(raw) {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean);

  const rulesByAgent = new Map();
  let currentAgents = [];
  let sawRuleInGroup = false;

  for (const line of lines) {
    const idx = line.indexOf(':');
    assert.ok(idx > 0, `Malformed robots.txt line: "${line}"`);
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      currentAgents.push(value);
      if (!rulesByAgent.has(value)) {
        rulesByAgent.set(value, []);
      }
    } else if (field === 'disallow' || field === 'allow') {
      assert.ok(currentAgents.length > 0, `Rule "${line}" precedes any User-agent`);
      sawRuleInGroup = true;
      for (const agent of currentAgents) {
        rulesByAgent.get(agent).push({ field, value });
      }
    }
  }
  return rulesByAgent;
}

test('1. public/robots.txt disallows known AI training crawlers and allows general search indexing', () => {
  assert.ok(fs.existsSync(PUBLIC_ROBOTS), 'public/robots.txt must exist');
  const raw = fs.readFileSync(PUBLIC_ROBOTS, 'utf8');
  assert.ok(!raw.includes('\r\n'), 'public/robots.txt must use LF line endings');

  const rulesByAgent = parseRobotsStanzas(raw);

  for (const agent of REQUIRED_AI_AGENTS) {
    const rules = rulesByAgent.get(agent);
    assert.ok(rules && rules.length > 0, `Missing robots.txt stanza for ${agent}`);
    assert.ok(
      rules.some((r) => r.field === 'disallow' && r.value === '/'),
      `${agent} must have "Disallow: /"`
    );
  }

  const wildcardRules = rulesByAgent.get('*');
  assert.ok(wildcardRules && wildcardRules.length > 0, 'Missing wildcard User-agent: * stanza');
  assert.ok(
    wildcardRules.some((r) => r.field === 'allow' && r.value === '/'),
    'Wildcard User-agent: * must permit general search crawlers via "Allow: /"'
  );
  assert.ok(
    !wildcardRules.some((r) => r.field === 'disallow' && r.value === '/'),
    'Wildcard User-agent: * must not block general search crawlers'
  );
});

test('2. Compiled dist/ emits robots.txt, noai/noimageai meta tags, and MITNC-1.1 footer notice across all 26 routes', (t) => {
  if (!fs.existsSync(DIST)) {
    t.skip('dist/ not built yet');
    return;
  }

  const distRobots = path.join(DIST, 'robots.txt');
  assert.ok(fs.existsSync(distRobots), 'dist/robots.txt must be emitted at build root');
  assert.equal(
    fs.readFileSync(distRobots, 'utf8'),
    fs.readFileSync(PUBLIC_ROBOTS, 'utf8'),
    'dist/robots.txt must match public/robots.txt byte-for-byte'
  );

  const htmlFiles = listHtmlFiles(DIST);
  assert.equal(htmlFiles.length, 26, `Expected 26 compiled HTML routes, got ${htmlFiles.length}`);

  for (const relHtml of htmlFiles) {
    const html = fs.readFileSync(path.join(DIST, relHtml), 'utf8');

    assert.match(
      html,
      /<meta\s+name="robots"\s+content="[^"]*\bnoai\b[^"]*\bnoimageai\b[^"]*"/i,
      `dist/${relHtml} missing <meta name="robots"> with noai and noimageai`
    );
    assert.match(
      html,
      /<link\s+rel="license"\s+href="https:\/\/github\.com\/Boljo\/langgraphdocs\/blob\/master\/LICENSE"/i,
      `dist/${relHtml} missing <link rel="license">`
    );
    assert.match(
      html,
      /<footer\s+class="site-footer"[\s\S]*?href="https:\/\/github\.com\/Boljo\/langgraphdocs\/blob\/master\/LICENSE"[\s\S]*?MITNC-1\.1\s*\(MIT \+ No Capture\)[\s\S]*?source-available,\s*not OSI open source/i,
      `dist/${relHtml} missing visible MITNC-1.1 footer license notice`
    );
  }
});
