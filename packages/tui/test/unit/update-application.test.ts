import { stableHomebrewNodeToolchainPath } from '../../src/update/homebrew-node-path.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  McodeUpdateApplication,
  NCODE_UPDATE_MIN_FREE_DISK_BYTES,
  type McodeUpdateApplicationDependencies,
} from '../../src/update/application.js';
import {
  resolveMcodeStartupUpdateNotice,
  shouldCheckMcodeUpdateOnStartup,
} from '../../src/update/startup-notice.js';
import {
  bindMcodeNpmCommandToRuntime,
  buildMcodePackageManagerCommand,
  classifyMcodeInstallPath,
  classifyNpmGlobalInstall,
  detectMcodeInstallSource,
  isInternalMcodePackageName,
  resolveMcodeNpmDistribution,
  resolveMcodeNpmDistTag,
  resolveMcodeNpmPrefixInstall,
  resolveMcodePackageName,
  resolveInstalledMcodePackageVersion,
  resolveLatestMcodeRegistryVersion,
} from '../../src/update/install-source.js';
import {
  resolveMcodePrefixLauncherPairs,
  resolveMcodePrefixModulesRoot,
  writeMcodePrefixUpdatePending,
} from '../../src/update/prefix-update.js';

describe('installer-owned npm runtime binding', () => {
  const target = 'nodejs/26.3.1/lib/node_modules/npm/bin/npm-cli.js';
  const shim = (cli = target) =>
    [
      '#!/bin/sh',
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'if [ -x "$basedir/node" ]; then',
      `  exec "$basedir/node" "$basedir/${cli}" "$@"`,
      'else',
      `  exec node "$basedir/${cli}" "$@"`,
      'fi',
    ].join('\n');

  async function withLayout(
    run: (root: string, write: (file: string, text?: string) => string) => void | Promise<void>,
  ) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mcode-npm-shim-')));
    const write = (file: string, text = '') => {
      const fullPath = path.join(root, file);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, text);
      return fullPath;
    };
    try {
      await run(root, write);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  function bind(executable: string) {
    return bindMcodeNpmCommandToRuntime(
      { executable, args: ['view', '@minimax-ai/code@latest', '--json'], display: 'owned npm' },
      process.execPath,
    );
  }

  it('resolves the reported pnpm shell shim and runs its CLI with the selected Node', async () => {
    await withLayout(async (root, write) => {
      const marker = path.join(root, 'shim-was-executed');
      const npm = write(
        'pnpm home/npm',
        shim().replace('#!/bin/sh', `#!/bin/sh\ntouch "${marker}"`),
      );
      const cli = write(`pnpm home/${target}`, 'console.log(JSON.stringify("1.2.4"));');
      // A different installed pnpm Node version must not influence the selection.
      write(
        'pnpm home/nodejs/24.2.0/lib/node_modules/npm/bin/npm-cli.js',
        'throw new Error("wrong npm");',
      );
      expect(bind(npm)).toEqual({
        executable: process.execPath,
        args: [cli, 'view', '@minimax-ai/code@latest', '--json'],
        display: 'owned npm',
      });
      await expect(
        resolveLatestMcodeRegistryVersion('latest', {
          npmExecutable: npm,
          runtimeExecutable: stableHomebrewNodeToolchainPath(process.execPath),
          distribution: resolveMcodeNpmDistribution('@minimax-ai/code'),
        }),
      ).resolves.toBe('1.2.4');
      expect(existsSync(marker)).toBe(false);
    });
  });

  it.skipIf(process.platform === 'win32')(
    'preserves regular npm symlinks and resolves symlinked pnpm shims',
    async () => {
      await withLayout((root, write) => {
        const cli = write(`pnpm home/${target}`);
        const npm = write('pnpm home/npm', shim());
        symlinkSync(npm, path.join(root, 'npm'));
        expect(bind(path.join(root, 'npm')).args[0]).toBe(cli);
        const regularCli = write('node/lib/node_modules/npm/bin/npm-cli.js');
        mkdirSync(path.join(root, 'node/bin'), { recursive: true });
        symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(root, 'node/bin/npm'));
        expect(bind(path.join(root, 'node/bin/npm')).args[0]).toBe(regularCli);
      });
    },
  );

  it.each([
    ['node/npm.cmd', 'node/node_modules/npm/bin/npm-cli.js'],
    ['node/bin/npm', 'node/lib/node_modules/npm/bin/npm-cli.js'],
  ])('preserves conventional npm layout for %s', async (executable, cliPath) => {
    await withLayout((_root, write) => {
      const npm = write(executable, '@ECHO OFF\r\n');
      const cli = write(cliPath);
      expect(bind(npm).args[0]).toBe(cli);
    });
  });

  it.each([
    ['missing target', shim()],
    ['directory target', shim()],
    ['traversal', shim(`../${target}`)],
    ['dynamic version', shim('nodejs/$(node -v)/lib/node_modules/npm/bin/npm-cli.js')],
    [
      'ambiguous branches',
      shim().replace('exec node "$basedir/nodejs/26.3.1/', 'exec node "$basedir/nodejs/24.2.0/'),
    ],
    ['comment-only target', `#!/bin/sh\n# exec node "$basedir/${target}" "$@"`],
    ['unknown wrapper', '#!/bin/sh\nexec npm "$@"'],
  ])('rejects %s without searching other installed versions', async (kind, content) => {
    await withLayout((root, write) => {
      const npm = write('pnpm/npm', content);
      write('pnpm/nodejs/24.2.0/lib/node_modules/npm/bin/npm-cli.js');
      if (kind === 'directory target')
        mkdirSync(path.join(root, 'pnpm', target), { recursive: true });
      else if (kind !== 'missing target') write(`pnpm/${target}`);
      write(target);
      expect(() => bind(npm)).toThrow('Cannot locate npm-cli.js for the owned npm executable');
    });
  });

  it.skipIf(process.platform === 'win32').each(['file', 'version directory', 'dangling file'])(
    'rejects a pnpm %s symlink escaping its version directory',
    async (kind) => {
      await withLayout((root, write) => {
        const npm = write('pnpm/npm', shim());
        const outside = write('outside/lib/node_modules/npm/bin/npm-cli.js');
        const cli = path.join(root, 'pnpm', target);
        if (kind === 'version directory') {
          mkdirSync(path.join(root, 'pnpm/nodejs'), { recursive: true });
          symlinkSync(path.join(root, 'outside'), path.join(root, 'pnpm/nodejs/26.3.1'));
        } else {
          mkdirSync(path.dirname(cli), { recursive: true });
          symlinkSync(kind === 'dangling file' ? `${outside}.missing` : outside, cli);
        }
        expect(() => bind(npm)).toThrow('Cannot locate npm-cli.js for the owned npm executable');
      });
    },
  );

  it('rejects a missing owned executable even when a conventional CLI exists', async () => {
    await withLayout((root, write) => {
      write('node_modules/npm/bin/npm-cli.js');
      expect(() => bind(path.join(root, 'npm'))).toThrow();
    });
  });

  it.each([
    ['runtime/bin/node', 'runtime/lib/node_modules/npm/bin/npm-cli.js'],
    ['runtime/node.exe', 'runtime/node_modules/npm/bin/npm-cli.js'],
  ])(
    'falls back to bundled npm under %s when PATH npm is a non-shebang binary',
    async (runtimePath, cliPath) => {
      await withLayout((_root, write) => {
        const binaryNpm = write('vite-plus/bin/npm', '\x7fELF\x02\x01\x01\x00');
        const runtime = write(runtimePath, '');
        const cli = write(cliPath, '');
        expect(
          bindMcodeNpmCommandToRuntime(
            {
              executable: binaryNpm,
              args: ['view', '@minimax-ai/code@latest', '--json'],
              display: 'owned npm',
            },
            runtime,
          ),
        ).toEqual({
          executable: runtime,
          args: [cli, 'view', '@minimax-ai/code@latest', '--json'],
          display: 'owned npm',
        });
      });
    },
  );

  it('does not fall back to bundled npm when npm is a shebang script shim', async () => {
    await withLayout((_root, write) => {
      const scriptNpm = write('shims/npm', '#!/bin/sh\nexec npm "$@"\n');
      const runtime = write('runtime/bin/node', '');
      write('runtime/lib/node_modules/npm/bin/npm-cli.js', '');
      expect(() =>
        bindMcodeNpmCommandToRuntime(
          { executable: scriptNpm, args: ['--version'], display: 'owned npm' },
          runtime,
        ),
      ).toThrow('Cannot locate npm-cli.js for the owned npm executable');
    });
  });

  it('still throws when PATH npm is a binary and the runtime has no bundled npm', async () => {
    await withLayout((_root, write) => {
      const binaryNpm = write('vite-plus/bin/npm', '\xcf\xfa\xed\xfe');
      const runtime = write('runtime/bin/node', '');
      expect(() =>
        bindMcodeNpmCommandToRuntime(
          { executable: binaryNpm, args: ['--version'], display: 'owned npm' },
          runtime,
        ),
      ).toThrow('Cannot locate npm-cli.js for the owned npm executable');
    });
  });

  it.each([
    ['empty file', ''],
    ['one-byte file', '#'],
  ])('does not fall back to bundled npm when owned npm is a %s', async (_label, content) => {
    await withLayout((_root, write) => {
      const shortNpm = write('shims/npm', content);
      const runtime = write('runtime/bin/node', '');
      write('runtime/lib/node_modules/npm/bin/npm-cli.js', '');
      expect(() =>
        bindMcodeNpmCommandToRuntime(
          { executable: shortNpm, args: ['--version'], display: 'owned npm' },
          runtime,
        ),
      ).toThrow('Cannot locate npm-cli.js for the owned npm executable');
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports missing npm-cli.js instead of raw EACCES when owned npm cannot be opened',
    async () => {
      await withLayout((_root, write) => {
        const unreadableNpm = write('shims/npm', '\x7fELF\x02\x01\x01\x00');
        const runtime = write('runtime/bin/node', '');
        write('runtime/lib/node_modules/npm/bin/npm-cli.js', '');
        chmodSync(unreadableNpm, 0o000);
        try {
          expect(() =>
            bindMcodeNpmCommandToRuntime(
              { executable: unreadableNpm, args: ['--version'], display: 'owned npm' },
              runtime,
            ),
          ).toThrow('Cannot locate npm-cli.js for the owned npm executable');
        } finally {
          chmodSync(unreadableNpm, 0o600);
        }
      });
    },
  );
});

describe('McodeUpdateApplication', () => {
  it.each([
    ['DO_NOT_TRACK', '1'],
    ['MCODE_DISABLE_TELEMETRY', 'true'],
    ['MCODE_OFFLINE', 'yes'],
  ] as const)('skips automatic startup update checks when %s=%s', (key, value) => {
    expect(shouldCheckMcodeUpdateOnStartup({})).toBe(true);
    expect(shouldCheckMcodeUpdateOnStartup({ [key]: value })).toBe(false);
    expect(
      resolveMcodeStartupUpdateNotice({
        kind: 'package-manager',
        source: 'npm-global',
        currentVersion: '1.2.3',
        latestVersion: '1.2.4',
        packageTag: 'latest',
        command: { executable: 'npm', args: ['install'], display: 'npm install' },
      }),
    ).toEqual({ latestVersion: '1.2.4' });
  });

  it('delegates global package installations to their owning package manager', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const resolveLatestPackageVersion = vi.fn(async () => '1.2.4');
    const application = createApplication(
      {
        detectInstallSource: async () => 'pnpm-global',
        runPackageManager,
        resolveLatestPackageVersion,
      },
      { packageTag: 'test' },
    );

    const plan = await application.inspect();

    expect(plan).toEqual({
      kind: 'package-manager',
      source: 'pnpm-global',
      currentVersion: '1.2.3',
      latestVersion: '1.2.4',
      packageTag: 'test',
      command: {
        executable: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
        args: [
          'add',
          '--global',
          '@niwa-labs/ncode@1.2.4',
          '--registry',
          'https://registry.npmjs.org/',
        ],
        display:
          'pnpm add --global @niwa-labs/ncode@1.2.4 --registry https://registry.npmjs.org/',
      },
    });
    const onOutput = vi.fn();
    const onPhase = vi.fn();
    const signal = new AbortController().signal;
    await expect(application.apply(plan, { onOutput, onPhase, signal })).resolves.toMatchObject({
      applied: true,
      message: 'NCode 1.2.4 was installed through pnpm. Restart NCode to use the installed version.',
    });
    expect(resolveLatestPackageVersion).toHaveBeenCalledWith('test');
    expect(runPackageManager).toHaveBeenCalledWith(plan.command, { onOutput, onPhase, signal });
    expect(onPhase).toHaveBeenNthCalledWith(1, { phase: 'installing', cancellable: false });
    expect(onPhase).toHaveBeenNthCalledWith(2, { phase: 'completed', cancellable: false });
  });

  it('does not reinstall a package-manager installation already at the registry version', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const application = createApplication({
      detectInstallSource: async () => 'npm-global',
      resolveLatestPackageVersion: async () => '1.2.3',
      runPackageManager,
    });

    const plan = await application.inspect();

    expect(plan).toEqual({
      kind: 'current',
      source: 'npm-global',
      currentVersion: '1.2.3',
      latestVersion: '1.2.3',
      packageTag: 'latest',
    });
    await expect(application.apply(plan)).rejects.toThrow(/cannot be applied automatically/i);
    expect(runPackageManager).not.toHaveBeenCalled();
  });

  it('does not downgrade a package-manager installation newer than the registry version', async () => {
    const application = createApplication({
      detectInstallSource: async () => 'bun-global',
      resolveLatestPackageVersion: async () => '1.2.2',
    });

    await expect(application.inspect()).resolves.toEqual({
      kind: 'ahead',
      source: 'bun-global',
      currentVersion: '1.2.3',
      latestVersion: '1.2.2',
      packageTag: 'latest',
    });
  });

  it('follows the test dist-tag when a custom prerelease sorts ahead of the tagged build', async () => {
    const resolveLatestPackageVersion = vi.fn(
      async () => '0.0.1-beta.1786162945.e3fdada2',
    );
    const application = createApplication(
      {
        detectInstallSource: async () => 'npm-global',
        resolveLatestPackageVersion,
      },
      {
        currentVersion: '0.0.1-beta.matrixfix.7069818510',
        packageTag: 'test',
      },
    );

    await expect(application.inspect()).resolves.toEqual({
      kind: 'package-manager',
      source: 'npm-global',
      currentVersion: '0.0.1-beta.matrixfix.7069818510',
      latestVersion: '0.0.1-beta.1786162945.e3fdada2',
      packageTag: 'test',
      command: {
        executable: process.platform === 'win32' ? 'npm.cmd' : 'npm',
        args: [
          'install',
          '--global',
          '@niwa-labs/ncode@0.0.1-beta.1786162945.e3fdada2',
          '--ignore-scripts=false',
          '--include=optional',
          '--allow-scripts=@niwa-labs/ncode,better-sqlite3',
          '--registry',
          'https://registry.npmjs.org/',
        ],
        display:
          'npm install --global @niwa-labs/ncode@0.0.1-beta.1786162945.e3fdada2 ' +
          '--ignore-scripts=false --include=optional --allow-scripts=@niwa-labs/ncode,better-sqlite3 ' +
          '--registry https://registry.npmjs.org/',
      },
    });
    expect(resolveLatestPackageVersion).toHaveBeenCalledWith('test');
  });

  it('follows the preview dist-tag instead of applying SemVer downgrade protection', async () => {
    const application = createApplication(
      {
        detectInstallSource: async () => 'npm-global',
        resolveLatestPackageVersion: async () => '0.2.1-previewtrain.41',
      },
      {
        currentVersion: '0.2.1-previewtrain.hotfix.42',
        packageTag: 'preview',
      },
    );

    await expect(application.inspect()).resolves.toMatchObject({
      kind: 'package-manager',
      currentVersion: '0.2.1-previewtrain.hotfix.42',
      latestVersion: '0.2.1-previewtrain.41',
      packageTag: 'preview',
    });
  });

  it('fails closed when the installation owner cannot be identified', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const resolveLatestPackageVersion = vi.fn(async () => '9.9.9');
    const application = createApplication({
      detectInstallSource: async () => 'unsupported',
      runPackageManager,
      resolveLatestPackageVersion,
    });

    const plan = await application.inspect();

    expect(plan).toMatchObject({
      kind: 'manual',
      source: 'unsupported',
      command:
        'npm install --global @niwa-labs/ncode@latest ' +
        '--ignore-scripts=false --include=optional --allow-scripts=@niwa-labs/ncode,better-sqlite3 ' +
        '--registry https://registry.npmjs.org/',
    });
    await expect(application.apply(plan)).rejects.toThrow(/cannot be applied automatically/i);
    expect(resolveLatestPackageVersion).not.toHaveBeenCalled();
    expect(runPackageManager).not.toHaveBeenCalled();
  });

  it.each([
    '/Users/demo/project/pnpm/global/5/source/@minimax-ai/code',
    '/Users/demo/project/.config/yarn/global/source/@minimax-ai/code',
    '/Users/demo/project/.yarn/global/source/@minimax-ai/code',
    '/Users/demo/project/.bun/install/global/source/@minimax-ai/code',
  ])(
    'treats a local checkout containing a global-install marker as unsupported: %s',
    async (packageRoot) => {
      const resolveLatestPackageVersion = vi.fn(async () => '9.9.9');
      const application = createApplication({
        detectInstallSource: () =>
          detectMcodeInstallSource({
            platform: 'darwin',
            packageRoot: () => packageRoot,
            npmGlobalPrefix: async () => '/usr/local',
          }),
        resolveLatestPackageVersion,
      });

      await expect(application.inspect()).resolves.toMatchObject({
        kind: 'manual',
        source: 'unsupported',
      });
      expect(resolveLatestPackageVersion).not.toHaveBeenCalled();
    },
  );

  it('keeps a future public package on the official npm registry', async () => {
    const application = createApplication(
      { detectInstallSource: async () => 'unsupported' },
      { packageName: '@minimax-ai/code' },
    );

    await expect(application.inspect()).resolves.toMatchObject({
      kind: 'manual',
      command:
        'npm install --global @minimax-ai/code@latest ' +
        '--ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3 ' +
        '--registry https://registry.npmjs.org/',
    });
  });

  it('keeps a China mirror prefix on the same registry during updates', async () => {
    const resolveLatestPackageVersion = vi.fn(async () => '1.2.4');
    const application = createApplication(
      {
        detectInstallSource: async () => 'npm-prefix',
        resolveLatestPackageVersion,
      },
      {
        packageName: '@minimax-ai/code',
        prefixInstall: {
          executable: '/opt/minimax/runtime/node/bin/npm',
          packageName: '@minimax-ai/code',
          prefix: '/opt/minimax',
          registry: 'https://registry.npmmirror.com/',
        },
      },
    );

    await expect(application.inspect()).resolves.toMatchObject({
      kind: 'package-manager',
      source: 'npm-prefix',
      command: {
        args: [
          'install',
          '--global',
          '--prefix',
          '/opt/minimax',
          '@minimax-ai/code@1.2.4',
          '--ignore-scripts=false',
          '--include=optional',
          '--allow-scripts=@minimax-ai/code,better-sqlite3',
          '--registry',
          'https://registry.npmmirror.com/',
        ],
      },
    });
    expect(resolveLatestPackageVersion).toHaveBeenCalledWith('latest');
  });

  it('reads the installed public package identity from its real entry path', () => {
    const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-public-'));
    const packageRoot = path.join(
      temporaryRoot,
      'lib',
      'node_modules',
      '@minimax-ai',
      'code',
    );
    try {
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code' }),
      );
      const entryFile = path.join(packageRoot, 'cli.js');
      writeFileSync(entryFile, '');

      expect(resolveMcodePackageName(entryFile)).toBe('@minimax-ai/code');
      expect(resolveInstalledMcodePackageVersion(entryFile)).toBeUndefined();
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it('recognizes only the internal package identity as environment-selectable', () => {
    expect(isInternalMcodePackageName('@minimax/code')).toBe(true);
    expect(isInternalMcodePackageName('@minimax-ai/code')).toBe(false);
    expect(isInternalMcodePackageName(undefined)).toBe(false);
  });

  it('rejects a package-manager update when the installed exact version does not match', async () => {
    const application = createApplication({
      detectInstallSource: async () => 'npm-global',
      resolveLatestPackageVersion: async () => '1.2.4',
      runPackageManager: async () => undefined,
      readInstalledPackageVersion: () => '1.2.3',
    });

    const plan = await application.inspect();

    await expect(application.apply(plan)).rejects.toThrow(
      'NCode update installed 1.2.3; expected 1.2.4.',
    );
  });

  it('treats a private @niwa-labs/ncode checkout as a source build without querying npm', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ncode-source-build-'));
    const resolveLatestPackageVersion = vi.fn(async () => '9.9.9');
    try {
      const distDir = path.join(root, 'dist');
      mkdirSync(distDir, { recursive: true });
      const entryFile = path.join(distDir, 'cli.js');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(distDir, 'package.json'),
        JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.3', private: true }),
      );
      const application = new McodeUpdateApplication(
        { currentVersion: '0.5.3', entryFile },
        { resolveLatestPackageVersion },
      );

      await expect(application.inspect()).resolves.toEqual({ kind: 'source-build' });
      expect(resolveLatestPackageVersion).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('inspects and updates a published @niwa-labs/ncode global npm install', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ncode-npm-global-'));
    try {
      const packageDir = path.join(root, 'lib', 'node_modules', '@niwa-labs', 'ncode');
      mkdirSync(packageDir, { recursive: true });
      const entryFile = path.join(packageDir, 'cli.js');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.3', bin: { ncode: 'cli.js' } }),
      );
      const resolveLatestPackageVersion = vi.fn(async () => '0.5.4');
      const runPackageManager = vi.fn(async () => {
        writeFileSync(
          path.join(packageDir, 'package.json'),
          JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.4', bin: { ncode: 'cli.js' } }),
        );
      });
      const application = new McodeUpdateApplication(
        { currentVersion: '0.5.3', entryFile, platform: 'darwin' },
        { resolveLatestPackageVersion, runPackageManager },
      );

      const plan = await application.inspect();
      expect(plan).toEqual({
        kind: 'package-manager',
        source: 'npm-global',
        currentVersion: '0.5.3',
        latestVersion: '0.5.4',
        packageTag: 'latest',
        command: {
          executable: 'npm',
          args: [
            'install',
            '--global',
            '@niwa-labs/ncode@0.5.4',
            '--ignore-scripts=false',
            '--include=optional',
            '--allow-scripts=@niwa-labs/ncode,better-sqlite3',
            '--registry',
            'https://registry.npmjs.org/',
          ],
          display:
            'npm install --global @niwa-labs/ncode@0.5.4 --ignore-scripts=false --include=optional ' +
            '--allow-scripts=@niwa-labs/ncode,better-sqlite3 --registry https://registry.npmjs.org/',
        },
      });
      await expect(application.apply(plan)).resolves.toMatchObject({
        applied: true,
        message: 'NCode 0.5.4 was installed through npm. Restart NCode to use the installed version.',
      });
      expect(runPackageManager).toHaveBeenCalledWith(plan.command, {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aborts a global update before running npm when free disk space is below the threshold', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const onPhase = vi.fn();
    const application = createApplication({
      detectInstallSource: async () => 'npm-global',
      resolveLatestPackageVersion: async () => '1.2.4',
      runPackageManager,
      readAvailableDiskSpaceBytes: () => 128 * 1024 * 1024,
    });

    const plan = await application.inspect();

    await expect(application.apply(plan, { onPhase })).rejects.toThrow(
      /Not enough free disk space to update NCode \(128 MB available at .+; at least 200 MB required\)\. The existing installation was not modified\./,
    );
    expect(runPackageManager).not.toHaveBeenCalled();
    expect(onPhase).not.toHaveBeenCalled();
  });

  it('allows an update when free disk space meets the threshold', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const application = createApplication({
      detectInstallSource: async () => 'npm-global',
      resolveLatestPackageVersion: async () => '1.2.4',
      runPackageManager,
      readAvailableDiskSpaceBytes: () => NCODE_UPDATE_MIN_FREE_DISK_BYTES,
    });

    const plan = await application.inspect();

    await expect(application.apply(plan)).resolves.toMatchObject({ applied: true });
    expect(runPackageManager).toHaveBeenCalledOnce();
  });

  it('aborts an npm-prefix update before acquiring its lock when free disk space is low', async () => {
    const acquirePrefixUpdateLock = vi.fn(() => vi.fn());
    const runPackageManager = vi.fn(async () => undefined);
    const application = createApplication(
      {
        detectInstallSource: async () => 'npm-prefix',
        resolveLatestPackageVersion: async () => '1.2.4',
        acquirePrefixUpdateLock,
        runPackageManager,
        readAvailableDiskSpaceBytes: () => 100 * 1024 * 1024,
      },
      {
        packageName: '@minimax-ai/code',
        prefixInstall: {
          executable: '/opt/minimax/runtime/node/bin/npm',
          packageName: '@minimax-ai/code',
          prefix: '/opt/minimax',
          registry: 'https://registry.npmjs.org/',
        },
      },
    );

    const plan = await application.inspect();

    await expect(application.apply(plan)).rejects.toThrow(
      /Not enough free disk space to update NCode \(100 MB available at \/opt\/minimax; at least 200 MB required\)/,
    );
    expect(acquirePrefixUpdateLock).not.toHaveBeenCalled();
    expect(runPackageManager).not.toHaveBeenCalled();
  });

  it('proceeds with the update when free disk space cannot be queried', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const application = createApplication({
      detectInstallSource: async () => 'npm-global',
      resolveLatestPackageVersion: async () => '1.2.4',
      runPackageManager,
      readAvailableDiskSpaceBytes: () => {
        throw new Error('ENOTSUP');
      },
    });

    const plan = await application.inspect();

    await expect(application.apply(plan)).resolves.toMatchObject({ applied: true });
    expect(runPackageManager).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'win32')(
    'warns and prints a reinstall command when npm fails mid-install and removes the live binary',
    async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'ncode-npm-enospc-'));
      try {
        const packageDir = path.join(root, 'lib', 'node_modules', '@niwa-labs', 'ncode');
        const binDir = path.join(root, 'bin');
        mkdirSync(packageDir, { recursive: true });
        mkdirSync(binDir, { recursive: true });
        writeFileSync(path.join(packageDir, 'cli.js'), '');
        writeFileSync(
          path.join(packageDir, 'package.json'),
          JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.6', bin: { ncode: 'cli.js' } }),
        );
        const binEntry = path.join(binDir, 'ncode');
        symlinkSync('../lib/node_modules/@niwa-labs/ncode/cli.js', binEntry);

        const application = new McodeUpdateApplication(
          { currentVersion: '0.5.6', entryFile: binEntry, platform: 'darwin' },
          {
            resolveLatestPackageVersion: async () => '0.5.7',
            readAvailableDiskSpaceBytes: () => NCODE_UPDATE_MIN_FREE_DISK_BYTES * 2,
            runPackageManager: async () => {
              // Simulate npm retiring the bin symlink before failing with ENOSPC.
              rmSync(binEntry);
              throw new Error('npm failed (exit 1): TAR_ENTRY_ERROR ENOSPC: no space left on device, write');
            },
          },
        );

        const plan = await application.inspect();
        await expect(application.apply(plan)).rejects.toThrow(
          new RegExp(
            'ENOSPC: no space left on device.*' +
              'Warning: npm failed mid-install and the previous NCode installation is no longer available on disk\\..*' +
              'Free up disk space, then reinstall the previous version with:.*' +
              'npm install --global @niwa-labs/ncode@0\\.5\\.6',
            's',
          ),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('warns about partial overwrite when npm fails after changing the on-disk package manifest', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ncode-npm-partial-'));
    try {
      const packageDir = path.join(root, 'lib', 'node_modules', '@niwa-labs', 'ncode');
      mkdirSync(packageDir, { recursive: true });
      const entryFile = path.join(packageDir, 'cli.js');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.6', bin: { ncode: 'cli.js' } }),
      );

      const application = new McodeUpdateApplication(
        { currentVersion: '0.5.6', entryFile, platform: 'darwin' },
        {
          resolveLatestPackageVersion: async () => '0.5.7',
          readAvailableDiskSpaceBytes: () => NCODE_UPDATE_MIN_FREE_DISK_BYTES * 2,
          runPackageManager: async () => {
            writeFileSync(
              path.join(packageDir, 'package.json'),
              JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.7', bin: { ncode: 'cli.js' } }),
            );
            throw new Error('npm failed (exit 1): postinstall script failed');
          },
        },
      );

      const plan = await application.inspect();
      await expect(application.apply(plan)).rejects.toThrow(
        new RegExp(
          'postinstall script failed.*' +
            'left NCode in a partially updated state \\(found 0\\.5\\.7 on disk instead of 0\\.5\\.6\\)\\..*' +
            'Reinstall the previous version with:.*' +
            'npm install --global @niwa-labs/ncode@0\\.5\\.6',
          's',
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rethrows the original package-manager error unchanged when the existing installation stays intact', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ncode-npm-intact-'));
    try {
      const packageDir = path.join(root, 'lib', 'node_modules', '@niwa-labs', 'ncode');
      mkdirSync(packageDir, { recursive: true });
      const entryFile = path.join(packageDir, 'cli.js');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageDir, 'package.json'),
        JSON.stringify({ name: '@niwa-labs/ncode', version: '0.5.6', bin: { ncode: 'cli.js' } }),
      );

      const networkError = new Error('npm failed (exit 1): ETIMEDOUT registry unreachable');
      const application = new McodeUpdateApplication(
        { currentVersion: '0.5.6', entryFile, platform: 'darwin' },
        {
          resolveLatestPackageVersion: async () => '0.5.7',
          readAvailableDiskSpaceBytes: () => NCODE_UPDATE_MIN_FREE_DISK_BYTES * 2,
          runPackageManager: async () => {
            throw networkError;
          },
        },
      );

      const plan = await application.inspect();
      await expect(application.apply(plan)).rejects.toBe(networkError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('MCode update install-source commands', () => {
  it.each([
    ['/opt/homebrew/lib/node_modules/@niwa-labs/ncode', 'npm-global'],
    ['C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@niwa-labs\\ncode', 'npm-global'],
    ['/Users/demo/.local/share/pnpm/global/5/node_modules/@niwa-labs/ncode', 'pnpm-global'],
    [
      '/Users/demo/.local/share/pnpm/global/5/.pnpm/@niwa-labs+ncode@0.5.3/node_modules/@niwa-labs/ncode',
      'pnpm-global',
    ],
    ['/Users/demo/.config/yarn/global/node_modules/@niwa-labs/ncode', 'yarn-global'],
    ['/Users/demo/.bun/install/global/node_modules/@niwa-labs/ncode', 'bun-global'],
    ['/opt/homebrew/lib/node_modules/@minimax-ai/code', 'npm-global'],
    ['C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@minimax\\code', 'npm-global'],
    ['/usr/local/lib/node_modules/@minimax-ai/code', 'npm-global'],
    ['/Users/demo/.local/share/pnpm/global/5/node_modules/@minimax-ai/code', 'pnpm-global'],
    [
      '/Users/demo/Library/pnpm/global/v11/10c0afe5/node_modules/@minimax-ai/code',
      'pnpm-global',
    ],
    [
      'C:\\Users\\demo\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@minimax\\code',
      'pnpm-global',
    ],
    [
      'C:\\Users\\demo\\AppData\\Local\\pnpm\\global\\v11\\10c0afe5\\node_modules\\@minimax-ai\\code',
      'pnpm-global',
    ],
    ['/Users/demo/.config/yarn/global/node_modules/@minimax-ai/code', 'yarn-global'],
    [
      'C:\\Users\\demo\\.config\\yarn\\global\\node_modules\\@minimax\\code',
      'yarn-global',
    ],
    ['/Users/demo/.bun/install/global/node_modules/@minimax-ai/code', 'bun-global'],
    [
      'C:\\Users\\demo\\.bun\\install\\global\\node_modules\\@minimax\\code',
      'bun-global',
    ],
  ] as const)('classifies %s as %s', (packageRoot, expected) => {
    expect(classifyMcodeInstallPath(packageRoot)).toBe(expected);
  });

  it('uses Windows command shims for the Windows-aware process launcher', () => {
    expect(buildMcodePackageManagerCommand('npm-global', '1.2.4', 'win32')).toEqual({
      executable: 'npm.cmd',
      args: [
        'install',
        '--global',
        '@niwa-labs/ncode@1.2.4',
        '--ignore-scripts=false',
        '--include=optional',
        '--allow-scripts=@niwa-labs/ncode,better-sqlite3',
        '--registry',
        'https://registry.npmjs.org/',
      ],
      display:
        'npm install --global @niwa-labs/ncode@1.2.4 --ignore-scripts=false --include=optional ' +
        '--allow-scripts=@niwa-labs/ncode,better-sqlite3 --registry https://registry.npmjs.org/',
    });
    expect(buildMcodePackageManagerCommand('bun-global', '1.2.4', 'win32')).toEqual({
      executable: 'bun.exe',
      args: [
        'add',
        '--global',
        '@niwa-labs/ncode@1.2.4',
        '--registry',
        'https://registry.npmjs.org/',
      ],
      display:
        'bun add --global @niwa-labs/ncode@1.2.4 --registry https://registry.npmjs.org/',
    });
  });

  it('uses the installer-owned npm executable, prefix, package, and registry', () => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');
    const command = buildMcodePackageManagerCommand(
      'npm-prefix',
      '1.2.4',
      'linux',
      distribution,
      {
        executable: '/opt/minimax/runtime/node/bin/npm',
        packageName: '@minimax-ai/code',
        prefix: '/opt/minimax',
        registry: 'https://registry.npmjs.org/',
      },
    );

    expect(command).toEqual({
      executable: '/opt/minimax/runtime/node/bin/npm',
      args: [
        'install',
        '--global',
        '--prefix',
        '/opt/minimax',
        '@minimax-ai/code@1.2.4',
        '--ignore-scripts=false',
        '--include=optional',
        '--allow-scripts=@minimax-ai/code,better-sqlite3',
        '--registry',
        'https://registry.npmjs.org/',
      ],
      display:
        '/opt/minimax/runtime/node/bin/npm install --global --prefix /opt/minimax ' +
        '@minimax-ai/code@1.2.4 --ignore-scripts=false --include=optional --allow-scripts=@minimax-ai/code,better-sqlite3 --registry https://registry.npmjs.org/',
    });
  });

  it('keeps the explicit public mirror for installer-owned updates', () => {
    const distribution = resolveMcodeNpmDistribution(
      '@minimax-ai/code',
      'https://registry.npmmirror.com',
    );
    const command = buildMcodePackageManagerCommand(
      'npm-prefix',
      '1.2.4',
      'linux',
      distribution,
      {
        executable: '/opt/minimax/runtime/node/bin/npm',
        packageName: '@minimax-ai/code',
        prefix: '/opt/minimax',
        registry: 'https://registry.npmmirror.com/',
      },
    );

    expect(command.args).toEqual([
      'install',
      '--global',
      '--prefix',
      '/opt/minimax',
      '@minimax-ai/code@1.2.4',
      '--ignore-scripts=false',
      '--include=optional',
      '--allow-scripts=@minimax-ai/code,better-sqlite3',
      '--registry',
      'https://registry.npmmirror.com/',
    ]);
    expect(() =>
      resolveMcodeNpmDistribution('@minimax-ai/code', 'https://registry.example.com/'),
    ).toThrow('Unsupported NCode npm registry');
  });

  it('uses the active package manifest entry when argv points at the npm bin shim', async () => {
    const runPackageManager = vi.fn(async () => undefined);
    const activateVersionedPrefix = vi.fn(() => '/opt/minimax/releases/1.2.4');
    const releasePrefixUpdateLock = vi.fn();
    const application = createApplication(
      {
        detectInstallSource: async () => 'npm-prefix',
        resolveLatestPackageVersion: async () => '1.2.4',
        runPackageManager,
        createVersionedPrefixStaging: () => '/opt/minimax/releases/.staging-1.2.4',
        prepareVersionedPrefixStaging: vi.fn(),
        readPrefixPackageMetadata: (prefix, packageName) => ({
          packageRoot: `${prefix}/lib/node_modules/${packageName}`,
          version: '1.2.4',
          binEntry: 'dist/index.js',
          mcodeToolsBinEntry: 'mcode-tools.js',
        }),
        validatePrefixPackage: vi.fn(async () => undefined),
        activateVersionedPrefix,
        acquirePrefixUpdateLock: () => releasePrefixUpdateLock,
      },
      {
        entryFile: '/opt/minimax/bin/mcode',
        packageName: '@minimax-ai/code',
        prefixInstall: {
          executable: '/opt/minimax/runtime/node/bin/npm',
          packageName: '@minimax-ai/code',
          prefix: '/opt/minimax',
          registry: 'https://registry.npmjs.org/',
        },
      },
    );

    const plan = await application.inspect();
    await expect(application.apply(plan)).resolves.toEqual({
      applied: true,
      restartRequired: false,
      message:
        'NCode 1.2.4 is installed. New NCode sessions will use it; running sessions can continue normally.',
    });
    expect(activateVersionedPrefix).toHaveBeenCalledWith({
      stagingPrefix: '/opt/minimax/releases/.staging-1.2.4',
      activePrefix: '/opt/minimax',
      packageName: '@minimax-ai/code',
      expectedVersion: '1.2.4',
      runtimeExecutable: stableHomebrewNodeToolchainPath(process.execPath),
      npmExecutable: '/opt/minimax/runtime/node/bin/npm',
      registry: 'https://registry.npmjs.org/',
    });
    expect(releasePrefixUpdateLock).toHaveBeenCalledOnce();
  });

  it('reports malformed pending metadata instead of treating it as a staged update', async () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-malformed-pending-'));
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai/code');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    const pendingFile = path.join(prefix, '.mcode-update-pending.json');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3' }),
      );
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({ updateOwner: 'npm-prefix', prefix }),
      );
      writeFileSync(pendingFile, '{}');

      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.3',
          entryFile,
          environment: {},
          prefixInstall: {
            executable: path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm'),
            packageName: '@minimax-ai/code',
            prefix,
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
          resolveLatestPackageVersion: async () => '1.2.4',
        },
      );

      await expect(application.inspect()).rejects.toThrow(
        `NCode pending update metadata is invalid at ${pendingFile}.`,
      );
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('rejects a pending journal owned by a different active prefix', async () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-foreign-pending-'));
    const foreignPrefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-foreign-owner-'));
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai/code');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    const pendingFile = path.join(prefix, '.mcode-update-pending.json');
    const foreignStaging = path.join(path.dirname(foreignPrefix), '.foreign-staging');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3' }),
      );
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({ updateOwner: 'npm-prefix', prefix }),
      );
      writeFileSync(
        pendingFile,
        JSON.stringify({
          schemaVersion: 1,
          stagingPrefix: foreignStaging,
          activePrefix: foreignPrefix,
          activeModulesRoot: resolveMcodePrefixModulesRoot(foreignPrefix, process.platform),
          stagedModulesRoot: resolveMcodePrefixModulesRoot(foreignStaging, process.platform),
          backupModulesRoot: `${resolveMcodePrefixModulesRoot(foreignPrefix, process.platform)}.mcode-update-backup`,
          packageName: '@minimax-ai/code',
          expectedVersion: '1.2.4',
          launchers: resolveMcodePrefixLauncherPairs(foreignPrefix, foreignStaging, process.platform),
        }),
      );

      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.3',
          entryFile,
          environment: {},
          prefixInstall: {
            executable: path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm'),
            packageName: '@minimax-ai/code',
            prefix,
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
          resolveLatestPackageVersion: async () => '1.2.4',
        },
      );

      await expect(application.inspect()).rejects.toThrow(
        `NCode pending update file is outside its active prefix: ${pendingFile}`,
      );
    } finally {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(foreignPrefix, { recursive: true, force: true });
      rmSync(foreignStaging, { recursive: true, force: true });
    }
  });

  it('resumes a valid staged update without checking for a newer registry version', async () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-valid-pending-'));
    const stagingPrefix = path.join(path.dirname(prefix), `.${path.basename(prefix)}.staging`);
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai/code');
    const stagedPackageRoot = path.join(resolveMcodePrefixModulesRoot(stagingPrefix), '@minimax-ai/code');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      mkdirSync(path.join(stagedPackageRoot, 'dist'), { recursive: true });
      mkdirSync(path.join(prefix, 'bin'), { recursive: true });
      mkdirSync(path.join(stagingPrefix, 'bin'), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3', bin: { mcode: 'dist/index.js' } }),
      );
      writeFileSync(
        path.join(stagedPackageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.4', bin: { mcode: 'dist/index.js' } }),
      );
      writeFileSync(path.join(prefix, process.platform === 'win32' ? 'mcode' : 'bin/mcode'), '1.2.3');
      writeFileSync(path.join(stagingPrefix, process.platform === 'win32' ? 'mcode' : 'bin/mcode'), '1.2.4');
      for (const pair of resolveMcodePrefixLauncherPairs(prefix, stagingPrefix)) {
        mkdirSync(path.dirname(pair.activePath), { recursive: true });
        mkdirSync(path.dirname(pair.stagedPath), { recursive: true });
        writeFileSync(pair.activePath, '1.2.3');
        writeFileSync(pair.stagedPath, '1.2.4');
      }
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({ updateOwner: 'npm-prefix', prefix }),
      );
      const activeModulesRoot = resolveMcodePrefixModulesRoot(prefix, process.platform);
      writeMcodePrefixUpdatePending({
        stagingPrefix,
        activePrefix: prefix,
        activeModulesRoot,
        stagedModulesRoot: resolveMcodePrefixModulesRoot(stagingPrefix, process.platform),
        backupModulesRoot: `${activeModulesRoot}.mcode-update-backup`,
        packageName: '@minimax-ai/code',
        expectedVersion: '1.2.4',
        launchers: resolveMcodePrefixLauncherPairs(prefix, stagingPrefix, process.platform),
      });

      const resolveLatestPackageVersion = vi.fn(async () => '1.2.5');
      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.3',
          entryFile,
          environment: {},
          platform: process.platform,
          prefixInstall: {
            executable: path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm'),
            packageName: '@minimax-ai/code',
            prefix,
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
          resolveLatestPackageVersion,
        },
      );

      const plan = await application.inspect();

      expect(resolveLatestPackageVersion).not.toHaveBeenCalled();
      await expect(application.apply(plan)).resolves.toEqual({
        applied: false,
        restartRequired: true,
        message: 'NCode 1.2.4 is already staged. It will activate after this process exits.',
      });
    } finally {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(stagingPrefix, { recursive: true, force: true });
    }
  });

  it('rejects a pending update whose staged package and launchers are missing', async () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-missing-staging-'));
    const stagingPrefix = path.join(path.dirname(prefix), `.${path.basename(prefix)}.missing`);
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai/code');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      mkdirSync(path.join(prefix, 'bin'), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3', bin: { mcode: 'dist/index.js' } }),
      );
      writeFileSync(path.join(prefix, process.platform === 'win32' ? 'mcode' : 'bin/mcode'), '1.2.3');
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({ updateOwner: 'npm-prefix', prefix }),
      );
      const activeModulesRoot = resolveMcodePrefixModulesRoot(prefix, process.platform);
      const pendingFile = writeMcodePrefixUpdatePending({
        stagingPrefix,
        activePrefix: prefix,
        activeModulesRoot,
        stagedModulesRoot: resolveMcodePrefixModulesRoot(stagingPrefix, process.platform),
        backupModulesRoot: `${activeModulesRoot}.mcode-update-backup`,
        packageName: '@minimax-ai/code',
        expectedVersion: '1.2.4',
        launchers: resolveMcodePrefixLauncherPairs(prefix, stagingPrefix, process.platform),
      });

      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.3',
          entryFile,
          environment: {},
          platform: process.platform,
          prefixInstall: {
            executable: path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm'),
            packageName: '@minimax-ai/code',
            prefix,
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
          resolveLatestPackageVersion: async () => '1.2.4',
        },
      );

      await expect(application.inspect()).rejects.toThrow(
        `NCode pending update artifacts are incomplete at ${pendingFile}.`,
      );
    } finally {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(stagingPrefix, { recursive: true, force: true });
    }
  });

  it('finishes cleanup when the staged version is already active', async () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-pending-cleanup-'));
    const stagingPrefix = path.join(path.dirname(prefix), `.${path.basename(prefix)}.activated`);
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai/code');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      mkdirSync(path.join(prefix, 'bin'), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.4', bin: { mcode: 'dist/index.js' } }),
      );
      writeFileSync(path.join(prefix, process.platform === 'win32' ? 'mcode' : 'bin/mcode'), '1.2.4');
      for (const pair of resolveMcodePrefixLauncherPairs(prefix, stagingPrefix)) {
        mkdirSync(path.dirname(pair.activePath), { recursive: true });
        writeFileSync(pair.activePath, '1.2.4');
      }
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({ updateOwner: 'npm-prefix', prefix }),
      );
      const activeModulesRoot = resolveMcodePrefixModulesRoot(prefix, process.platform);
      writeMcodePrefixUpdatePending({
        stagingPrefix,
        activePrefix: prefix,
        activeModulesRoot,
        stagedModulesRoot: resolveMcodePrefixModulesRoot(stagingPrefix, process.platform),
        backupModulesRoot: `${activeModulesRoot}.mcode-update-backup`,
        packageName: '@minimax-ai/code',
        expectedVersion: '1.2.4',
        launchers: resolveMcodePrefixLauncherPairs(prefix, stagingPrefix, process.platform),
      });

      const resolveLatestPackageVersion = vi.fn(async () => '1.2.4');
      const application = new McodeUpdateApplication(
        {
          currentVersion: '1.2.4',
          entryFile,
          environment: {},
          platform: process.platform,
          prefixInstall: {
            executable: path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm'),
            packageName: '@minimax-ai/code',
            prefix,
            registry: 'https://registry.npmjs.org/',
          },
        },
        {
          detectInstallSource: async () => 'npm-prefix',
          resolveLatestPackageVersion,
        },
      );

      const plan = await application.inspect();

      expect(plan).toMatchObject({
        kind: 'package-manager',
        source: 'npm-prefix',
        currentVersion: '1.2.4',
        latestVersion: '1.2.4',
      });
      expect(resolveLatestPackageVersion).not.toHaveBeenCalled();
      await expect(application.apply(plan)).resolves.toEqual({
        applied: false,
        restartRequired: true,
        message: 'NCode 1.2.4 is already active. Restarting will finish update cleanup.',
      });
    } finally {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(stagingPrefix, { recursive: true, force: true });
    }
  });

  it.each(['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'])(
    'recovers installer prefix ownership from the versioned receipt using %s',
    async (registry) => {
    const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-prefix-'));
    const packageRoot = path.join(
      temporaryRoot,
      ...(process.platform === 'win32' ? [] : ['lib']),
      'node_modules',
      '@minimax-ai',
      'code',
    );
    const npmExecutable = path.join(temporaryRoot, 'runtime', 'node', ...(process.platform === 'win32' ? ['npm.cmd'] : ['bin', 'npm']));
    const entryFile = path.join(packageRoot, 'cli.js');
    try {
      mkdirSync(packageRoot, { recursive: true });
      mkdirSync(path.dirname(npmExecutable), { recursive: true });
      writeFileSync(npmExecutable, '');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3' }),
      );
      writeFileSync(
        path.join(temporaryRoot, 'install.json'),
        `\uFEFF${JSON.stringify({
          schemaVersion: 1,
          product: 'minimax-code',
          updateOwner: 'npm-prefix',
          packageManager: 'npm',
          packageName: '@minimax-ai/code',
          registry,
          distTag: 'latest',
          prefix: temporaryRoot,
          npmExecutable,
        })}`,
      );

      const prefixInstall = resolveMcodeNpmPrefixInstall(entryFile, process.platform);
      expect(prefixInstall).toEqual({
        distTag: 'latest',
        executable: npmExecutable,
        packageName: '@minimax-ai/code',
        prefix: realpathSync(temporaryRoot),
        registry,
      });
      expect(resolveInstalledMcodePackageVersion(entryFile)).toBe('1.2.3');
      await expect(
        detectMcodeInstallSource({
          platform: process.platform,
          packageRoot: () => packageRoot,
          prefixInstall: () => prefixInstall,
        }),
      ).resolves.toBe('npm-prefix');
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
    },
  );

  it('resolves versioned installer ownership from a release package entry', () => {
    const prefix = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-versioned-prefix-'));
    const packageRoot = path.join(
      prefix,
      'releases/1.2.3',
      ...(process.platform === 'win32' ? [] : ['lib']),
      'node_modules/@minimax-ai/code',
    );
    const npmExecutable = path.join(prefix, process.platform === 'win32' ? 'runtime/node/npm.cmd' : 'runtime/node/bin/npm');
    const entryFile = path.join(packageRoot, 'dist/index.js');
    try {
      mkdirSync(path.dirname(entryFile), { recursive: true });
      mkdirSync(path.dirname(npmExecutable), { recursive: true });
      writeFileSync(entryFile, '');
      writeFileSync(npmExecutable, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3' }),
      );
      writeFileSync(
        path.join(prefix, 'install.json'),
        JSON.stringify({
          schemaVersion: 2,
          product: 'minimax-code',
          updateOwner: 'npm-prefix',
          packageManager: 'npm',
          packageName: '@minimax-ai/code',
          registry: 'https://registry.npmjs.org/',
          distTag: 'latest',
          prefix,
          npmExecutable,
          layoutVersion: 2,
          releasesDirectory: 'releases',
          currentFile: 'current',
        }),
      );

      expect(resolveMcodeNpmPrefixInstall(entryFile, process.platform)).toEqual({
        distTag: 'latest',
        executable: npmExecutable,
        packageName: '@minimax-ai/code',
        prefix: realpathSync(prefix),
        registry: 'https://registry.npmjs.org/',
      });
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('recovers a legacy installer prefix only from its package root and adjacent npm', () => {
    const temporaryParent = mkdtempSync(path.join(os.tmpdir(), 'mcode-update-legacy-'));
    const prefix = path.join(temporaryParent, '.minimax-code');
    const packageRoot = path.join(resolveMcodePrefixModulesRoot(prefix), '@minimax-ai', 'code');
    const nodeExecutable = path.join(prefix, 'runtime', 'node', ...(process.platform === 'win32' ? ['node.exe'] : ['bin', 'node']));
    const npmExecutable = path.join(prefix, 'runtime', 'node', ...(process.platform === 'win32' ? ['npm.cmd'] : ['bin', 'npm']));
    const entryFile = path.join(packageRoot, 'cli.js');
    try {
      mkdirSync(packageRoot, { recursive: true });
      mkdirSync(path.dirname(nodeExecutable), { recursive: true });
      writeFileSync(nodeExecutable, '');
      writeFileSync(npmExecutable, '');
      writeFileSync(entryFile, '');
      writeFileSync(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@minimax-ai/code', version: '1.2.3' }),
      );

      expect(resolveMcodeNpmPrefixInstall(entryFile, process.platform, nodeExecutable)).toEqual({
        executable: npmExecutable,
        packageName: '@minimax-ai/code',
        prefix: realpathSync(prefix),
        registry: 'https://registry.npmjs.org/',
      });
    } finally {
      rmSync(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each([
    ['npm-global', 'npm install --global'],
    ['pnpm-global', 'pnpm add --global'],
    ['yarn-global', 'yarn global add'],
    ['bun-global', 'bun add --global'],
  ] as const)('pins %s updates to the public npm registry', (source, prefix) => {
    const command = buildMcodePackageManagerCommand(source, '1.2.4', 'linux');
    const scriptOptions =
      source === 'npm-global'
        ? ' --ignore-scripts=false --include=optional --allow-scripts=@niwa-labs/ncode,better-sqlite3'
        : '';

    expect(command.args.slice(-2)).toEqual([
      '--registry',
      'https://registry.npmjs.org/',
    ]);
    expect(command.display).toBe(
      `${prefix} @niwa-labs/ncode@1.2.4${scriptOptions} --registry https://registry.npmjs.org/`,
    );
  });

  it('resolves the target version from the public npm registry with npm shipped by Node', async () => {
    const run = vi.fn(async () => '"1.2.4"');

    await expect(
      resolveLatestMcodeRegistryVersion('test', { platform: 'linux', run }),
    ).resolves.toBe('1.2.4');
    expect(run).toHaveBeenCalledWith('npm', [
      'view',
      '@niwa-labs/ncode@test',
      'version',
      '--json',
      '--registry',
      'https://registry.npmjs.org/',
      '--fetch-timeout',
      '30000',
    ]);
  });

  it('uses installer-owned npm for a prefix installation registry lookup', async () => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');
    const run = vi.fn(async () => '"1.2.4"');

    await expect(
      resolveLatestMcodeRegistryVersion('latest', {
        platform: 'linux',
        run,
        distribution,
        npmExecutable: '/opt/minimax/runtime/node/bin/npm',
      }),
    ).resolves.toBe('1.2.4');
    expect(run).toHaveBeenCalledWith('/opt/minimax/runtime/node/bin/npm', [
      'view',
      '@minimax-ai/code@latest',
      'version',
      '--json',
      '--registry',
      'https://registry.npmjs.org/',
      '--fetch-timeout',
      '30000',
    ]);
  });

  it('accepts npm registry metadata returned as a single-item JSON array', async () => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');

    await expect(
      resolveLatestMcodeRegistryVersion('latest', {
        platform: 'linux',
        run: async () => '["1.2.4"]',
        distribution,
      }),
    ).resolves.toBe('1.2.4');
  });

  it('keeps public package lookup and installation on the official npm registry', async () => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');
    const run = vi.fn(async () => '"1.2.4"');

    expect(distribution).toEqual({
      packageName: '@minimax-ai/code',
      registry: 'https://registry.npmjs.org/',
    });
    await expect(
      resolveLatestMcodeRegistryVersion('latest', {
        platform: 'linux',
        run,
        distribution,
      }),
    ).resolves.toBe('1.2.4');
    expect(run).toHaveBeenCalledWith('npm', [
      'view',
      '@minimax-ai/code@latest',
      'version',
      '--json',
      '--registry',
      'https://registry.npmjs.org/',
      '--fetch-timeout',
      '30000',
    ]);
    expect(
      buildMcodePackageManagerCommand('npm-global', '1.2.4', 'linux', distribution),
    ).toMatchObject({
      args: [
        'install',
        '--global',
        '@minimax-ai/code@1.2.4',
        '--ignore-scripts=false',
        '--include=optional',
        '--allow-scripts=@minimax-ai/code,better-sqlite3',
        '--registry',
        'https://registry.npmjs.org/',
      ],
    });
  });

  it('does not fall back to the internal registry when the public package is absent', async () => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');
    const run = vi.fn(async () => {
      throw new Error('E404 Not Found');
    });

    await expect(
      resolveLatestMcodeRegistryVersion('latest', {
        platform: 'linux',
        run,
        distribution,
      }),
    ).rejects.toThrow('E404 Not Found');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['[]', /invalid latest version/u],
    ['"1.2.4-beta.1"', /stable semantic version/u],
  ])('rejects invalid public latest metadata: %s', async (metadata, error) => {
    const distribution = resolveMcodeNpmDistribution('@minimax-ai/code');

    await expect(
      resolveLatestMcodeRegistryVersion('latest', {
        platform: 'linux',
        run: async () => metadata,
        distribution,
      }),
    ).rejects.toThrow(error);
  });

  it.each([
    ['prod', 'latest'],
    ['staging', 'preview'],
    ['test', 'test'],
    [undefined, 'latest'],
  ] as const)('maps the %s build to the %s update tag', (environment, tag) => {
    expect(resolveMcodeNpmDistTag(environment)).toBe(tag);
  });

  it('keeps an explicitly embedded preview update channel independent of the backend', () => {
    expect(resolveMcodeNpmDistTag('prod', 'preview')).toBe('preview');
  });

  it.each([
    ['/usr/local/lib/node_modules/@minimax-ai/code', '/usr/local', 'linux'],
    [
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@minimax\\code',
      'C:\\Users\\demo\\AppData\\Roaming\\npm',
      'win32',
    ],
  ] as const)('recognizes npm global ownership for %s', (packageRoot, prefix, platform) => {
    expect(classifyNpmGlobalInstall(packageRoot, prefix, platform)).toBe('npm-global');
  });
});

function createApplication(
  dependencies: Partial<McodeUpdateApplicationDependencies>,
  options: {
    currentVersion?: string;
    packageTag?: 'latest' | 'test' | 'preview';
    packageName?: '@minimax-ai/code' | '@minimax-ai/code';
    prefixInstall?: {
      executable: string;
      packageName: '@minimax-ai/code' | '@minimax-ai/code';
      prefix: string;
      registry: string;
    };
  } = {},
): McodeUpdateApplication {
  return new McodeUpdateApplication(
    { currentVersion: '1.2.3', ...options },
    { readInstalledPackageVersion: () => '1.2.4', ...dependencies },
  );
}
