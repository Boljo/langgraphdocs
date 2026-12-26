import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEPRECATED_SHIM_FILES,
  PACKAGE_SCOPE_ROOTS,
  createSourceLinkResolver,
  getDefaultSourceLinkResolver,
  loadCommittedSourceIndex,
} from '../src/lib/markdown/source-links.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DOCS_ROOT = path.join(PROJECT_ROOT, 'docs');
const DIST_ROOT = path.join(PROJECT_ROOT, 'dist');

const BLOB_PREFIX = 'https://github.com/langchain-ai/langgraph/blob/1.3.6/';
const TREE_PREFIX = 'https://github.com/langchain-ai/langgraph/tree/1.3.6/';

const PAIRED_SYMBOL_COL_RE =
  /^(Symbol|Primary Symbols|Backing Symbols?|Channel Class|Lowering Method|Lowering Helper)$/i;
const PATH_COL_RE = /^(Location|Package\s*&\s*Module Path|Owning Module)$/i;

function listFilesRecursive(dir, ext) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, ext));
    } else if (entry.isFile() && full.endsWith(ext)) {
      results.push(full);
    }
  }
  results.sort();
  return results;
}

function assertValidResolvedUrl(resolved, manifest) {
  assert.ok(resolved, 'Expected non-null ResolvedSourceLink');
  assert.ok(
    !resolved.url.includes('/v1.3.6/'),
    `URL must never use v1.3.6: ${resolved.url}`
  );
  assert.ok(!resolved.url.includes('/main/'), `URL must never use main: ${resolved.url}`);
  assert.ok(
    !resolved.url.includes('/master/'),
    `URL must never use master: ${resolved.url}`
  );
  assert.ok(
    !resolved.repoPath.startsWith('/') &&
      !resolved.repoPath.endsWith('/') &&
      !resolved.repoPath.includes('//'),
    `Invalid repoPath hygiene: ${resolved.repoPath}`
  );

  if (resolved.kind === 'directory') {
    assert.ok(
      resolved.url.startsWith(TREE_PREFIX),
      `Directory URL must start with ${TREE_PREFIX}: ${resolved.url}`
    );
    const rest = resolved.url.slice(TREE_PREFIX.length);
    assert.equal(rest, resolved.repoPath);
    assert.ok(!rest.includes('#'), `Directory URL must not contain # fragment: ${resolved.url}`);
    assert.ok(
      manifest.directories.includes(rest),
      `Directory must exist in manifest.directories: ${rest}`
    );
  } else {
    assert.ok(
      resolved.url.startsWith(BLOB_PREFIX),
      `File URL must start with ${BLOB_PREFIX}: ${resolved.url}`
    );
    const rest = resolved.url.slice(BLOB_PREFIX.length);
    const parts = rest.split('#');
    assert.ok(parts.length <= 2, `URL must have at most one # fragment: ${resolved.url}`);
    const [repoPath, hashPart] = parts;
    assert.equal(repoPath, resolved.repoPath);
    assert.ok(
      Object.hasOwn(manifest.files, repoPath),
      `File must exist in manifest.files: ${repoPath}`
    );
    const maxLine = manifest.files[repoPath];
    if (hashPart !== undefined) {
      const m = hashPart.match(/^L([1-9]\d*)(?:-L([1-9]\d*))?$/);
      assert.ok(m, `Invalid #L anchor format "${hashPart}" in ${resolved.url}`);
      const start = Number(m[1]);
      const end = m[2] !== undefined ? Number(m[2]) : undefined;
      assert.ok(
        maxLine >= 1 && start >= 1 && start <= maxLine,
        `Start line ${start} out of bounds (1..${maxLine}) for ${repoPath}`
      );
      if (end !== undefined) {
        assert.ok(
          end > start && end <= maxLine,
          `End line ${end} out of bounds (${start + 1}..${maxLine}) for ${repoPath}`
        );
      }
    }
  }
}

test('1. Manifest invariants (1.3.6 tag, commit SHA, package versions, counts, zero __pycache__, valid line bounds)', () => {
  const manifest = loadCommittedSourceIndex();

  assert.equal(manifest.repo, 'https://github.com/langchain-ai/langgraph');
  assert.equal(manifest.tag, '1.3.6');
  assert.notEqual(manifest.tag, 'v1.3.6');
  assert.equal(manifest.commit, '2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26');

  assert.deepEqual(manifest.packages, {
    'libs/checkpoint': '4.4.2',
    'libs/langgraph': '1.3.6',
    'libs/prebuilt': '1.2.0',
  });

  const filePaths = Object.keys(manifest.files);
  assert.equal(filePaths.length, 714);
  assert.equal(manifest.directories.length, 161);

  const nonTestLibPy = filePaths.filter(
    (fp) => fp.startsWith('libs/') && fp.endsWith('.py') && !`/${fp}`.includes('/tests/')
  );
  assert.equal(nonTestLibPy.length, 262);
  assert.equal(Object.keys(manifest.symbols).length, 245);
  assert.equal(Object.keys(manifest.reexports ?? {}).length, 243);

  for (const fp of filePaths) {
    assert.ok(!fp.includes('__pycache__'), `Unexpected __pycache__ file: ${fp}`);
    assert.ok(!fp.endsWith('.pyc'), `Unexpected .pyc file: ${fp}`);
    assert.ok(
      Number.isInteger(manifest.files[fp]) && manifest.files[fp] >= 0,
      `Invalid line count for ${fp}: ${manifest.files[fp]}`
    );
  }
  for (const dp of manifest.directories) {
    assert.ok(!dp.includes('__pycache__'), `Unexpected __pycache__ dir: ${dp}`);
  }

  assert.equal(manifest.files['libs/langgraph/langgraph/pregel/_config.py'], 0);
  assert.equal(manifest.files['libs/langgraph/langgraph/pregel/_loop.py'], 2272);
  assert.ok(manifest.files['libs/langgraph/langgraph/pregel/_loop.py'] > 2000);

  // Verify disjointness & line bounds on symbols and reexports
  for (const [fp, smap] of Object.entries(manifest.symbols)) {
    assert.ok(Object.hasOwn(manifest.files, fp), `Symbol file missing from files: ${fp}`);
    const maxLine = manifest.files[fp];
    for (const [sym, line] of Object.entries(smap)) {
      assert.ok(
        Number.isInteger(line) && line >= 1 && line <= maxLine,
        `Symbol ${fp}::${sym} line ${line} out of bounds 1..${maxLine}`
      );
    }
  }

  for (const [fp, rmap] of Object.entries(manifest.reexports ?? {})) {
    assert.ok(Object.hasOwn(manifest.files, fp), `Reexport file missing from files: ${fp}`);
    const maxLine = manifest.files[fp];
    const smap = manifest.symbols[fp] ?? {};
    for (const [sym, line] of Object.entries(rmap)) {
      assert.ok(
        !Object.hasOwn(smap, sym),
        `Symbol ${sym} in ${fp} must not appear in both symbols and reexports`
      );
      assert.ok(
        Number.isInteger(line) && line >= 1 && line <= maxLine,
        `Reexport ${fp}::${sym} line ${line} out of bounds 1..${maxLine}`
      );
    }
  }
});

test('1b. Constructor & URL formatter defensive guards (rejects v1.3.6/main/master, malformed paths, out-of-range lines)', () => {
  const manifest = loadCommittedSourceIndex();
  for (const badTag of ['v1.3.6', 'main', 'master', '', '1.3.5']) {
    assert.throws(
      () => createSourceLinkResolver({ ...manifest, tag: badTag }),
      /expected exact release tag "1\.3\.6"/
    );
  }

  const resolver = getDefaultSourceLinkResolver();
  assert.throws(() => resolver.formatFileUrl('/libs/langgraph/langgraph/types.py'));
  assert.throws(() => resolver.formatFileUrl('libs/langgraph/langgraph/types.py/'));
  assert.throws(() => resolver.formatFileUrl('libs/langgraph//langgraph/types.py'));
  assert.throws(() => resolver.formatFileUrl('libs/langgraph/langgraph/does_not_exist.py'));

  assert.throws(() => resolver.formatDirectoryUrl('/libs/prebuilt'));
  assert.throws(() => resolver.formatDirectoryUrl('libs/prebuilt/'));
  assert.throws(() => resolver.formatDirectoryUrl('libs//prebuilt'));
  assert.throws(() => resolver.formatDirectoryUrl('libs/does_not_exist'));

  // Out-of-bounds, inverted, single-line collapse, and 0-byte line bounds in formatFileUrl
  const typesPath = 'libs/langgraph/langgraph/types.py';
  assert.equal(resolver.formatFileUrl(typesPath, 50, 50), `${BLOB_PREFIX}${typesPath}#L50`);
  assert.equal(resolver.formatFileUrl(typesPath, 50, 40), `${BLOB_PREFIX}${typesPath}`);
  assert.equal(resolver.formatFileUrl(typesPath, 0), `${BLOB_PREFIX}${typesPath}`);
  assert.equal(resolver.formatFileUrl(typesPath, 999999), `${BLOB_PREFIX}${typesPath}`);
  assert.equal(resolver.formatFileUrl(typesPath, 10, 999999), `${BLOB_PREFIX}${typesPath}`);

  const emptyConfigPath = 'libs/langgraph/langgraph/pregel/_config.py';
  assert.equal(resolver.formatFileUrl(emptyConfigPath, 1), `${BLOB_PREFIX}${emptyConfigPath}`);
});

test('2. Form A — Full monorepo file & directory paths', () => {
  const resolver = getDefaultSourceLinkResolver();

  const loop = resolver.resolveInlineCode('libs/langgraph/langgraph/pregel/_loop.py');
  assert.deepEqual(loop, {
    url: `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_loop.py`,
    kind: 'file',
    repoPath: 'libs/langgraph/langgraph/pregel/_loop.py',
  });

  const ckptDir = resolver.resolveInlineCode('libs/checkpoint/langgraph/checkpoint/');
  assert.deepEqual(ckptDir, {
    url: `${TREE_PREFIX}libs/checkpoint/langgraph/checkpoint`,
    kind: 'directory',
    repoPath: 'libs/checkpoint/langgraph/checkpoint',
  });

  for (const [input, expectedDir] of [
    ['libs/prebuilt', 'libs/prebuilt'],
    ['libs/sdk-py/', 'libs/sdk-py'],
    ['libs/sdk-js/', 'libs/sdk-js'],
    ['libs/cli/', 'libs/cli'],
  ]) {
    const res = resolver.resolveInlineCode(input);
    assert.ok(res, `Expected ${input} to resolve`);
    assert.equal(res.kind, 'directory');
    assert.equal(res.repoPath, expectedDir);
    assert.equal(res.url, `${TREE_PREFIX}${expectedDir}`);
  }
});

test('3. Form B — Full & abbreviated path::Symbol citations, @overload skipping, nested closures, and fallback', () => {
  const resolver = getDefaultSourceLinkResolver();
  const manifest = resolver.manifest;

  const afterTick = resolver.resolveInlineCode(
    'libs/langgraph/langgraph/pregel/_loop.py::PregelLoop.after_tick'
  );
  assertValidResolvedUrl(afterTick, manifest);
  assert.equal(afterTick.kind, 'symbol');
  assert.equal(afterTick.repoPath, 'libs/langgraph/langgraph/pregel/_loop.py');

  const tick = resolver.resolveInlineCode('pregel/_loop.py::PregelLoop.tick');
  assertValidResolvedUrl(tick, manifest);
  assert.equal(tick.kind, 'symbol');
  assert.equal(tick.repoPath, 'libs/langgraph/langgraph/pregel/_loop.py');

  const prepTask = resolver.resolveInlineCode('_algo.py::prepare_single_task');
  assertValidResolvedUrl(prepTask, manifest);
  assert.equal(prepTask.kind, 'symbol');
  assert.equal(prepTask.repoPath, 'libs/langgraph/langgraph/pregel/_algo.py');

  // Attribute assignment on function: entrypoint.final -> #L476
  const epFinal = resolver.resolveInlineCode('func/__init__.py::entrypoint.final');
  assert.equal(epFinal?.url, `${BLOB_PREFIX}libs/langgraph/langgraph/func/__init__.py#L476`);

  // @overload skipping: task -> #L132 (not @overload stub L110), StateGraph.add_node -> #L671
  const taskFn = resolver.resolveInlineCode('func/__init__.py::task');
  assert.equal(taskFn?.url, `${BLOB_PREFIX}libs/langgraph/langgraph/func/__init__.py#L132`);

  const addNode = resolver.resolveInlineCode('graph/state.py::StateGraph.add_node');
  assert.equal(addNode?.url, `${BLOB_PREFIX}libs/langgraph/langgraph/graph/state.py#L671`);

  // Nested closures inside functions/methods
  const callModel = resolver.resolveInlineCode('chat_agent_executor.py::call_model');
  assert.equal(
    callModel?.url,
    `${BLOB_PREFIX}libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py#L662`
  );

  const moreSteps = resolver.resolveInlineCode(
    'chat_agent_executor.py::_are_more_steps_needed'
  );
  assert.equal(
    moreSteps?.url,
    `${BLOB_PREFIX}libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py#L621`
  );

  const getUpdates = resolver.resolveInlineCode('graph/state.py::_get_updates');
  assert.equal(
    getUpdates?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/graph/state.py#L1471`
  );

  // Twin SyncPregelLoop / AsyncPregelLoop deterministic first-definition order -> #L1801
  const putCkpt = resolver.resolveInlineCode(
    'pregel/_loop.py::_put_checkpoint_after_previous'
  );
  assert.equal(
    putCkpt?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_loop.py#L1801`
  );

  // Graceful file-level fallback when symbol does not exist
  const missingSym = resolver.resolveInlineCode('pregel/_loop.py::NonExistentSymbolXYZ');
  assert.deepEqual(missingSym, {
    url: `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_loop.py`,
    kind: 'file',
    repoPath: 'libs/langgraph/langgraph/pregel/_loop.py',
    symbol: 'NonExistentSymbolXYZ',
  });
});

test('4. Form C — Explicit line & range citations (inline code, edge bounds, and plain-text punctuation segmentation)', () => {
  const resolver = getDefaultSourceLinkResolver();
  const loopPath = 'libs/langgraph/langgraph/pregel/_loop.py';
  const typesPath = 'libs/langgraph/langgraph/types.py';

  assert.deepEqual(resolver.resolveInlineCode(`${loopPath}:123`), {
    url: `${BLOB_PREFIX}${loopPath}#L123`,
    kind: 'line',
    repoPath: loopPath,
    lineStart: 123,
  });

  assert.deepEqual(resolver.resolveInlineCode(`${loopPath}:123-145`), {
    url: `${BLOB_PREFIX}${loopPath}#L123-L145`,
    kind: 'line',
    repoPath: loopPath,
    lineStart: 123,
    lineEnd: 145,
  });

  assert.deepEqual(resolver.resolveInlineCode('pregel/_loop.py#L123'), {
    url: `${BLOB_PREFIX}${loopPath}#L123`,
    kind: 'line',
    repoPath: loopPath,
    lineStart: 123,
  });

  assert.deepEqual(resolver.resolveInlineCode('pregel/_loop.py#L123-L145'), {
    url: `${BLOB_PREFIX}${loopPath}#L123-L145`,
    kind: 'line',
    repoPath: loopPath,
    lineStart: 123,
    lineEnd: 145,
  });

  // Single-line collapse (:50-50 -> #L50)
  const collapsed = resolver.resolveInlineCode(`${typesPath}:50-50`);
  assert.equal(collapsed?.url, `${BLOB_PREFIX}${typesPath}#L50`);
  assert.equal(collapsed?.lineEnd, undefined);

  // Inverted range (:50-40), zero line (:0), out-of-bounds (:999999), and 0-byte file (:1) omit #L
  for (const edgeInput of [
    `${typesPath}:50-40`,
    `${typesPath}:0`,
    `${typesPath}:999999`,
    `${typesPath}#L999999`,
  ]) {
    const res = resolver.resolveInlineCode(edgeInput);
    assert.equal(res?.kind, 'file', `Expected file fallback for ${edgeInput}`);
    assert.equal(res?.url, `${BLOB_PREFIX}${typesPath}`);
  }

  const zeroByteLine = resolver.resolveInlineCode(
    'libs/langgraph/langgraph/pregel/_config.py:1'
  );
  assert.equal(zeroByteLine?.kind, 'file');
  assert.equal(zeroByteLine?.url, `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_config.py`);

  // Plain-text prose segmentation preserving punctuation and ignoring full URLs
  const prose =
    'Inspect (libs/langgraph/langgraph/pregel/_loop.py:120-135), libs/langgraph/langgraph/func/__init__.py::entrypoint.final(), and https://github.com/langchain-ai/langgraph/blob/1.3.6/libs/langgraph/langgraph/types.py.';
  const segments = resolver.segmentPlainTextCitations(prose);
  assert.equal(segments.length, 5);
  assert.deepEqual(segments[0], { type: 'text', value: 'Inspect (' });
  assert.equal(segments[1].type, 'link');
  if (segments[1].type === 'link') {
    assert.equal(segments[1].text, 'libs/langgraph/langgraph/pregel/_loop.py:120-135');
    assert.equal(segments[1].resolved.url, `${BLOB_PREFIX}${loopPath}#L120-L135`);
  }
  assert.deepEqual(segments[2], { type: 'text', value: '), ' });
  assert.equal(segments[3].type, 'link');
  if (segments[3].type === 'link') {
    assert.equal(
      segments[3].text,
      'libs/langgraph/langgraph/func/__init__.py::entrypoint.final()'
    );
    assert.equal(
      segments[3].resolved.url,
      `${BLOB_PREFIX}libs/langgraph/langgraph/func/__init__.py#L476`
    );
  }
  assert.deepEqual(segments[4], {
    type: 'text',
    value:
      ', and https://github.com/langchain-ai/langgraph/blob/1.3.6/libs/langgraph/langgraph/types.py.',
  });
});

test('5. Form D — Contextual scope tracking, dual _retry.py, _config.py, shim skipping & package globs', () => {
  const resolver = getDefaultSourceLinkResolver();

  // Dual _retry.py paragraph (docs/retries-caching-timeouts/internals.md:5)
  const retryScope = resolver.createScope();
  assert.equal(
    resolver.resolveInlineCode('libs/langgraph/langgraph/', retryScope)?.url,
    `${TREE_PREFIX}libs/langgraph/langgraph`
  );
  assert.equal(
    resolver.resolveInlineCode('pregel/', retryScope)?.url,
    `${TREE_PREFIX}libs/langgraph/langgraph/pregel`
  );
  assert.equal(
    resolver.resolveInlineCode('_retry.py', retryScope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_retry.py`
  );
  assert.equal(
    resolver.resolveInlineCode('_internal/', retryScope)?.url,
    `${TREE_PREFIX}libs/langgraph/langgraph/_internal`
  );
  assert.equal(
    resolver.resolveInlineCode('_retry.py', retryScope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/_internal/_retry.py`
  );

  // Uniquely named _algo.py sets scope to pregel so bare _retry.py resolves to pregel/_retry.py (docs/index.md:109)
  const annScope = resolver.createScope();
  assert.equal(
    resolver.resolveInlineCode('_algo.py::prepare_single_task', annScope)?.repoPath,
    'libs/langgraph/langgraph/pregel/_algo.py'
  );
  assert.equal(annScope.activeDir, 'libs/langgraph/langgraph/pregel');
  assert.equal(
    resolver.resolveInlineCode('_retry.py', annScope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_retry.py`
  );

  // Package scope tokens + globs + deprecated pregel/types.py shim skipping (docs/index.md:60-67)
  const row63Scope = resolver.createScope();
  assert.equal(resolver.resolveInlineCode('langgraph', row63Scope), null);
  assert.equal(row63Scope.activeDir, PACKAGE_SCOPE_ROOTS.langgraph);
  assert.equal(
    resolver.resolveInlineCode('channels/*', row63Scope)?.url,
    `${TREE_PREFIX}libs/langgraph/langgraph/channels`
  );
  // Glob must NOT clobber activeDir
  assert.equal(row63Scope.activeDir, PACKAGE_SCOPE_ROOTS.langgraph);
  assert.equal(
    resolver.resolveInlineCode('pregel/_checkpoint.py', row63Scope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/_checkpoint.py`
  );
  // Bare types.py after pregel/_checkpoint.py skips deprecated pregel/types.py shim -> canonical types.py!
  assert.ok(DEPRECATED_SHIM_FILES.has('libs/langgraph/langgraph/pregel/types.py'));
  assert.equal(
    resolver.resolveInlineCode('types.py', row63Scope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/types.py`
  );
  // Explicit pregel/types.py still resolves to pregel/types.py when explicitly requested
  assert.equal(
    resolver.resolveInlineCode('pregel/types.py')?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/pregel/types.py`
  );

  const ckptPkgScope = resolver.createScope();
  assert.equal(resolver.resolveInlineCode('langgraph-checkpoint', ckptPkgScope), null);
  assert.equal(ckptPkgScope.activeDir, PACKAGE_SCOPE_ROOTS['langgraph-checkpoint']);
  for (const [globTok, expectedPath] of [
    ['checkpoint/*', 'libs/checkpoint/langgraph/checkpoint'],
    ['checkpoint/serde/*', 'libs/checkpoint/langgraph/checkpoint/serde'],
    ['cache/*', 'libs/checkpoint/langgraph/cache'],
    ['store/*', 'libs/checkpoint/langgraph/store'],
  ]) {
    assert.equal(
      resolver.resolveInlineCode(globTok, ckptPkgScope)?.url,
      `${TREE_PREFIX}${expectedPath}`
    );
  }

  // _config.py prefers non-empty _internal/_config.py over 0-byte pregel/_config.py even when scoped to pregel!
  const pregelScope = resolver.createScope('libs/langgraph/langgraph/pregel');
  assert.equal(
    resolver.resolveInlineCode('_config.py', pregelScope)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/_internal/_config.py`
  );
  assert.equal(
    resolver.resolveInlineCode('_config.py')?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/_internal/_config.py`
  );

  // Core package rank beats sdk-py / cli when unscoped
  assert.equal(
    resolver.resolveInlineCode('runtime.py')?.repoPath,
    'libs/langgraph/langgraph/runtime.py'
  );
  assert.equal(
    resolver.resolveInlineCode('errors.py')?.repoPath,
    'libs/langgraph/langgraph/errors.py'
  );
  assert.equal(
    resolver.resolveInlineCode('types.py')?.repoPath,
    'libs/langgraph/langgraph/types.py'
  );
  assert.equal(
    resolver.resolveInlineCode('state.py')?.repoPath,
    'libs/langgraph/langgraph/graph/state.py'
  );
});

test('5b. Expanded negative false-positive matrix (must all return null)', () => {
  const resolver = getDefaultSourceLinkResolver();

  const negativeTokens = [
    // Channel names & wildcards
    'branch:to:node',
    'branch:to:*',
    'join:a+b',
    'join:*',
    '__pregel_tasks',
    '__pregel_*',
    // Config keys, dicts & type annotations
    'RunnableConfig["configurable"]',
    '{"configurable": {"thread_id": "1"}}',
    'dict[str, Any]',
    'Runtime[ContextT]',
    'Annotated[list[AnyMessage], add_messages]',
    // Versions & package pins
    'v1.3.6',
    '1.3.6',
    'langgraph==1.3.6',
    'v4.4.2',
    'v1.2.0',
    // Package scope setters (return null)
    'langgraph',
    'langgraph-checkpoint',
    'langgraph-prebuilt',
    'langgraph-sdk',
    'langgraph-cli',
    // URLs, anchors & CLI commands
    'https://github.com/langchain-ai/langgraph/blob/1.3.6/libs/langgraph/langgraph/types.py',
    '#source-map',
    'mailto:x@y.com',
    'langgraph dev',
    // Method calls, slices, format strings & bare symbols
    'PregelLoop.tick()',
    'update(())',
    'consume()',
    'finish()',
    '(*task_path[:3], True)',
    '(*task_path[:3], False)',
    'f"{tup:010d}"',
    'len(values) > 1',
    'a / b',
    'Send',
    'Pregel',
    // Malformed paths & non-library / test / example repo tokens
    '/types.py',
    'pregel//_loop.py',
    '../types.py',
    './types.py',
    'pregel/../types.py',
    'docs/',
    '.github/',
    'scripts/',
    'workflows/',
    'examples/',
    'tests/',
    'conftest.py',
    'my_app.py',
    'agent.py',
    'graph.py',
    'hello.py',
    'nonexistent_xyz.py',
  ];

  for (const tok of negativeTokens) {
    const scope = resolver.createScope();
    assert.equal(
      resolver.resolveInlineCode(tok, scope),
      null,
      `Expected false-positive token "${tok}" to return null`
    );
  }
});

test('6. Form E — Paired table-row symbol deep-linking, definitions-before-imports, directory expansion & wildcards', () => {
  const resolver = getDefaultSourceLinkResolver();

  // Multi-file row: Send & Command defined in types.py (#L811, #L906) even though imported in graph/state.py (#L84)
  const stateRow = resolver.createTableRowScope([
    'langgraph',
    'graph/state.py',
    'graph/message.py',
    'managed/*',
    'types.py',
  ]);
  assert.equal(
    resolver.resolveTableSymbol('Send', stateRow)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/types.py#L811`
  );
  assert.equal(
    resolver.resolveTableSymbol('Command', stateRow)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/types.py#L906`
  );
  assert.equal(
    resolver.resolveTableSymbol('ManagedValue', stateRow)?.repoPath,
    'libs/langgraph/langgraph/managed/base.py'
  );

  // Multi-file row: NodeTimeoutError defined in errors.py (#L232) even though imported in pregel/_retry.py (#L41)
  const timeoutRow = resolver.createTableRowScope([
    'types.py',
    'pregel/_retry.py',
    'errors.py',
  ]);
  assert.equal(
    resolver.resolveTableSymbol('NodeTimeoutError', timeoutRow)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/errors.py#L232`
  );

  // Wildcard prefix matching: CONFIG_KEY_* -> _internal/_constants.py#L36
  const constRow = resolver.createTableRowScope([
    'libs/langgraph/langgraph/_internal/_constants.py',
  ]);
  assert.equal(
    resolver.resolveTableSymbol('CONFIG_KEY_*', constRow)?.url,
    `${BLOB_PREFIX}libs/langgraph/langgraph/_internal/_constants.py#L36`
  );

  // Directory expansion (overview/internals.md:18 — libs/checkpoint/langgraph/)
  const ckptDirRow = resolver.createTableRowScope(['libs/checkpoint/langgraph/']);
  assert.equal(
    resolver.resolveTableSymbol('BaseCheckpointSaver', ckptDirRow)?.url,
    `${BLOB_PREFIX}libs/checkpoint/langgraph/checkpoint/base/__init__.py#L207`
  );
  assert.equal(
    resolver.resolveTableSymbol('BaseStore', ckptDirRow)?.url,
    `${BLOB_PREFIX}libs/checkpoint/langgraph/store/base/__init__.py#L708`
  );
  assert.equal(
    resolver.resolveTableSymbol('BaseCache', ckptDirRow)?.url,
    `${BLOB_PREFIX}libs/checkpoint/langgraph/cache/base/__init__.py#L15`
  );

  // Directory expansion (overview/internals.md:19 — libs/prebuilt/langgraph/prebuilt/)
  const prebuiltDirRow = resolver.createTableRowScope(['libs/prebuilt/langgraph/prebuilt/']);
  assert.equal(
    resolver.resolveTableSymbol('ToolNode', prebuiltDirRow)?.url,
    `${BLOB_PREFIX}libs/prebuilt/langgraph/prebuilt/tool_node.py#L664`
  );
  assert.equal(
    resolver.resolveTableSymbol('ToolRuntime', prebuiltDirRow)?.url,
    `${BLOB_PREFIX}libs/prebuilt/langgraph/prebuilt/tool_node.py#L1735`
  );
  assert.equal(
    resolver.resolveTableSymbol('create_react_agent', prebuiltDirRow)?.url,
    `${BLOB_PREFIX}libs/prebuilt/langgraph/prebuilt/chat_agent_executor.py#L279`
  );
});

/**
 * Preprocess a raw doc Markdown file mirroring src/lib/markdown/preprocess.ts:
 * - Strips H1 title & top back-link
 * - Recursively strips `??? info "..."` and `!!! abstract "..."` headers (recording excluded
 *   `<summary>` drawer titles) and unindents their 4-space bodies
 * - Strips fenced code blocks while extracting all `# (n)!` numbered annotation dock items
 * - Normalizes unescaped `|` inside GFM table inline code spans
 */
function preprocessCorpusMarkdown(rawMarkdown) {
  const lines = rawMarkdown.replace(/\r\n/g, '\n').split('\n');
  let cursor = 0;
  while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1;
  if (cursor < lines.length && /^#\s+/.test(lines[cursor])) cursor += 1;
  while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1;
  if (cursor < lines.length && /^\[←\s*[^\]]+\]\([^)]+\)\s*$/.test(lines[cursor])) cursor += 1;
  while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1;

  const excludedSummaries = [];
  const annotationItems = [];

  function normalizeTableRowPipes(line) {
    if (!/^\s*\|.*\|\s*$/.test(line)) return line;
    return line.replace(/(`+)([^`]+)\1/g, (_full, ticks, inner) => {
      const fixedInner = inner.replace(/(?<!\\)\|/g, '\\|');
      return `${ticks}${fixedInner}${ticks}`;
    });
  }

  function expandBlocks(blockLines) {
    const out = [];
    let i = 0;
    while (i < blockLines.length) {
      const line = blockLines[i];
      const admMatch = line.match(/^(\?\?\?|!!!)\s+(info|abstract)\s+"([^"]+)"\s*$/);
      if (admMatch) {
        if (admMatch[1] === '???' && admMatch[2] === 'info') {
          excludedSummaries.push(admMatch[3]);
        }
        i += 1;
        const bodyLines = [];
        while (i < blockLines.length) {
          const nextLine = blockLines[i];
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
        while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') {
          bodyLines.pop();
        }
        out.push('');
        out.push(...expandBlocks(bodyLines));
        out.push('');
        continue;
      }

      if (/^```python\s*$/.test(line)) {
        i += 1;
        const rawCodeLines = [];
        while (i < blockLines.length && !/^```\s*$/.test(blockLines[i])) {
          rawCodeLines.push(blockLines[i]);
          i += 1;
        }
        if (i < blockLines.length && /^```\s*$/.test(blockLines[i])) {
          i += 1;
        }

        const expectedBadges = new Set();
        for (const rawLine of rawCodeLines) {
          const annMatch = rawLine.match(/^(.*?)\s*#\s*\((\d+)\)!\s*$/);
          if (annMatch) {
            expectedBadges.add(Number(annMatch[2]));
          }
        }

        if (expectedBadges.size > 0) {
          let annCursor = i;
          while (annCursor < blockLines.length && /^\s*$/.test(blockLines[annCursor])) {
            annCursor += 1;
          }
          const maxBadge = Math.max(...expectedBadges);
          let matchedForBlock = 0;
          const pendingItems = [];

          while (annCursor < blockLines.length) {
            const itemMatch = blockLines[annCursor].match(/^(\d+)\.\s+(.*)$/);
            if (!itemMatch) break;
            const itemNum = Number(itemMatch[1]);
            if (!expectedBadges.has(itemNum) && itemNum > maxBadge) break;

            const itemParts = [itemMatch[2]];
            annCursor += 1;
            while (
              annCursor < blockLines.length &&
              /^(?: {2,}|\t)+\S/.test(blockLines[annCursor])
            ) {
              itemParts.push(blockLines[annCursor].trim());
              annCursor += 1;
            }
            pendingItems.push(itemParts.join(' '));
            matchedForBlock += 1;

            let peek = annCursor;
            while (peek < blockLines.length && /^\s*$/.test(blockLines[peek])) {
              peek += 1;
            }
            if (peek > annCursor && peek < blockLines.length) {
              const nextMatch = blockLines[peek].match(/^(\d+)\.\s+/);
              if (
                nextMatch &&
                expectedBadges.has(Number(nextMatch[1])) &&
                matchedForBlock < expectedBadges.size
              ) {
                annCursor = peek;
                continue;
              }
            }
            if (peek > annCursor) break;
          }

          if (pendingItems.length > 0) {
            annotationItems.push(...pendingItems);
            i = annCursor;
          }
        }
        out.push('');
        continue;
      }

      if (/^```\S*/.test(line)) {
        i += 1;
        while (i < blockLines.length && !/^```\s*$/.test(blockLines[i])) {
          i += 1;
        }
        if (i < blockLines.length) i += 1;
        out.push('');
        continue;
      }

      out.push(normalizeTableRowPipes(line));
      i += 1;
    }
    return out;
  }

  return {
    lines: expandBlocks(lines.slice(cursor)),
    excludedSummaries,
    annotationItems,
  };
}

/**
 * Extract inline tokens (code spans outside Markdown `[...](...)` links, plus plain-text slices)
 * from a single block/cell Markdown string.
 */
function scanInlineTokens(markdownFragment, { unescapeTablePipes = false } = {}) {
  const tokens = [];
  // Match either a markdown link `[label](href)` (with optional code spans inside label) or a backtick code span
  const TOKEN_RE = /\[((?:`+[^`]*`+|[^\]\n])*)\]\([^)\n]+\)|(`+)([\s\S]*?)\2/g;
  let cursor = 0;
  let match;
  while ((match = TOKEN_RE.exec(markdownFragment)) !== null) {
    if (match.index > cursor) {
      tokens.push({ type: 'text', value: markdownFragment.slice(cursor, match.index) });
    }
    if (match[2] !== undefined) {
      let rawCode = match[3];
      if (
        rawCode.length >= 2 &&
        rawCode.startsWith(' ') &&
        rawCode.endsWith(' ') &&
        rawCode.trim().length > 0
      ) {
        rawCode = rawCode.slice(1, -1);
      }
      if (unescapeTablePipes) {
        rawCode = rawCode.replace(/\\\|/g, '|');
      }
      tokens.push({ type: 'code', value: rawCode });
    } else {
      // Excluded `<a>` zone: track skipped code spans inside markdown links for exclusion-zone verification
      tokens.push({ type: 'excluded_link', value: match[0] });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < markdownFragment.length) {
    tokens.push({ type: 'text', value: markdownFragment.slice(cursor) });
  }
  return tokens;
}

function splitGfmTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function stripHeaderFormatting(cell) {
  return cell.replace(/`+/g, '').replace(/\*\*/g, '').replace(/\*/g, '').trim();
}

test('7. Full 26-page ./docs/**/*.md corpus audit (772 Forms A-D + 319 Form E = 1,091 verified 1.3.6 links, exclusion zones enforced)', () => {
  const resolver = getDefaultSourceLinkResolver();
  const manifest = resolver.manifest;

  const docFiles = listFilesRecursive(DOCS_ROOT, '.md');
  assert.equal(docFiles.length, 26, 'Expected exactly 26 Markdown files under ./docs/');

  let totalCodeSpansScanned = 0;
  let totalFormsAD = 0;
  let totalFormE = 0;
  let totalPlainTextLinks = 0;
  let totalPairedTables = 0;
  let totalNonPairedTables = 0;
  let totalAnnotations = 0;
  let totalAnnotationSourceLinks = 0;
  let sawBinopSummaryExclusion = false;

  function processInlineBlock(fragment, scope, opts = {}) {
    let blockLinks = 0;
    const tokens = scanInlineTokens(fragment, opts);
    for (const tok of tokens) {
      if (tok.type === 'code') {
        totalCodeSpansScanned += 1;
        const resolved = resolver.resolveInlineCode(tok.value, scope);
        if (resolved) {
          assertValidResolvedUrl(resolved, manifest);
          totalFormsAD += 1;
          blockLinks += 1;
        }
      } else if (tok.type === 'text') {
        const segs = resolver.segmentPlainTextCitations(tok.value, scope);
        for (const seg of segs) {
          if (seg.type === 'link') {
            assertValidResolvedUrl(seg.resolved, manifest);
            totalPlainTextLinks += 1;
            totalFormsAD += 1;
            blockLinks += 1;
          }
        }
      }
    }
    return blockLinks;
  }

  for (const docFile of docFiles) {
    const relDoc = path.relative(DOCS_ROOT, docFile);
    const rawMd = fs.readFileSync(docFile, 'utf8');
    const { lines, excludedSummaries, annotationItems } = preprocessCorpusMarkdown(rawMd);

    for (const summaryTitle of excludedSummaries) {
      if (relDoc === 'channels/internals.md' && summaryTitle.includes('binop.py')) {
        sawBinopSummaryExclusion = true;
      }
    }

    // 1. Scan `# (n)!` Python code annotation dock items (each has its own `<p>` block scope)
    totalAnnotations += annotationItems.length;
    for (const itemMd of annotationItems) {
      const annScope = resolver.createScope();
      const found = processInlineBlock(itemMd, annScope);
      if (found > 0) {
        totalAnnotationSourceLinks += found;
      }
    }

    // 2. Scan unindented document body blocks (skipping ATX headings, isolating tables, list items, paragraphs)
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed === '' || /^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
        i += 1;
        continue;
      }

      // ATX Heading exclusion zone (<h1>-<h6>)
      if (/^#{1,6}\s+/.test(trimmed)) {
        i += 1;
        continue;
      }

      // GFM Table block
      if (
        /^\s*\|.*\|\s*$/.test(line) &&
        i + 1 < lines.length &&
        /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])
      ) {
        const headerCells = splitGfmTableRow(line).map(stripHeaderFormatting);
        const isPairedSymbolCol = headerCells.map((h) => PAIRED_SYMBOL_COL_RE.test(h));
        const isPathCol = headerCells.map((h) => PATH_COL_RE.test(h));
        const isPairedTable =
          isPairedSymbolCol.some(Boolean) && isPathCol.some(Boolean);

        if (isPairedTable) totalPairedTables += 1;
        else totalNonPairedTables += 1;

        // Header cells still exist as <th> (no source links expected in headers, scanned with fresh th scope)
        for (const hCell of splitGfmTableRow(line)) {
          processInlineBlock(hCell, resolver.createScope(), { unescapeTablePipes: true });
        }

        i += 2; // Skip header + delimiter row
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          const cells = splitGfmTableRow(lines[i]);
          let rowScope = null;

          if (isPairedTable) {
            const pathCodeSpans = [];
            cells.forEach((cellMd, colIdx) => {
              if (!isPathCol[colIdx]) return;
              for (const tok of scanInlineTokens(cellMd, { unescapeTablePipes: true })) {
                if (tok.type === 'code') pathCodeSpans.push(tok.value);
              }
            });
            rowScope = resolver.createTableRowScope(pathCodeSpans);
          }

          cells.forEach((cellMd, colIdx) => {
            const cellScope = resolver.createScope();
            if (isPairedTable && isPairedSymbolCol[colIdx] && rowScope) {
              const tokens = scanInlineTokens(cellMd, { unescapeTablePipes: true });
              for (const tok of tokens) {
                if (tok.type === 'code') {
                  totalCodeSpansScanned += 1;
                  const directCheck = resolver.resolveInlineCode(
                    tok.value,
                    resolver.createScope(cellScope.activeDir)
                  );
                  const resolved = resolver.resolveTableSymbol(tok.value, rowScope, cellScope);
                  assert.ok(
                    resolved,
                    `Unresolved Form E paired table symbol "${tok.value}" in ${relDoc}`
                  );
                  assertValidResolvedUrl(resolved, manifest);
                  if (directCheck) {
                    totalFormsAD += 1;
                  } else {
                    totalFormE += 1;
                  }
                } else if (tok.type === 'text') {
                  const segs = resolver.segmentPlainTextCitations(tok.value, cellScope);
                  for (const seg of segs) {
                    if (seg.type === 'link') {
                      assertValidResolvedUrl(seg.resolved, manifest);
                      totalFormsAD += 1;
                    }
                  }
                }
              }
            } else {
              processInlineBlock(cellMd, cellScope, { unescapeTablePipes: true });
            }
          });

          i += 1;
        }
        continue;
      }

      // List item block (<li>)
      const listMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
      if (listMatch) {
        const baseIndent = listMatch[1].length;
        const itemLines = [listMatch[2]];
        i += 1;
        while (i < lines.length) {
          const next = lines[i];
          if (next.trim() === '') break;
          if (/^#{1,6}\s+/.test(next.trim())) break;
          if (/^\s*\|.*\|\s*$/.test(next)) break;
          const nextList = next.match(/^(\s*)(?:[-*+]|\d+\.)\s+/);
          if (nextList && nextList[1].length <= baseIndent) break;
          if (nextList && nextList[1].length > baseIndent) break;
          itemLines.push(next.trim());
          i += 1;
        }
        processInlineBlock(itemLines.join(' '), resolver.createScope());
        continue;
      }

      // Paragraph / blockquote block (<p> / <blockquote>)
      const paraLines = [trimmed.replace(/^>\s?/, '')];
      i += 1;
      while (i < lines.length) {
        const next = lines[i];
        const nextTrim = next.trim();
        if (
          nextTrim === '' ||
          /^#{1,6}\s+/.test(nextTrim) ||
          /^(?:---+|\*\*\*+|___+)\s*$/.test(nextTrim) ||
          /^\s*\|.*\|\s*$/.test(next) ||
          /^(\s*)(?:[-*+]|\d+\.)\s+/.test(next)
        ) {
          break;
        }
        paraLines.push(nextTrim.replace(/^>\s?/, ''));
        i += 1;
      }
      processInlineBlock(paraLines.join(' '), resolver.createScope());
    }
  }

  assert.ok(
    sawBinopSummaryExclusion,
    'Expected channels/internals.md:149 "... in binop.py" drawer summary to be excluded'
  );
  assert.equal(totalAnnotations, 240, 'Expected exactly 240 # (n)! compiled code annotations');
  assert.ok(totalAnnotationSourceLinks >= 32, 'Expected >= 32 resolved links across # (n)! items');
  assert.equal(totalPairedTables, 15, 'Expected exactly 15 paired Symbol/Path tables');
  assert.equal(totalNonPairedTables, 12, 'Expected exactly 12 non-paired tables');
  assert.equal(totalPlainTextLinks, 0, 'Expected 0 plain-text libs/ citations in frozen corpus');
  assert.ok(
    totalCodeSpansScanned >= 6400,
    `Expected >= 6400 scanned inline code spans, got ${totalCodeSpansScanned}`
  );
  assert.equal(totalFormsAD, 772, `Expected exactly 772 Forms A-D links, got ${totalFormsAD}`);
  assert.equal(totalFormE, 319, `Expected exactly 319 Form E table symbol links, got ${totalFormE}`);
  assert.equal(totalFormsAD + totalFormE, 1091, 'Expected 1,091 total verified 1.3.6 links');
});

test('8. Compiled dist/**/*.html exclusion-zone check (when dist/ is present)', (t) => {
  const sampleHtml = path.join(DIST_ROOT, 'channels', 'internals', 'index.html');
  if (!fs.existsSync(sampleHtml)) {
    t.skip('dist/ has not been built yet');
    return;
  }

  const htmlFiles = listFilesRecursive(DIST_ROOT, '.html');
  assert.ok(htmlFiles.length >= 26, `Expected >= 26 HTML files in dist/, got ${htmlFiles.length}`);

  for (const htmlPath of htmlFiles) {
    const label = path.relative(DIST_ROOT, htmlPath);
    const rawHtml = fs.readFileSync(htmlPath, 'utf8');
    const cleanHtml = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

    let anchorDepth = 0;
    for (const m of cleanHtml.matchAll(/<a(?=[\s>/])[^>]*>|<\/a\s*>/gi)) {
      const token = m[0];
      if (token.startsWith('</')) {
        anchorDepth -= 1;
        assert.ok(anchorDepth >= 0, `${label} contains unmatched closing </a>`);
      } else if (!token.endsWith('/>')) {
        anchorDepth += 1;
        assert.ok(anchorDepth <= 1, `${label} contains nested <a>...<a> tags`);
      }
    }
    assert.equal(anchorDepth, 0, `${label} has unclosed <a> tag(s)`);

    for (const m of cleanHtml.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
      assert.ok(!/<a(?=[\s>/])/i.test(m[1]), `${label} contains <a> inside <summary>`);
    }

    for (const m of cleanHtml.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)) {
      assert.ok(
        !/<a(?=[\s>/])|langchain-ai\/langgraph/i.test(m[1]),
        `${label} contains source link inside <pre>`
      );
    }

    for (const m of cleanHtml.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      assert.ok(
        !/<a(?=[\s>/])[^>]*langchain-ai\/langgraph/i.test(m[2]),
        `${label} contains source link inside <${m[1]}>`
      );
    }

    assert.ok(
      !/data-lg-paired-(symbol|path)/i.test(cleanHtml),
      `${label} leaked transient data-lg-paired-* attribute`
    );
  }
});
