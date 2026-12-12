#!/usr/bin/env node
'use strict';

const os = require('node:os');
const { spawnSync } = require('node:child_process');

const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64', 'win32-arm64'];

function packageName(platform, arch) {
  return `@sjoedev/monarch-${platform}-${arch}`;
}

function binaryName(platform) {
  return platform === 'win32' ? 'monarch.exe' : 'monarch';
}

function binarySpecifier(platform, arch) {
  return `${packageName(platform, arch)}/bin/${binaryName(platform)}`;
}

function missingPackageMessage(platform, arch) {
  const name = packageName(platform, arch);
  const supported = PLATFORMS.join(', ');
  if (!PLATFORMS.includes(`${platform}-${arch}`)) {
    return (
      `monarch: the platform ${platform}-${arch} is not supported (expected package ${name}).\n` +
      `Supported platforms: ${supported}\n`
    );
  }
  return (
    `monarch: could not find the platform package ${name}.\n` +
    `It is installed as an optional dependency of @sjoedev/monarch and was probably skipped by ` +
    `--omit=optional / --no-optional (or this platform is not supported).\n` +
    `Reinstall without that flag.\n` +
    `Supported platforms: ${supported}\n`
  );
}

function main() {
  let bin = process.env.MONARCH_BINARY;
  if (!bin) {
    try {
      bin = require.resolve(binarySpecifier(process.platform, process.arch));
    } catch (err) {
      process.stderr.write(missingPackageMessage(process.platform, process.arch));
      process.exitCode = 1;
      return;
    }
  }

  // Keep the launcher alive until the child exits when a signal hits the process group.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(sig, () => {});
    } catch (err) {
      // signal not supported on this platform
    }
  }

  const result = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit', windowsHide: false });
  if (result.error) {
    process.stderr.write(`monarch: could not run ${bin}: ${result.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (result.signal) {
    process.exitCode = 128 + (os.constants.signals[result.signal] || 0);
    return;
  }
  process.exitCode = result.status ?? 1;
}

module.exports = { PLATFORMS, packageName, binaryName, binarySpecifier, missingPackageMessage };

if (require.main === module) main();
