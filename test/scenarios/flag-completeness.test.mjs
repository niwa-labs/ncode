import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scenariosDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const cliPath = process.env.MCODE_TEST_CLI ?? path.join(repoRoot, 'dist', 'cli.js');

const SUBCOMMANDS = [
  [],
  ['exec'],
  ['exec', 'review'],
  ['acp'],
  ['daemon'],
  ['daemon', 'run'],
  ['daemon', 'status'],
  ['daemon', 'stop'],
  ['daemon', 'restart'],
  ['daemon', 'recover'],
  ['profile'],
  ['profile', 'list'],
  ['profile', 'current'],
  ['profile', 'remove'],
  ['plugin'],
  ['plugin', 'list'],
  ['plugin', 'add'],
  ['plugin', 'remove'],
  ['plugin', 'enable'],
  ['plugin', 'disable'],
  ['plugin', 'marketplace'],
  ['provider'],
  ['provider', 'list'],
  ['provider', 'add'],
  ['provider', 'remove'],
  ['provider', 'test'],
  ['provider', 'use'],
  ['provider', 'set-minimax-key'],
  ['login'],
  ['logout'],
  ['telemetry'],
  ['mcp'],
];

/**
 * Classification of every published CLI flag into:
 * - `daemonParityRequired`: must produce equivalent behavior (or tracked divergence) across daemon and `--no-daemon`.
 * - `daemonBypassIntentional`: intentionally forces embedded host or controls daemon lifecycle directly.
 * - `exempt`: help/version/IO formatting/UX-only/interactive-only options not requiring cross-daemon parity.
 */
const FLAG_CLASSIFICATION = {
  // daemonParityRequired
  '--system-prompt': 'daemonParityRequired',
  '--system-prompt-file': 'daemonParityRequired',
  '--append-system-prompt': 'daemonParityRequired',
  '--append-system-prompt-file': 'daemonParityRequired',
  '--config': 'daemonParityRequired',
  '--permission': 'daemonParityRequired',
  '--ptc': 'daemonParityRequired',
  '--no-ptc': 'daemonParityRequired',
  '--minimax-services': 'daemonParityRequired',
  '--no-minimax-services': 'daemonParityRequired',
  '--model': 'daemonParityRequired',
  '--effort': 'daemonParityRequired',
  '--advisor': 'daemonParityRequired',
  '--mode': 'daemonParityRequired',
  '--context-preset': 'daemonParityRequired',
  '--tool-output-mode': 'daemonParityRequired',
  '--structural-guards': 'daemonParityRequired',
  '--session': 'daemonParityRequired',
  '--continue': 'daemonParityRequired',
  '--profile': 'daemonParityRequired',
  '--available': 'daemonParityRequired',
  '--json': 'daemonParityRequired',
  '--use': 'daemonParityRequired',

  // daemonBypassIntentional
  '--no-daemon': 'daemonBypassIntentional',
  '--no-builtin-tools': 'daemonBypassIntentional',
  '--session-mcp-only': 'daemonBypassIntentional',
  '--data-dir': 'daemonBypassIntentional',
  '--force': 'daemonBypassIntentional',

  // exempt
  '--help': 'exempt',
  '--version': 'exempt',
  '--lane': 'exempt',
  '--tui-mode': 'exempt',
  '--bunny': 'exempt',
  '--prompt': 'exempt',
  '--compaction': 'exempt',
  '--proactive-compaction': 'exempt',
  '--advisor-mode': 'exempt',
  '--advisor-effort': 'exempt',
  '--advisor-source': 'exempt',
  '--advisor-every-steps': 'exempt',
  '--advisor-cooldown-steps': 'exempt',
  '--input': 'exempt',
  '--input-format': 'exempt',
  '--cwd': 'exempt',
  '--file': 'exempt',
  '--timeout': 'exempt',
  '--max-steps': 'exempt',
  '--output-format': 'exempt',
  '--diagnostics-dir': 'exempt',
  '--output-schema': 'exempt',
  '--output-last-message': 'exempt',
  '--region': 'exempt',
  '--no-browser': 'exempt',
  '--name': 'exempt',
  '--base-url': 'exempt',
  '--api-format': 'exempt',
  '--api-key-env': 'exempt',
  '--context-limit': 'exempt',
  '--output-limit': 'exempt',
  '--support-image': 'exempt',
  '--effort-levels': 'exempt',
  '--default-effort': 'exempt',
  '--yes': 'exempt',
  '--marketplace': 'exempt',
  '--plugin': 'exempt',
  '--project': 'exempt',
  '--client-secret': 'exempt',
};

function parseHelpFlags(helpText) {
  const flags = new Set();
  for (const line of helpText.split('\n')) {
    const match = /^\s*(?:-\w,\s*)?(--[a-z0-9][a-z0-9-]*)\b/.exec(line);
    if (match) flags.add(match[1]);
  }
  return [...flags];
}

test('flag-completeness: every published CLI flag is classified and non-exempt flags are exercised in test/scenarios/', () => {
  const discoveredFlags = new Set();
  for (const subcmd of SUBCOMMANDS) {
    const res = spawnSync(process.execPath, [cliPath, ...subcmd, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(
      res.status,
      0,
      `Failed running --help for "${subcmd.join(' ')}": ${res.stderr}`,
    );
    for (const flag of parseHelpFlags(res.stdout)) {
      discoveredFlags.add(flag);
    }
  }

  // Every discovered flag must be explicitly classified
  const unclassified = [...discoveredFlags].filter((f) => !(f in FLAG_CLASSIFICATION));
  assert.deepEqual(
    unclassified,
    [],
    `Unclassified CLI flags found in --help output: ${unclassified.join(', ')}`,
  );

  // Read all scenario test files (excluding flag-completeness.test.mjs itself)
  const scenarioFiles = fs
    .readdirSync(scenariosDir)
    .filter((name) => name.endsWith('.test.mjs') && name !== 'flag-completeness.test.mjs');
  const scenarioSources = new Map(
    scenarioFiles.map((name) => [name, fs.readFileSync(path.join(scenariosDir, name), 'utf8')]),
  );
  const allCorpusText = [...scenarioSources.values()].join('\n');

  const parityAndCloudSources =
    (scenarioSources.get('daemon-flags-parity.test.mjs') ?? '') +
    '\n' +
    (scenarioSources.get('cloud-identity-plugins.test.mjs') ?? '') +
    '\n' +
    (scenarioSources.get('session-isolation.test.mjs') ?? '') +
    '\n' +
    (scenarioSources.get('auth-broker-lifecycle.test.mjs') ?? '') +
    '\n' +
    (scenarioSources.get('custom-model-minimax-services.test.mjs') ?? '');

  const missingCoverage = [];
  for (const flag of discoveredFlags) {
    const category = FLAG_CLASSIFICATION[flag];
    if (category === 'exempt') continue;
    const bare = flag.replace(/^--/, '');
    if (!allCorpusText.includes(flag) && !allCorpusText.includes(`'${bare}'`)) {
      missingCoverage.push(`${flag} (${category})`);
    }
    if (category === 'daemonParityRequired') {
      assert.ok(
        parityAndCloudSources.includes(flag) || parityAndCloudSources.includes(`'${bare}'`),
        `daemonParityRequired flag ${flag} must be covered in daemon-flags-parity / cloud-identity-plugins / session-isolation / auth-broker-lifecycle / custom-model-minimax-services`,
      );
    }
  }

  assert.deepEqual(
    missingCoverage,
    [],
    `Non-exempt CLI flags missing from test/scenarios/*.test.mjs: ${missingCoverage.join(', ')}`,
  );
});
