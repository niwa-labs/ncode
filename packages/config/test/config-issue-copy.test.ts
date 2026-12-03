import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  configIssuesLostFile,
  configIssuesLostKinds,
  describeConfigNotice,
} from '../src/config-issue-copy.js';
import { formatConfigIssueNotice } from '../src/config-issue-notice.js';
import { ConfigFileError, inspectConfigIssues, loadConfigFromFile } from '../src/file-loader.js';

const PATH = '/data/config.yaml';
const missing = { kind: 'missing' as const, message: 'config.yaml was deleted; all settings use defaults' };

describe('config issue notice copy', () => {
  it('says settings were lost when the deleted file was not replaced', () => {
    const notice = describeConfigNotice([missing], 'zh', PATH);
    expect(notice.summary).toBe('config.yaml 中的配置已丢失，MiniMax Code 已改用默认值启动。');
    expect(notice.footer).toContain(`可以在 ${PATH} 或设置中重新配置`);
  });

  it('does not claim defaults are in use once a replacement file is in use', () => {
    const issues = [{ ...missing, fileInUse: true }];
    const notice = describeConfigNotice(issues, 'zh', PATH);
    expect(configIssuesLostFile(issues)).toBe(false);
    expect(notice.summary).toBe('config.yaml 曾被删除，MiniMax Code 正在使用之后重新写入的配置。');
    expect(notice.lines[0]).toContain('当前使用的是之后重新写入的配置');
    expect(`${notice.summary}${notice.lines.join('')}`).not.toMatch(/已改用默认值|原文件未被修改/);
    expect(configIssuesLostKinds(issues)).toEqual({ missing: true });
  });

  it('lists only lost-settings kinds for acknowledgement', () => {
    expect(
      configIssuesLostKinds([
        { kind: 'invalid_section', section: 'sandbox', message: 'x' },
        { kind: 'empty', message: 'x' },
      ]),
    ).toEqual({ empty: true });
    expect(configIssuesLostKinds([{ kind: 'invalid_yaml', message: 'x' }])).toEqual({});
  });

  it('says plugins are limited when the whole file fell back', () => {
    const [line] = describeConfigNotice(
      [{ kind: 'invalid_yaml', line: 4, message: 'x', failClosed: true }],
      'zh',
      PATH,
    ).lines;
    expect(line).toBe('文件不是合法的 YAML（第 4 行），全部配置已改用默认值；插件禁用名单读不出来，本次只加载官方插件');
  });

  it('says what replaced a section that failed closed, and only then', () => {
    const notice = describeConfigNotice(
      [
        { kind: 'invalid_section', section: 'plugins', message: 'x', failClosed: true },
        { kind: 'invalid_section', section: 'skillEvolve', message: 'y', failClosed: true },
        { kind: 'invalid_section', section: 'browser', message: 'z', failClosed: true },
        // Not reported as failed closed: the copy must not claim it by name.
        { kind: 'invalid_section', section: 'plugins', message: 'w' },
      ],
      'zh',
      PATH,
    );
    expect(notice.lines).toEqual([
      'plugins 无法读取，本次只加载官方插件（能读出的禁用名单仍然生效）：x',
      'skillEvolve 配置有误，本次已关闭：y',
      'browser 配置有误，本次已停用：z',
      'plugins 已改用默认值：w',
    ]);
  });
});

describe('formatConfigIssueNotice and inspectConfigIssues', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-issue-notice-'));
    dirs.push(dir);
    return dir;
  }

  it('returns undefined when empty and formats sandbox and failClosed lines', () => {
    expect(formatConfigIssueNotice([], '/x/config.yaml')).toBeUndefined();
    const text = formatConfigIssueNotice(
      [
        { kind: 'invalid_section', section: 'sandbox', message: 'bad' },
        { kind: 'invalid_section', section: 'plugins', message: 'worse', failClosed: true },
        { kind: 'invalid_yaml', line: 3, message: '', failClosed: true },
      ],
      '/x/config.yaml',
      'en-US',
    );
    expect(text).toContain(
      '- sandbox settings were invalid and were reset (the section said enabled: false): the sandbox is off for this start: bad',
    );
    expect(text).toContain('- plugins could not be read, so only official plugins are loaded this time');
    expect(text).toContain(
      '- The file is not valid YAML (line 3); all settings use defaults, so the sandbox is off for this start; the plugin deny-list could not be read, so only official plugins load this time',
    );
    expect(text?.split('\n').at(-1)).toBe('Fix /x/config.yaml, save it, and restart to apply it.');
  });

  it('inspects broken files without throwing and tolerates or rejects invalid sections', () => {
    const dir = makeDir();
    const broken = path.join(dir, 'broken.yaml');
    fs.writeFileSync(broken, 'a: [unclosed\n');
    expect(inspectConfigIssues(broken, dir)).toMatchObject([{ kind: 'invalid_yaml' }]);
    expect(inspectConfigIssues(path.join(dir, 'missing.yaml'), dir)).toEqual([]);
    expect(() => loadConfigFromFile(broken, { dataDir: dir })).toThrowError(
      expect.objectContaining({ code: 'CONFIG_PARSE_FAILED' }),
    );

    const invalidSection = path.join(dir, 'invalid-section.yaml');
    fs.writeFileSync(invalidSection, 'sandbox:\n  enabled: false\n  network:\n    policy:\n      mode: bogus\n');
    expect(loadConfigFromFile(invalidSection, { dataDir: dir }).configIssues).toMatchObject([
      { section: 'sandbox' },
    ]);
    expect(() =>
      loadConfigFromFile(invalidSection, { dataDir: dir, invalidSections: 'reject' }),
    ).toThrow(ConfigFileError);
  });
});
