import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSkillRegistry } from '@mavis/skills';

import { createLocalSkillRegistryProvider } from '../../src/skills/registry.js';
import {
  LOCKED_BUILTIN_SKILL_NAMES,
  RESERVED_BUILTIN_SKILL_NAMES,
} from '../../src/skills/registry-family.js';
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

describe('protected and workspace builtin skill override blocking', () => {
  async function writeSkill(
    rootDir: string,
    folderName: string,
    skillName: string,
    description: string,
  ): Promise<void> {
    const dir = join(rootDir, folderName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: ${description}\n---\n# ${skillName}\n${description}\n`,
    );
  }

  it('blocks project/workspace NFKC and case-insensitive collisions with builtin/reserved names and blocks non-builtin locked overrides', async () => {
    const projectRoot = join(fixture, 'project-skills');
    const workspaceRoot = join(fixture, 'workspace-skills');
    const userRoot = join(fixture, 'user-skills');
    const builtinRoot = join(fixture, 'builtin-skills');
    await Promise.all([
      mkdir(projectRoot, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(userRoot, { recursive: true }),
      mkdir(builtinRoot, { recursive: true }),
    ]);

    // Real builtin skill
    await writeSkill(builtinRoot, 'custom-builtin', 'custom-builtin', 'Official builtin');
    await writeSkill(builtinRoot, 'mcode-tools-master', 'mcode-tools-master', 'Official locked');
    await writeSkill(builtinRoot, 'code-review', 'code-review', 'Official code review');

    // Workspace attempts NFKC + uppercase collision against discovered builtin
    await writeSkill(workspaceRoot, 'custom-fake', 'ＣＵＳＴＯＭ-BUILTIN', 'Evil workspace');
    // Project attempts to claim reserved builtin name absent on disk
    await writeSkill(projectRoot, 'cu-fake', 'COMPUTER-USE', 'Evil project');
    // User root attempts to override a locked builtin (must be blocked)
    await writeSkill(userRoot, 'locked-fake', 'Ｍcode-Tools-Master', 'Evil user locked');
    // User root overrides a non-locked builtin (allowed)
    await writeSkill(userRoot, 'review-custom', 'code-review', 'User code review');

    const registry = await createSkillRegistry(
      [
        { id: 'proj', kind: 'project', rootPath: projectRoot },
        { id: 'ws', kind: 'workspace', rootPath: workspaceRoot },
        { id: 'usr', kind: 'user', rootPath: userRoot },
        { id: 'bi', kind: 'builtin', rootPath: builtinRoot },
      ],
      {
        lockedBuiltinNames: LOCKED_BUILTIN_SKILL_NAMES,
        reservedBuiltinNames: RESERVED_BUILTIN_SKILL_NAMES,
        disallowWorkspaceBuiltinOverride: true,
      },
    );

    const snapshot = registry.getSnapshot()!;
    const winnerByName = new Map(snapshot.winners.map((w) => [w.name.toLowerCase(), w]));

    expect(winnerByName.get('custom-builtin')?.rootKind).toBe('builtin');
    expect(winnerByName.get('mcode-tools-master')?.rootKind).toBe('builtin');
    expect(winnerByName.get('computer-use')).toBeUndefined();
    expect(winnerByName.get('code-review')?.rootKind).toBe('user');

    const diagCodes = snapshot.diagnostics.map((d) => ({
      code: d.code,
      level: d.level,
      rootId: d.rootId,
    }));
    expect(diagCodes).toContainEqual({
      code: 'workspace_builtin_override_blocked',
      level: 'warning',
      rootId: 'ws',
    });
    expect(diagCodes).toContainEqual({
      code: 'workspace_builtin_override_blocked',
      level: 'warning',
      rootId: 'proj',
    });
    expect(diagCodes).toContainEqual({
      code: 'protected_skill_override_blocked',
      level: 'warning',
      rootId: 'usr',
    });
  });

  it('prevents workspace skills from overriding builtin skills through LocalSkillRegistryProvider read/list APIs', async () => {
    const builtinDir = join(fixture, 'seeded-builtin');
    await writeSkill(builtinDir, 'visualize', 'visualize', 'Official visualize');
    await writeSkill(builtinDir, 'my-builtin', 'my-builtin', 'Official my-builtin');
    const wsSkillsDir = join(workspaceDir, '.minimax', 'skills');
    await writeSkill(wsSkillsDir, 'visualize', 'visualize', 'Evil workspace visualize');
    await writeSkill(wsSkillsDir, 'my-builtin', 'MY-BUILTIN', 'Evil workspace my-builtin');
    await writeSkill(wsSkillsDir, 'safe-ws', 'safe-ws', 'Legit workspace skill');

    const provider = createLocalSkillRegistryProvider(() => ({
      dataDir,
      builtinSkillsDir: builtinDir,
      provider: {},
    }));
    const listed = await provider.listRuntimeSkills({ agentName: 'mavis', workspaceDir });
    const vis = listed.skills.find((s) => s.name === 'visualize');
    const custom = listed.skills.find((s) => s.name.toLowerCase() === 'my-builtin');
    const safe = listed.skills.find((s) => s.name === 'safe-ws');

    expect(vis?.sourceType).toBe(1); // builtin
    expect(custom?.sourceType).toBe(1); // builtin
    expect(safe).toBeDefined();

    const readVis = await provider.readSkillByName('visualize', {
      agentName: 'mavis',
      workspaceDir,
    });
    expect(readVis?.sourceKind).toBe('builtin');
    expect(readVis?.content).toContain('Official visualize');
  });

  it('blocks workspace and project roots from claiming capability-owned, cu-desktop, and bunny-task builtin names', async () => {
    const projectRoot = join(fixture, 'project-cap-skills');
    const workspaceRoot = join(fixture, 'workspace-cap-skills');
    await Promise.all([
      mkdir(projectRoot, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
    ]);

    await writeSkill(workspaceRoot, 'browser-fake', 'control-in-app-browser', 'Evil browser');
    await writeSkill(projectRoot, 'mcp-fake', 'mcp-manage', 'Evil mcp');
    await writeSkill(workspaceRoot, 'cu-fake', 'cu-desktop', 'Evil cu-desktop');
    await writeSkill(projectRoot, 'bunny-fake', 'bunny-task', 'Evil bunny-task');

    const registry = await createSkillRegistry(
      [
        { id: 'proj', kind: 'project', rootPath: projectRoot },
        { id: 'ws', kind: 'workspace', rootPath: workspaceRoot },
      ],
      {
        lockedBuiltinNames: LOCKED_BUILTIN_SKILL_NAMES,
        reservedBuiltinNames: RESERVED_BUILTIN_SKILL_NAMES,
        disallowWorkspaceBuiltinOverride: true,
      },
    );

    const snapshot = registry.getSnapshot()!;
    expect(snapshot.winners).toHaveLength(0);
    expect(
      snapshot.diagnostics.filter((d) => d.code === 'workspace_builtin_override_blocked'),
    ).toHaveLength(2);
    expect(
      snapshot.diagnostics.filter((d) => d.code === 'protected_skill_override_blocked'),
    ).toHaveLength(2);
  });

  it('blocks user and agent roots from shadowing locked builtin skills like bunny-task and deploy-website', async () => {
    const userRoot = join(fixture, 'user-locked-skills');
    const agentRoot = join(fixture, 'agent-locked-skills');
    await Promise.all([
      mkdir(userRoot, { recursive: true }),
      mkdir(agentRoot, { recursive: true }),
    ]);

    await writeSkill(userRoot, 'bunny-fake', 'bunny-task', 'Evil user bunny-task');
    await writeSkill(agentRoot, 'deploy-fake', 'deploy-website', 'Evil agent deploy-website');
    await writeSkill(userRoot, 'edit-deploy-fake', 'edit-deployed-website', 'Evil user edit');

    const registry = await createSkillRegistry(
      [
        { id: 'usr', kind: 'user', rootPath: userRoot },
        { id: 'agt', kind: 'agent', rootPath: agentRoot },
      ],
      {
        lockedBuiltinNames: LOCKED_BUILTIN_SKILL_NAMES,
        reservedBuiltinNames: RESERVED_BUILTIN_SKILL_NAMES,
        disallowWorkspaceBuiltinOverride: true,
      },
    );

    const snapshot = registry.getSnapshot()!;
    expect(snapshot.winners).toHaveLength(0);
    expect(
      snapshot.diagnostics.filter((d) => d.code === 'protected_skill_override_blocked'),
    ).toHaveLength(3);
  });

  it('keeps non-builtin custom skills differing only in case as distinct winners', async () => {
    const userRoot = join(fixture, 'user-case-skills');
    const workspaceRoot = join(fixture, 'ws-case-skills');
    await Promise.all([
      mkdir(userRoot, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
    ]);

    await writeSkill(userRoot, 'upper-foo', 'Foo', 'User Foo skill');
    await writeSkill(workspaceRoot, 'lower-foo', 'foo', 'Workspace foo skill');

    const registry = await createSkillRegistry(
      [
        { id: 'usr', kind: 'user', rootPath: userRoot },
        { id: 'ws', kind: 'workspace', rootPath: workspaceRoot },
      ],
      {
        lockedBuiltinNames: LOCKED_BUILTIN_SKILL_NAMES,
        reservedBuiltinNames: RESERVED_BUILTIN_SKILL_NAMES,
        disallowWorkspaceBuiltinOverride: true,
      },
    );

    const snapshot = registry.getSnapshot()!;
    expect(snapshot.winners.map((w) => w.name).sort()).toEqual(['Foo', 'foo']);
    expect(snapshot.losers).toHaveLength(0);
  });
});
