#!/usr/bin/env node
// Copies the GoReleaser binaries into the npm platform packages and stamps the release version.
// Usage: node npm/scripts/stage.mjs [--dist <dir>] [--npm-dir <dir>] [--version <v>]

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const OS = { linux: 'linux', darwin: 'darwin', windows: 'win32' };
const ARCH = { amd64: 'x64', arm64: 'arm64' };
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`);
  }
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function main() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const { values } = parseArgs({
    options: { dist: { type: 'string' }, 'npm-dir': { type: 'string' }, version: { type: 'string' } },
    strict: true,
  });
  const dist = path.resolve(values.dist ?? path.join(repo, 'dist'));
  const npmDir = path.resolve(values['npm-dir'] ?? path.join(repo, 'npm'));

  const version = (values.version ?? readJSON(path.join(dist, 'metadata.json')).version ?? '').replace(/^v/, '');
  if (!SEMVER.test(version)) throw new Error(`invalid version "${version}"`);
  const distTag = SEMVER.exec(version)[4] ? 'next' : 'latest';

  // Validate everything before writing anything.
  const artifacts = readJSON(path.join(dist, 'artifacts.json'));
  const binaries = new Map();
  for (const a of artifacts.filter((x) => x.type === 'Binary')) {
    if (!OS[a.goos] || !ARCH[a.goarch]) throw new Error(`unexpected binary for ${a.goos}/${a.goarch}`);
    const platform = `${OS[a.goos]}-${ARCH[a.goarch]}`;
    if (binaries.has(platform)) throw new Error(`duplicate binary for ${platform}`);
    binaries.set(platform, { file: path.resolve(path.dirname(dist), a.path), exe: a.goos === 'windows' });
  }
  const platforms = Object.values(OS).flatMap((o) => Object.values(ARCH).map((a) => `${o}-${a}`));
  for (const p of platforms) {
    if (!binaries.has(p)) throw new Error(`no binary for ${p}`);
    if (!fs.statSync(binaries.get(p).file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`binary for ${p} not found: ${binaries.get(p).file}`);
    }
  }

  const dirs = platforms.map((p) => path.join(npmDir, 'platforms', p));
  const mainDir = path.join(npmDir, 'monarch');
  for (const dir of [...dirs, mainDir]) readJSON(path.join(dir, 'package.json'));

  platforms.forEach((p, i) => {
    const bin = path.join(dirs[i], 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin, { recursive: true });
    const dest = path.join(bin, binaries.get(p).exe ? 'monarch.exe' : 'monarch');
    fs.copyFileSync(binaries.get(p).file, dest);
    fs.chmodSync(dest, 0o755);
  });

  for (const dir of [...dirs, mainDir]) {
    const file = path.join(dir, 'package.json');
    const pkg = readJSON(file);
    pkg.version = version;
    if (dir === mainDir) {
      for (const name of Object.keys(pkg.optionalDependencies ?? {})) pkg.optionalDependencies[name] = version;
    }
    writeJSON(file, pkg);
  }

  console.log(`version: ${version}`);
  console.log(`dist-tag: ${distTag}`);
  console.log('publish order:');
  for (const dir of [...dirs, mainDir]) {
    const rel = path.relative(process.cwd(), dir).split(path.sep).join('/');
    console.log(`  ${rel || '.'}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ndist-tag=${distTag}\n`);
  }
}

try {
  main();
} catch (err) {
  console.error(`stage: ${err.message}`);
  process.exit(1);
}
