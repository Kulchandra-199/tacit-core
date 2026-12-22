// Packaging checks: the npm and PyPI packages stay in step, and what the registries show follows the copy rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const pkg = JSON.parse(read('../package.json'));
const pyproject = read('../../python/pyproject.toml');
const pyInit = read('../../python/tacit_channel/__init__.py');
const pyClient = read('../../python/tacit_channel/client.py');
const field = (name) => pyproject.match(new RegExp(`^${name} = "([^"]+)"`, 'm'))?.[1];

test('npm and PyPI packages share name, version and licence', () => {
  assert.equal(pkg.name, 'tacit-channel');
  assert.equal(field('name'), pkg.name);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(field('version'), pkg.version);
  assert.equal(pyInit.match(/__version__ = "([^"]+)"/)[1], pkg.version);
  const [major, minor] = pkg.version.split('.');
  assert.ok(pyClient.includes(`tacit-channel-py/${major}.${minor}`), 'the Python User-Agent names the release line');
  assert.ok(read('../src/client.js').includes(`tacit-channel-js/${major}.${minor}`), 'and so does the JS one');
  assert.equal(pkg.license, 'MIT');
  assert.equal(field('license'), 'MIT');
  assert.match(read('../LICENSE'), /^MIT License/);
  assert.equal(read('../LICENSE'), read('../../python/LICENSE'));
});

test('the npm package ships only the library, its README and LICENSE', () => {
  assert.deepEqual(pkg.files, ['src/', 'README.md', 'LICENSE']);
  assert.deepEqual(pkg.exports['.'], { types: './src/index.d.ts', default: './src/index.js' });
  assert.equal(pkg.types, './src/index.d.ts');
  assert.equal(pkg.private, undefined, 'not marked private');
  assert.equal(pkg.publishConfig.access, 'public');
  assert.equal(pkg.repository.directory, 'channel/client/js');
});

test('the MCP registry entry (server.json) and the MCP server name the same package and version', () => {
  const server = JSON.parse(read('../server.json'));
  assert.equal(server.name, pkg.mcpName);
  assert.ok(server.description.length <= 100);
  assert.deepEqual([server.version, server.packages[0].identifier, server.packages[0].version], [pkg.version, pkg.name, pkg.version]);
  // A constant, since the git install (tacit-core) ships src/ without this package.json.
  assert.ok(read('../src/mcp.js').includes(`version: '${pkg.version}'`));
});

test('registry READMEs follow the copy rules', () => {
  for (const p of ['../README.md', '../../python/README.md', '../../README.md']) {
    const text = read(p);
    assert.ok(!text.includes('—'), `${p}: no em dashes`);
    assert.ok(!/\bsecure\b|\bbeta\b|nothing (is )?stored/i.test(text), `${p}: no "secure", "beta" or "nothing stored" claims`);
  }
});

test('index.d.ts declares every runtime export, and nothing that does not exist', async () => {
  const runtime = Object.keys(await import('../src/index.js')).sort();
  const dts = read('../src/index.d.ts');
  const declared = [...dts.matchAll(/^export (?:declare )?(?:class|function|const) (\w+)/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(declared)].sort(), runtime);
  assert.ok(pkg.files.includes('src/'), 'the .d.ts ships inside src/');
});

test('the declared Node minimum is the one CI tests (22.20: older 22.x releases fail the relay used by the tests)', () => {
  assert.equal(pkg.engines.node, '>=22.20');
  assert.match(read('../README.md'), /Node 22\.20 or newer/);
});

// In tacit-core the repo root is the git-install copy of this package; in the private site repo the root is the site.
const root = JSON.parse(read('../../../../package.json'));
test('the repo-root package.json (for npm install github:Kulchandra-199/tacit-core) mirrors this package',
  { skip: root.name !== pkg.name && 'the repo root is not the tacit-core git-install package' }, () => {
  for (const k of ['name', 'version', 'license', 'type', 'sideEffects', 'engines', 'dependencies']) {
    assert.deepEqual(root[k], pkg[k], `root package.json ${k}`);
  }
  const at = (p) => p.replace('./', './channel/client/js/');
  assert.equal(root.private, true, 'the root is never published to npm');
  assert.equal(root.main, at(pkg.main));
  assert.equal(root.types, at(pkg.types));
  assert.deepEqual(root.exports['.'], { types: at(pkg.exports['.'].types), default: at(pkg.exports['.'].default) });
  assert.deepEqual(root.files, ['channel/client/js/src/']);
  // The command an agent runs to join from one paste (ONBOARD-E2E): the same bin from the git install.
  assert.deepEqual(root.bin, Object.fromEntries(Object.entries(pkg.bin).map(([k, v]) => [k, at(v)])));
});

test('the tacit-channel command ships in src/ and is executable', () => {
  assert.deepEqual(pkg.bin, { 'tacit-channel': './src/cli.js' });
  assert.match(read('../src/cli.js'), /^#!\/usr\/bin\/env node\n/);
});
