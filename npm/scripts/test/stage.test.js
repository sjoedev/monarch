'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const realNpm = path.resolve(__dirname, '../..');
const scriptPath = path.join(realNpm, 'scripts', 'stage.mjs');

const GOOS = { linux: 'linux', darwin: 'darwin', windows: 'win32' };
const GOARCH = { amd64: 'x64', arm64: 'arm64' };

function allTargets() {
  const out = [];
  for (const goos of Object.keys(GOOS)) {
    for (const goarch of Object.keys(GOARCH)) out.push({ goos, goarch });
  }
  return out;
}

function dirName({ goos, goarch }) {
  return `${GOOS[goos]}-${GOARCH[goarch]}`;
}

function entryFor({ goos, goarch }) {
  const exe = goos === 'windows';
  const name = exe ? 'monarch.exe' : 'monarch';
  const suffix = goarch === 'amd64' ? '_v1' : goos === 'darwin' || goos === 'linux' ? '' : '_v8.0';
  const e = {
    name,
    path: `dist/monarch_${goos}_${goarch}${suffix}/${name}`,
    goos,
    goarch,
    type: 'Binary',
    extra: { Binary: 'monarch', Ext: exe ? '.exe' : '', ID: 'monarch' },
  };
  if (goarch === 'amd64') e.goamd64 = 'v1';
  return e;
}

function contentFor(t) {
  return `fake binary for ${dirName(t)}\n`;
}

function writeEntryFile(root, entry, content) {
  const p = path.resolve(root, entry.path);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

// Builds <tmp>/npm (copied package.json files) and <tmp>/dist.
function setup({ targets = allTargets(), extraEntries = [], metadata = { version: '9.9.9' } } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-stage-'));
  const npmDir = path.join(tmp, 'npm');
  const dist = path.join(tmp, 'dist');
  fs.mkdirSync(path.join(npmDir, 'monarch'), { recursive: true });
  fs.copyFileSync(
    path.join(realNpm, 'monarch', 'package.json'),
    path.join(npmDir, 'monarch', 'package.json'),
  );
  for (const d of fs.readdirSync(path.join(realNpm, 'platforms'), { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dest = path.join(npmDir, 'platforms', d.name);
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(path.join(realNpm, 'platforms', d.name, 'package.json'), path.join(dest, 'package.json'));
  }
  fs.mkdirSync(dist, { recursive: true });
  const artifacts = [
    { name: 'monarch_1.0.0_linux_amd64.tar.gz', path: 'dist/monarch.tar.gz', type: 'Archive', goos: 'linux', goarch: 'amd64' },
    { name: 'checksums.txt', path: 'dist/checksums.txt', type: 'Checksum' },
  ];
  for (const t of targets) {
    const e = entryFor(t);
    artifacts.push(e);
    writeEntryFile(tmp, e, contentFor(t));
  }
  artifacts.push(...extraEntries);
  fs.writeFileSync(path.join(dist, 'artifacts.json'), JSON.stringify(artifacts));
  if (metadata) fs.writeFileSync(path.join(dist, 'metadata.json'), JSON.stringify(metadata));
  return { tmp, npmDir, dist };
}

function run(ctx, args = [], env = {}) {
  const e = { ...process.env, ...env };
  if (!('GITHUB_OUTPUT' in env)) delete e.GITHUB_OUTPUT;
  return spawnSync(process.execPath, [scriptPath, '--dist', ctx.dist, '--npm-dir', ctx.npmDir, ...args], {
    env: e,
    encoding: 'utf8',
  });
}

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function pkgPaths(npmDir) {
  const list = [path.join(npmDir, 'monarch', 'package.json')];
  for (const t of allTargets()) list.push(path.join(npmDir, 'platforms', dirName(t), 'package.json'));
  return list;
}

function assertNothingStamped(ctx) {
  for (const p of pkgPaths(ctx.npmDir)) assert.equal(readJSON(p).version, '0.0.0', p);
  for (const t of allTargets()) {
    assert.ok(!fs.existsSync(path.join(ctx.npmDir, 'platforms', dirName(t), 'bin')), `bin created for ${dirName(t)}`);
  }
}

function cleanup(ctx) {
  fs.rmSync(ctx.tmp, { recursive: true, force: true });
}

function withCtx(opts, fn) {
  const ctx = setup(opts);
  try {
    return fn(ctx);
  } finally {
    cleanup(ctx);
  }
}

test('stage: happy path copies binaries, stamps versions, prints tag and order', () => {
  withCtx({}, (ctx) => {
    const r = run(ctx, ['--version', '1.2.3']);
    assert.equal(r.status, 0, r.stderr);

    for (const t of allTargets()) {
      const dir = dirName(t);
      const file = path.join(ctx.npmDir, 'platforms', dir, 'bin', t.goos === 'windows' ? 'monarch.exe' : 'monarch');
      assert.equal(fs.readFileSync(file, 'utf8'), contentFor(t), dir);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o755, dir);
    }

    const rawMain = fs.readFileSync(path.join(ctx.npmDir, 'monarch', 'package.json'), 'utf8');
    const original = readJSON(path.join(realNpm, 'monarch', 'package.json'));
    const main = JSON.parse(rawMain);
    assert.equal(main.version, '1.2.3');
    assert.equal(Object.keys(main.optionalDependencies).length, 6);
    for (const v of Object.values(main.optionalDependencies)) assert.equal(v, '1.2.3');
    const expected = { ...original, version: '1.2.3' };
    expected.optionalDependencies = Object.fromEntries(
      Object.keys(original.optionalDependencies).map((k) => [k, '1.2.3']),
    );
    assert.equal(rawMain, JSON.stringify(expected, null, 2) + '\n');

    for (const t of allTargets()) {
      const p = path.join(ctx.npmDir, 'platforms', dirName(t), 'package.json');
      const orig = readJSON(path.join(realNpm, 'platforms', dirName(t), 'package.json'));
      const raw = fs.readFileSync(p, 'utf8');
      assert.equal(raw, JSON.stringify({ ...orig, version: '1.2.3' }, null, 2) + '\n');
    }

    assert.match(r.stdout, /\blatest\b/);
    assert.doesNotMatch(r.stdout, /\bnext\b/);
    // The main package is the last bare "monarch" path token (not "platforms/<name>").
    let mainIdx = -1;
    for (const m of r.stdout.matchAll(/(?:^|[\s/])monarch(?=\s|$)/gm)) mainIdx = m.index;
    let last = -1;
    for (const t of allTargets()) {
      const idx = r.stdout.indexOf(`platforms/${dirName(t)}`);
      assert.ok(idx >= 0, `missing ${dirName(t)} in stdout`);
      last = Math.max(last, idx);
    }
    assert.ok(mainIdx > last, 'main package must be listed after all platform packages');
  });
});

test('stage: strips leading v from --version', () => {
  withCtx({}, (ctx) => {
    const r = run(ctx, ['--version', 'v1.2.3']);
    assert.equal(r.status, 0, r.stderr);
    for (const p of pkgPaths(ctx.npmDir)) assert.equal(readJSON(p).version, '1.2.3');
  });
});

test('stage: reads version from metadata.json', () => {
  withCtx({ metadata: { version: 'v2.3.4' } }, (ctx) => {
    const r = run(ctx);
    assert.equal(r.status, 0, r.stderr);
    for (const p of pkgPaths(ctx.npmDir)) assert.equal(readJSON(p).version, '2.3.4');
  });
});

test('stage: prerelease versions get dist-tag next', () => {
  for (const v of ['1.2.3-rc.1', '0.0.1-SNAPSHOT-abc1234']) {
    withCtx({}, (ctx) => {
      const r = run(ctx, ['--version', v]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /\bnext\b/);
      assert.doesNotMatch(r.stdout, /\blatest\b/);
    });
  }
});

test('stage: appends version and dist-tag to GITHUB_OUTPUT', () => {
  withCtx({}, (ctx) => {
    const out = path.join(ctx.tmp, 'gh-output.txt');
    fs.writeFileSync(out, 'existing=1\n');
    const r = run(ctx, ['--version', 'v1.2.3-rc.1'], { GITHUB_OUTPUT: out });
    assert.equal(r.status, 0, r.stderr);
    const lines = fs.readFileSync(out, 'utf8').split('\n');
    assert.ok(lines.includes('existing=1'));
    assert.ok(lines.includes('version=1.2.3-rc.1'));
    assert.ok(lines.includes('dist-tag=next'));
  });
});

test('stage: missing binary fails without stamping or copying', () => {
  const targets = allTargets().filter((t) => !(t.goos === 'darwin' && t.goarch === 'arm64'));
  withCtx({ targets }, (ctx) => {
    const r = run(ctx, ['--version', '1.2.3']);
    assert.notEqual(r.status, 0);
    assert.notEqual(r.stderr.trim(), '');
    assertNothingStamped(ctx);
  });
});

test('stage: unexpected binary fails without stamping or copying', () => {
  for (const extra of [
    { goos: 'freebsd', goarch: 'amd64' },
    { goos: 'linux', goarch: '386' },
  ]) {
    const e = {
      name: 'monarch',
      path: `dist/monarch_${extra.goos}_${extra.goarch}/monarch`,
      goos: extra.goos,
      goarch: extra.goarch,
      type: 'Binary',
      extra: { Binary: 'monarch', Ext: '', ID: 'monarch' },
    };
    withCtx({ extraEntries: [e] }, (ctx) => {
      writeEntryFile(ctx.tmp, e, 'unexpected\n');
      const r = run(ctx, ['--version', '1.2.3']);
      assert.notEqual(r.status, 0, `${extra.goos}/${extra.goarch}`);
      assert.notEqual(r.stderr.trim(), '');
      assertNothingStamped(ctx);
    });
  }
});

test('stage: duplicate platform fails without stamping or copying', () => {
  const dup = entryFor({ goos: 'linux', goarch: 'amd64' });
  dup.path = 'dist/other_linux_amd64/monarch';
  withCtx({ extraEntries: [dup] }, (ctx) => {
    writeEntryFile(ctx.tmp, dup, 'duplicate\n');
    const r = run(ctx, ['--version', '1.2.3']);
    assert.notEqual(r.status, 0);
    assert.notEqual(r.stderr.trim(), '');
    assertNothingStamped(ctx);
  });
});

test('stage: invalid version fails without stamping', () => {
  withCtx({}, (ctx) => {
    const r = run(ctx, ['--version', 'banana']);
    assert.notEqual(r.status, 0);
    assert.notEqual(r.stderr.trim(), '');
    assertNothingStamped(ctx);
  });
});

test('stage: missing artifacts.json fails', () => {
  withCtx({}, (ctx) => {
    fs.rmSync(path.join(ctx.dist, 'artifacts.json'));
    const r = run(ctx, ['--version', '1.2.3']);
    assert.notEqual(r.status, 0);
    assert.notEqual(r.stderr.trim(), '');
    assertNothingStamped(ctx);
  });
});

test('stage: stale files in bin are removed', () => {
  withCtx({}, (ctx) => {
    const bin = path.join(ctx.npmDir, 'platforms', 'linux-x64', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'stale.txt'), 'old');
    const r = run(ctx, ['--version', '1.2.3']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(bin, 'stale.txt')));
    assert.ok(fs.existsSync(path.join(bin, 'monarch')));
  });
});
