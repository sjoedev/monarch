'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../../..');
const realLauncher = path.join(repoRoot, 'npm', 'monarch', 'bin', 'monarch.js');
const skipWin = { skip: process.platform === 'win32' };
const pkgName = `@sjoedev/monarch-${process.platform}-${process.arch}`;

const STUB = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--kill')) process.kill(process.pid, 'SIGTERM');
else if (args.includes('--echo-stdin')) {
  const data = require('fs').readFileSync(0, 'utf8');
  process.stdout.write('stdin:' + data.split('\\n')[0] + '\\n');
} else {
  process.stdout.write(JSON.stringify(args));
}
const m = args.find((a) => a.startsWith('--exit='));
if (m) process.exitCode = Number(m.slice(7));
`;

const tmpDirs = [];
function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-launcher-'));
  tmpDirs.push(d);
  return d;
}
test.after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function writeStub(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, STUB);
  fs.chmodSync(file, 0o755);
}

function layout({ withPlatform }) {
  const root = mkTmp();
  const launcher = path.join(root, 'node_modules', '@sjoedev', 'monarch', 'bin', 'monarch.js');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.copyFileSync(realLauncher, launcher);
  let stub = null;
  if (withPlatform) {
    stub = path.join(root, 'node_modules', pkgName, 'bin', 'monarch');
    writeStub(stub);
  }
  return { root, launcher, stub };
}

function run(launcher, args, opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  delete env.MONARCH_BINARY;
  if (opts.env && opts.env.MONARCH_BINARY) env.MONARCH_BINARY = opts.env.MONARCH_BINARY;
  return spawnSync(process.execPath, [launcher, ...args], {
    env,
    encoding: 'utf8',
    input: opts.input,
    timeout: 30000,
  });
}

test('binaryName and binarySpecifier', () => {
  const l = require(realLauncher);
  assert.equal(l.binaryName('win32'), 'monarch.exe');
  assert.equal(l.binaryName('linux'), 'monarch');
  assert.equal(l.binaryName('darwin'), 'monarch');
  assert.equal(l.packageName('linux', 'x64'), '@sjoedev/monarch-linux-x64');
  assert.equal(l.binarySpecifier('win32', 'x64'), '@sjoedev/monarch-win32-x64/bin/monarch.exe');
  assert.equal(l.binarySpecifier('linux', 'arm64'), '@sjoedev/monarch-linux-arm64/bin/monarch');
  assert.equal(l.binarySpecifier('darwin', 'arm64'), '@sjoedev/monarch-darwin-arm64/bin/monarch');
});

test('missingPackageMessage content', () => {
  const l = require(realLauncher);
  const msg = l.missingPackageMessage('linux', 'x64');
  assert.ok(msg.includes('@sjoedev/monarch-linux-x64'));
  assert.ok(msg.includes('--omit=optional'));
  assert.ok(msg.includes('--no-optional'));
  for (const p of l.PLATFORMS) assert.ok(msg.includes(p), p);
});

test('args are passed through exactly', skipWin, () => {
  const { launcher } = layout({ withPlatform: true });
  const args = ['migrate', 'with space', '', '--', '--flag=x'];
  const r = run(launcher, args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

test('exit codes are preserved', skipWin, () => {
  const { launcher } = layout({ withPlatform: true });
  for (const code of [0, 1, 2]) {
    const r = run(launcher, [`--exit=${code}`]);
    assert.equal(r.status, code);
  }
});

test('signal death gives 128 + signal', skipWin, () => {
  const { launcher } = layout({ withPlatform: true });
  const r = run(launcher, ['--kill']);
  assert.equal(r.status, 143);
});

test('stdin is inherited', skipWin, () => {
  const { launcher } = layout({ withPlatform: true });
  const r = run(launcher, ['--echo-stdin'], { input: 'yes\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('yes'));
});

test('missing platform package fails with guidance', skipWin, () => {
  const { launcher } = layout({ withPlatform: false });
  const r = run(launcher, ['--version']);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(pkgName), r.stderr);
  assert.ok(r.stderr.includes('--omit=optional'), r.stderr);
});

test('MONARCH_BINARY override', skipWin, () => {
  const { launcher } = layout({ withPlatform: false });
  const stub = path.join(mkTmp(), 'custom-monarch');
  writeStub(stub);
  const r = run(launcher, ['a', 'b', '--exit=2'], { env: { MONARCH_BINARY: stub } });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['a', 'b', '--exit=2']);
});

const hasGo = !spawnSync('go', ['version']).error;
test('end to end with real Go binary', { skip: !hasGo && 'go not on PATH', timeout: 300000 }, () => {
  const out = path.join(mkTmp(), process.platform === 'win32' ? 'monarch.exe' : 'monarch');
  const build = spawnSync('go', ['build', '-o', out, './cmd/monarch'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 300000,
  });
  assert.equal(build.status, 0, build.stderr);
  const r = run(realLauncher, ['--version'], { env: { MONARCH_BINARY: out } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trim().length > 0);
});
