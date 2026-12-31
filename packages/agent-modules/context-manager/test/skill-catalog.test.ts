import { describe, expect, it } from 'vitest';

import {
  createDefaultTokenEstimator,
  LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS,
  measureSkillCatalogDescriptionTokens,
  normalizeSkillCatalogSource,
  packSkillCatalogDescription,
  packSkillCatalogDescriptionResult,
  renderLocalSkillsCatalogResult,
  resolveSkillCatalogBudgetTokens,
  resolveSkillCatalogGroup,
  SKILL_DESCRIPTION_MAX_CODE_POINTS,
  SKILL_DESCRIPTION_MAX_TOKENS,
  SKILL_NAME_ONLY_NOTICE,
  SKILL_TITLE_MAX_CODE_POINTS,
  skillCatalogDescription,
  skillCatalogSignature,
  skillCatalogTitle,
  splitSkillCatalogDescriptionBlocks,
  type LocalSkillsCatalogEntry,
  type SkillCatalogUsage,
} from '../src/index.js';

const estimator = createDefaultTokenEstimator();

describe('skill-catalog logical-block splitting & greedy packing', () => {
  it('greedily packs multiple short sentences while the next complete block still fits', () => {
    const first = 'Manage workspace builds deterministically.';
    const second = 'Use when compiling packages, checking types, or validating releases.';
    const third =
      'This third sentence adds extensive background notes, historical migration context, and optional troubleshooting checklists that push the total well past the configured packing ceiling when combined with the first two sentences.';

    const packed = packSkillCatalogDescriptionResult(`${first} ${second} ${third}`, {
      maxCodePoints: 140,
      maxTokens: 128,
    });

    expect(packed.truncated).toBe(true);
    expect(packed.description).toBe(`${first} ${second}`);
    expect(packed.description.endsWith('…')).toBe(false);
  });

  it('leaves descriptions untouched and truncated=false when already within both caps', () => {
    const desc = 'Inspect local logs. Use when debugging daemon startup errors.';
    const packed = packSkillCatalogDescriptionResult(desc);

    expect(packed).toEqual({ description: desc, truncated: false });
  });

  it('falls back to a clean word-boundary trim with ellipsis only when block 0 alone exceeds the ceiling', () => {
    const giantSingleSentence =
      'Orchestrate distributed container builds across multi-region clusters while automatically resolving transitive dependency graphs, caching intermediate artifacts, validating cryptographic provenance attestations, publishing reproducible release manifests, and generating detailed audit transcripts for compliance teams reviewing every stage of the pipeline';

    const packed = packSkillCatalogDescriptionResult(giantSingleSentence, {
      maxCodePoints: 120,
      maxTokens: 128,
    });

    expect(packed.truncated).toBe(true);
    expect(packed.description.endsWith('…')).toBe(true);
    expect(Array.from(packed.description).length).toBeLessThanOrEqual(120);
    // Must not cut inside a word (character immediately before '…' ends a full word).
    const beforeEllipsis = packed.description.slice(0, -1);
    expect(giantSingleSentence.startsWith(beforeEllipsis)).toBe(true);
    expect(giantSingleSentence[beforeEllipsis.length]).toMatch(/[\s,;]/u);
  });

  it('enforces the dual token cap on dense CJK descriptions under 480 code points', () => {
    // 5 Chinese sentences totaling ~210 code points (< 480cp) but > 128 BPE tokens.
    const s1 = '管理项目构建、依赖解析与发布流水线的统一自动化工具。';
    const s2 = '当用户需要排查构建失败、核对产物校验和或生成发布说明时使用本技能。';
    const s3 =
      '支持增量缓存清理、跨平台交叉编译、产物签名验证、版本冲突诊断以及多模块并行任务调度与日志汇总分析。';
    const s4 =
      '此外还可以对比不同构建配置下的体积变化、输出依赖树报告、追踪环境变量漂移并检查锁定文件一致性问题。';
    const s5 =
      '遇到网络超时或镜像源异常时会自动给出离线回退步骤与环境修复建议，帮助快速恢复本地开发与持续集成流程。';
    const full = `${s1}${s2}${s3}${s4}${s5}`;

    expect(Array.from(full).length).toBeLessThan(SKILL_DESCRIPTION_MAX_CODE_POINTS);
    expect(estimator.estimateTextTokens(full)).toBeGreaterThan(SKILL_DESCRIPTION_MAX_TOKENS);

    const packed = packSkillCatalogDescriptionResult(full);
    expect(packed.truncated).toBe(true);
    expect(Array.from(packed.description).length).toBeLessThanOrEqual(
      SKILL_DESCRIPTION_MAX_CODE_POINTS,
    );
    expect(estimator.estimateTextTokens(packed.description)).toBeLessThanOrEqual(
      SKILL_DESCRIPTION_MAX_TOKENS,
    );
    // Should pack complete CJK sentences without inserting spaces between 。 and CJK.
    expect(packed.description.startsWith(`${s1}${s2}`)).toBe(true);
    expect(packed.description.endsWith('。')).toBe(true);
  });

  it('respects abbreviations, versions, filenames, URLs, IPs, ellipses, and EN/RU/ZH punctuation', () => {
    const en =
      'Convert formats (e.g. JSON, YAML, etc.) vs. XML using v1.2 spec in SKILL.md and https://docs.example.test/api/v1.html at 192.0.2.1 via workflow.guide ... reliably. Use when migrating configs! Need help? Check references.';
    expect(splitSkillCatalogDescriptionBlocks(en)).toEqual([
      'Convert formats (e.g. JSON, YAML, etc.) vs. XML using v1.2 spec in SKILL.md and https://docs.example.test/api/v1.html at 192.0.2.1 via workflow.guide ... reliably.',
      'Use when migrating configs!',
      'Need help?',
      'Check references.',
    ]);

    const ru =
      'Анализирует отчёты (напр. CSV, PDF и т.д., т.е. табличные данные) по схеме v2.1. Используйте при проверке метрик! Нужна сводка? Запустите задачу.';
    expect(splitSkillCatalogDescriptionBlocks(ru)).toEqual([
      'Анализирует отчёты (напр. CSV, PDF и т.д., т.е. табличные данные) по схеме v2.1.',
      'Используйте при проверке метрик!',
      'Нужна сводка?',
      'Запустите задачу.',
    ]);

    const zh = '解析配置文件。需要校验格式时使用！有问题吗？查看文档。';
    expect(splitSkillCatalogDescriptionBlocks(zh)).toEqual([
      '解析配置文件。',
      '需要校验格式时使用！',
      '有问题吗？',
      '查看文档。',
    ]);
  });

  it('handles paragraphs, bullets, ALL-CAPS labels, soft-wrapped lines, and delimiter-safe spans', () => {
    const multiline = [
      'Summarize build artifacts across',
      'multiple packages cleanly.',
      'USE WHEN: diagnosing regressions or',
      'auditing bundle outputs.',
      '',
      '- Inspect `dist/index.js` outputs',
      '- Verify (e.g. checksums. sha256) integrity',
    ].join('\n');

    expect(splitSkillCatalogDescriptionBlocks(multiline)).toEqual([
      'Summarize build artifacts across multiple packages cleanly.',
      'USE WHEN: diagnosing regressions or auditing bundle outputs.',
      '- Inspect `dist/index.js` outputs',
      '- Verify (e.g. checksums. sha256) integrity',
    ]);

    // Embedded quoted question followed by lowercase continuation must not split.
    const quoted = 'Evaluate the "do I need caching?" gate before deploying. Second sentence.';
    expect(splitSkillCatalogDescriptionBlocks(quoted)).toEqual([
      'Evaluate the "do I need caching?" gate before deploying.',
      'Second sentence.',
    ]);

    // Stray unmatched backtick or parenthesis must not poison later sentence splits.
    const stray = 'Handles `broken syntax and (unclosed paren. Second sentence stays separate.';
    expect(splitSkillCatalogDescriptionBlocks(stray)).toEqual([
      'Handles `broken syntax and (unclosed paren.',
      'Second sentence stays separate.',
    ]);
  });

  it('keeps protected skills whole and marks descriptionCapTruncated=false', () => {
    const longProtectedDesc = `${'First detailed operational guideline for core tools. '.repeat(14)}Final rule.`;
    expect(Array.from(longProtectedDesc).length).toBeGreaterThan(SKILL_DESCRIPTION_MAX_CODE_POINTS);

    const rendered = renderLocalSkillsCatalogResult([
      {
        name: 'mcode-tools-master',
        description: longProtectedDesc,
        builtin: true,
        source: 'builtin',
      },
    ]);

    expect(rendered.descriptionCapTruncated).toBe(false);
    expect(rendered.catalog).toContain(longProtectedDesc.trim());
    expect(skillCatalogDescription({ name: 'mcode-tools-master', description: longProtectedDesc, builtin: true })).toBe(
      longProtectedDesc.trim(),
    );
  });

  it('packs an oversized next block along delimiter-safe clauses when earlier blocks leave most of the budget unused', () => {
    const lead = 'Full-stack backend architecture and frontend-backend integration guide.';
    const longList =
      'TRIGGER when: building a full-stack app, creating REST API with frontend, scaffolding backend service, building CRUD app, building real-time app, building chat app, Express + React, Next.js API, Node.js backend, Python backend, Go backend, designing service layers, implementing error handling, managing auth flows, handling file uploads, deploying containers, tuning connection pools, configuring CORS headers, setting up WebSockets, and monitoring latency metrics.';

    const packed = packSkillCatalogDescriptionResult(`${lead} ${longList}`);

    expect(packed.truncated).toBe(true);
    expect(packed.description.startsWith(`${lead} TRIGGER when:`)).toBe(true);
    expect(packed.description.endsWith('…')).toBe(true);
    expect(Array.from(packed.description).length).toBeGreaterThan(350);
    expect(Array.from(packed.description).length).toBeLessThanOrEqual(
      SKILL_DESCRIPTION_MAX_CODE_POINTS,
    );
    expect(estimator.estimateTextTokens(packed.description)).toBeLessThanOrEqual(
      SKILL_DESCRIPTION_MAX_TOKENS,
    );
  });

  it('never splits inside backticks, brackets, or quotes when clause-packing an overflow block', () => {
    const lead = 'Short summary sentence.';
    const overflow =
      'Covers `run_task(a, b, c)`, quoted phrase "alpha, beta, gamma", grouped items (one, two, three), and trailing clauses, extra details, additional scenarios, more examples, further options, final edge cases.';

    const packed = packSkillCatalogDescriptionResult(`${lead} ${overflow}`, {
      maxCodePoints: 135,
      maxTokens: 128,
    });

    expect(packed.truncated).toBe(true);
    expect(packed.description.endsWith('…')).toBe(true);
    expect((packed.description.match(/`/g) ?? []).length % 2).toBe(0);
    expect((packed.description.match(/"/g) ?? []).length % 2).toBe(0);
    expect(packed.description).toContain('`run_task(a, b, c)`');
    expect(packed.description).toContain('"alpha, beta, gamma"');
  });
});

describe('skill-catalog title deduplication & sanitization', () => {
  it('suppresses titles redundant with skill name, local plugin name, skill suffix, or covered version/plural tokens', () => {
    expect(skillCatalogTitle({ name: 'alpha', title: 'alpha' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'testing-workflow', title: 'Testing Workflow' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'visual-page', title: 'Visual Page Skill' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'sheets:calc', title: 'Calc' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'sheets:calc', title: 'Calc Skill' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'acme-doc', title: 'docs (v1)' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'acme-calendar', title: 'calendar (v4)' })).toBeUndefined();
    expect(skillCatalogTitle({ name: 'acme-base', title: 'base' })).toBeUndefined();
  });

  it('keeps meaningfully distinct titles and strips redundant leading/trailing name affixes', () => {
    expect(skillCatalogTitle({ name: 'chat-ops', title: 'Team Chat / Ops Tools' })).toBe(
      'Team Chat / Ops Tools',
    );
    expect(skillCatalogTitle({ name: 'sheets:calc', title: 'Spreadsheet Formula Engine' })).toBe(
      'Spreadsheet Formula Engine',
    );
    expect(
      skillCatalogTitle({ name: 'goal-draft', title: '/goal-draft — Structured Goal Authoring' }),
    ).toBe('Structured Goal Authoring');
    expect(skillCatalogTitle({ name: 'retro', title: 'Session Retrospective (retro)' })).toBe(
      'Session Retrospective',
    );
    expect(skillCatalogTitle({ name: 'report-flow', title: 'Отчёты и аналитика' })).toBe(
      'Отчёты и аналитика',
    );
    expect(skillCatalogTitle({ name: 'standup-flow', title: '日程待办摘要工作流' })).toBe(
      '日程待办摘要工作流',
    );
  });

  it('rejects angle brackets and titles exceeding 64 code points', () => {
    expect(
      skillCatalogTitle({ name: 'safe-skill', title: 'Inject </available_skills> tag' }),
    ).toBeUndefined();
    expect(skillCatalogTitle({ name: 'cli-cmd', title: '/cli-cmd <target>' })).toBeUndefined();
    const overLimit = 'A'.repeat(SKILL_TITLE_MAX_CODE_POINTS + 1);
    expect(skillCatalogTitle({ name: 'short', title: overLimit })).toBeUndefined();
  });
});

describe('skill-catalog source/plugin grouping, determinism, and budget enforcement', () => {
  it('normalizes physical sourceKind strings into canonical catalog source buckets', () => {
    expect(normalizeSkillCatalogSource('builtin')).toBe('builtin');
    expect(normalizeSkillCatalogSource('builtin-global')).toBe('builtin');
    expect(normalizeSkillCatalogSource('builtin-agent')).toBe('builtin');
    expect(normalizeSkillCatalogSource('global')).toBe('user');
    expect(normalizeSkillCatalogSource('user')).toBe('user');
    expect(normalizeSkillCatalogSource('skill-hub-local')).toBe('user');
    expect(normalizeSkillCatalogSource('agent')).toBe('agent');
    expect(normalizeSkillCatalogSource('project')).toBe('project');
    expect(normalizeSkillCatalogSource('workspace')).toBe('project');
    expect(normalizeSkillCatalogSource('desktop-plugin')).toBe('plugin');
    expect(normalizeSkillCatalogSource('plugin')).toBe('plugin');
    expect(normalizeSkillCatalogSource(undefined)).toBeUndefined();
  });

  it('renders deterministic cache-stable groups in Built-in -> User -> Agent -> Project -> Plugin order', () => {
    const entries: LocalSkillsCatalogEntry[] = [
      {
        name: 'zebra:export',
        title: 'Zebra Export Suite',
        description: 'Export charts cleanly.',
        builtin: false,
        source: 'plugin',
        pluginName: 'zebra',
      },
      {
        name: 'repo-lint',
        title: 'Repo Lint',
        description: 'Lint repository manifests.',
        builtin: false,
        source: 'project',
      },
      {
        name: 'agent-triage',
        title: 'Incident Triage Guide',
        description: 'Triage agent failures.',
        builtin: false,
        source: 'agent',
      },
      {
        name: 'user-notes',
        description: 'Manage personal notes.',
        builtin: false,
        source: 'user',
      },
      {
        name: 'excel:xlsx',
        title: 'XLSX',
        description: 'Work with spreadsheets.',
        builtin: false,
      },
      {
        name: 'chat-ops',
        title: 'Team Chat / Ops Tools',
        description: 'Access workspace chat channels.',
        builtin: true,
        source: 'builtin',
      },
      {
        name: 'mcode-tools-master',
        title: 'mcode-tools Master',
        description: 'Core multimodal and connector CLI.',
        builtin: true,
        source: 'builtin',
      },
    ];

    const forward = renderLocalSkillsCatalogResult(entries);
    const reversed = renderLocalSkillsCatalogResult([...entries].reverse());

    // Exact byte-for-byte determinism across input permutations.
    expect(forward.catalog).toBe(reversed.catalog);
    expect(forward.catalog).toBe(
      [
        '<available_skills>',
        '## Built-in',
        '- mcode-tools-master: Core multimodal and connector CLI.',
        '- chat-ops (Team Chat / Ops Tools): Access workspace chat channels.',
        '',
        '## User',
        '- user-notes: Manage personal notes.',
        '',
        '## Agent',
        '- agent-triage (Incident Triage Guide): Triage agent failures.',
        '',
        '## Project',
        '- repo-lint: Lint repository manifests.',
        '',
        '## Plugin: excel',
        '- excel:xlsx: Work with spreadsheets.',
        '',
        '## Plugin: zebra',
        '- zebra:export (Zebra Export Suite): Export charts cleanly.',
        '</available_skills>',
      ].join('\n'),
    );
  });

  it('infers backward-compatible groups when optional source/plugin/title fields are omitted', () => {
    expect(resolveSkillCatalogGroup({ name: 'core', builtin: true })).toEqual({
      source: 'builtin',
      key: 'builtin',
      label: 'Built-in',
    });
    expect(resolveSkillCatalogGroup({ name: 'custom', builtin: false })).toEqual({
      source: 'user',
      key: 'user',
      label: 'User',
    });
    expect(resolveSkillCatalogGroup({ name: 'docs:pdf', builtin: false })).toEqual({
      source: 'plugin',
      key: 'plugin:docs',
      label: 'Plugin: docs',
    });
  });

  it('enforces the description token budget, preserves protected skills, and ranks by usage/freshness/builtin-tier', () => {
    expect(resolveSkillCatalogBudgetTokens(undefined)).toBe(LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS);
    expect(resolveSkillCatalogBudgetTokens(200_000)).toBe(4_000);
    expect(resolveSkillCatalogBudgetTokens(500_000)).toBe(LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS);

    const nowMs = 1_700_000_000_000;
    const skills: LocalSkillsCatalogEntry[] = [
      {
        name: 'mcode-tools-master',
        description: 'Protected core skill description always kept.',
        builtin: true,
        source: 'builtin',
      },
      {
        name: 'frequently-used',
        title: 'Frequent Helper',
        description: 'Frequently invoked user skill with a detailed description block.',
        builtin: false,
        source: 'user',
      },
      {
        name: 'excel:xlsx',
        description: 'Official spreadsheet plugin skill kept in builtin tier.',
        builtin: false,
        source: 'plugin',
        pluginName: 'excel',
      },
      {
        name: 'unused-user-skill',
        description: 'Rarely used user skill that drops to name-only first under tight budgets.',
        builtin: false,
        source: 'user',
      },
    ];
    const usage = new Map<string, SkillCatalogUsage>([
      ['frequently-used', { useCount: 10, lastUsedAtMs: nowMs - 1_000 }],
    ]);

    // Budget enough for protected + frequently-used + excel:xlsx, but not unused-user-skill.
    const neededThree = measureSkillCatalogDescriptionTokens(skills, [
      'mcode-tools-master',
      'frequently-used',
      'excel:xlsx',
    ]);
    const neededAll = measureSkillCatalogDescriptionTokens(
      skills,
      skills.map((s) => s.name),
    );
    const targetBudget = Math.floor((neededThree + neededAll) / 2);
    expect(targetBudget).toBeGreaterThan(neededThree);
    expect(targetBudget).toBeLessThan(neededAll);
    const contextWindowTokens = Math.ceil(targetBudget / 0.02);
    const rendered = renderLocalSkillsCatalogResult(skills, {
      contextWindowTokens,
      usage,
      nowMs,
    });

    expect(rendered.catalog).toContain(SKILL_NAME_ONLY_NOTICE);
    expect(rendered.descriptionsDropped).toBe(1);
    expect(rendered.nameOnly.has('unused-user-skill')).toBe(true);
    expect(rendered.catalog).toContain('- mcode-tools-master: Protected core skill');
    expect(rendered.catalog).toContain('- frequently-used (Frequent Helper): Frequently invoked');
    expect(rendered.catalog).toContain('- excel:xlsx: Official spreadsheet plugin');
    expect(rendered.catalog).toContain('- unused-user-skill\n');
  });

  it('computes visible catalog signatures including distinct titles only', () => {
    expect(
      skillCatalogSignature({
        name: 'testing-workflow',
        title: 'Testing Workflow',
        description: 'Run suites.',
      }),
    ).toBe('Run suites.');

    expect(
      skillCatalogSignature({
        name: 'chat-ops',
        title: 'Team Chat / Ops Tools',
        description: 'Access channels.',
      }),
    ).toBe('Team Chat / Ops Tools\0Access channels.');
  });

  it('produces identical results via convenience packSkillCatalogDescription', () => {
    const desc = 'First sentence. Second sentence.';
    expect(packSkillCatalogDescription(desc)).toBe(desc);
  });
});
