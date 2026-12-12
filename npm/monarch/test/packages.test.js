'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const npmDir = path.resolve(__dirname, '../..');
const mainDir = path.join(npmDir, 'monarch');
const platformsDir = path.join(npmDir, 'platforms');

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function platformFolders() {
  return fs
    .readdirSync(platformsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

test('main package.json fields', () => {
  const pkg = readJSON(path.join(mainDir, 'package.json'));
  assert.equal(pkg.name, '@sjoedev/monarch');
  assert.equal(pkg.version, '0.0.0');
  assert.deepEqual(pkg.bin, { monarch: 'bin/monarch.js' });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.type, undefined);
});

test('main package has no install scripts', () => {
  const pkg = readJSON(path.join(mainDir, 'package.json'));
  const scripts = pkg.scripts || {};
  for (const name of ['preinstall', 'install', 'postinstall']) {
    assert.equal(scripts[name], undefined, `${name} must not be defined`);
  }
});

test('optionalDependencies match platform folders', () => {
  const pkg = readJSON(path.join(mainDir, 'package.json'));
  const expected = platformFolders().map((d) => `@sjoedev/monarch-${d}`).sort();
  assert.deepEqual(Object.keys(pkg.optionalDependencies || {}).sort(), expected);
  for (const [name, version] of Object.entries(pkg.optionalDependencies)) {
    assert.equal(version, '0.0.0', name);
  }
});

test('bin file starts with shebang', () => {
  const pkg = readJSON(path.join(mainDir, 'package.json'));
  const content = fs.readFileSync(path.join(mainDir, pkg.bin.monarch), 'utf8');
  assert.ok(content.startsWith('#!/usr/bin/env node'));
});

test('exactly six platform folders', () => {
  assert.equal(platformFolders().length, 6);
});

test('each platform package matches its folder', () => {
  for (const dir of platformFolders()) {
    const [platform, arch] = dir.split('-');
    assert.ok(['linux', 'darwin', 'win32'].includes(platform), dir);
    assert.ok(['x64', 'arm64'].includes(arch), dir);
    const pkg = readJSON(path.join(platformsDir, dir, 'package.json'));
    assert.equal(pkg.name, `@sjoedev/monarch-${dir}`);
    assert.equal(pkg.version, '0.0.0');
    assert.deepEqual(pkg.os, [platform]);
    assert.deepEqual(pkg.cpu, [arch]);
    assert.deepEqual(pkg.files, ['bin']);
  }
});

test('launcher PLATFORMS equals folder list', () => {
  const { PLATFORMS } = require(path.join(mainDir, 'bin', 'monarch.js'));
  assert.deepEqual([...PLATFORMS].sort(), platformFolders());
});
