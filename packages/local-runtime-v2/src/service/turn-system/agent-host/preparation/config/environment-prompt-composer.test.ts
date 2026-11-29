import { describe, expect, it } from 'vitest';

import { ENVIRONMENT_RULES } from '../prompt-blocks.js';
import { environmentContextBlock } from './environment-prompt-composer.js';

function environmentBlock(dataDir: string): string {
  return environmentContextBlock({
    config: { dataDir } as never,
    workspaceDir: '/synthetic/workspace',
    environment: undefined,
    modelId: 'synthetic-model',
    isGitRepository: false,
  });
}

describe('environmentContextBlock', () => {
  it('names the data directory the rules refer to as activeDataDir', () => {
    expect(environmentBlock('/synthetic/data')).toContain('- activeDataDir: /synthetic/data\n');
  });

  it('tells the agent to leave the runtime state under activeDataDir alone', () => {
    // Port of the MiniMax Code 0.7.8 prompt rule; the refusal it warns about
    // is decided by `protectedServiceWrite`.
    const rule =
      "Never write, move, or delete Ncode's own state under activeDataDir (its SQLite databases, auth/, background-tasks/, and session data under v2/): the running app depends on it. Reading it is fine.";
    expect(ENVIRONMENT_RULES.split('\n')).toContain(rule);
    expect(environmentBlock('/synthetic/data')).toContain(rule);
  });
});
