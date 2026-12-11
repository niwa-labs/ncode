import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLocalSkillRegistryProvider } from '../../src/skills/registry.js';
import { initSkillService } from '../../src/skills/skill-service.js';

let fixture: string;
let dataDir: string;
let workspaceDir: string;

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), 'ncode-workspace-skill-toggle-')));
  dataDir = join(fixture, 'data');
  workspaceDir = join(fixture, 'workspace');
  await mkdir(join(workspaceDir, '.git'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

async function writeWorkspaceSkill(name: string): Promise<string> {
  const dir = join(workspaceDir, '.minimax', 'skills', name);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, 'SKILL.md');
  await writeFile(
    filePath,
    `---\nname: ${name}\ndescription: Workspace standalone skill\n---\n# ${name}\nDo workspace work.\n`,
  );
  return filePath;
}

describe('workspace standalone skill toggle fallback lookup', () => {
  it('toggles a workspace standalone skill by locationUri when workspaceDir is provided on a cold registry', async () => {
    await writeWorkspaceSkill('repo-helper');
    const config = { dataDir, provider: {} };

    // Discover locationUri with one provider, then toggle through a brand-new cold provider
    // whose cached handles do not contain the workspace root yet.
    const discovery = createLocalSkillRegistryProvider(() => config);
    const listed = await discovery.listSkills({
      agentName: 'mavis',
      workspaceDir,
    });
    const workspaceSkill = listed.skills.find((skill) => skill.name === 'repo-helper');
    expect(workspaceSkill?.locationUri).toBeTruthy();

    const coldService = initSkillService({
      configGetter: () => config,
    });
    // Without workspaceDir, the cold lookup only sees global/default roots and misses the workspace skill.
    await expect(
      coldService.setSkillEnabled(
        {
          skillName: 'repo-helper',
          locationUri: workspaceSkill!.locationUri,
        },
        false,
      ),
    ).resolves.toBeUndefined();

    // With non-empty workspaceDir, lookup falls back to workspace-scoped roots and toggles cleanly.
    await expect(
      coldService.setSkillEnabled(
        {
          skillName: 'repo-helper',
          locationUri: workspaceSkill!.locationUri,
          workspaceDir,
        },
        false,
      ),
    ).resolves.toEqual({
      ok: true,
      name: 'repo-helper',
      enabled: false,
    });

    const afterDisable = await coldService.listSkills({
      agentName: 'mavis',
      workspaceDir,
    });
    expect(afterDisable.skills.find((skill) => skill.name === 'repo-helper')?.enabled).toBe(false);

    const runtimeAfterDisable = await coldService.listRuntimeSkills({
      agentName: 'mavis',
      workspaceDir,
    });
    expect(runtimeAfterDisable.skills.find((skill) => skill.name === 'repo-helper')).toBeUndefined();

    await expect(
      coldService.setSkillEnabled(
        {
          skillName: 'repo-helper',
          locationUri: workspaceSkill!.locationUri,
          workspaceDir,
        },
        true,
      ),
    ).resolves.toEqual({
      ok: true,
      name: 'repo-helper',
      enabled: true,
    });

    const afterEnable = await coldService.listSkills({
      agentName: 'mavis',
      workspaceDir,
    });
    expect(afterEnable.skills.find((skill) => skill.name === 'repo-helper')?.enabled).toBe(true);
  });

  it('ignores fenced code comments when extracting SkillInfo.title without altering displayName', async () => {
    const fencedDir = join(workspaceDir, '.minimax', 'skills', 'code-only-skill');
    await mkdir(fencedDir, { recursive: true });
    await writeFile(
      join(fencedDir, 'SKILL.md'),
      [
        '---',
        'name: code-only-skill',
        'description: Skill whose body has only a bash comment inside a code fence.',
        '---',
        '## Usage',
        '```bash',
        '# Not a markdown title',
        'echo ok',
        '```',
      ].join('\n'),
    );

    const headingDir = join(workspaceDir, '.minimax', 'skills', 'ops-tool');
    await mkdir(headingDir, { recursive: true });
    await writeFile(
      join(headingDir, 'SKILL.md'),
      [
        '---',
        'name: ops-tool',
        'description: Skill with a real heading after a code fence.',
        '---',
        '```sh',
        '# Fenced shell comment',
        '```',
        '# Operations Toolkit',
      ].join('\n'),
    );

    const provider = createLocalSkillRegistryProvider(() => ({ dataDir, provider: {} }));
    const runtime = await provider.listRuntimeSkills({ agentName: 'mavis', workspaceDir });
    const fenced = runtime.skills.find((skill) => skill.name === 'code-only-skill');
    const headed = runtime.skills.find((skill) => skill.name === 'ops-tool');

    expect(fenced?.title).toBeUndefined();
    expect(fenced?.displayName).toBeUndefined();
    expect(headed?.title).toBe('Operations Toolkit');
    expect(headed?.displayName).toBeUndefined();
  });
});
