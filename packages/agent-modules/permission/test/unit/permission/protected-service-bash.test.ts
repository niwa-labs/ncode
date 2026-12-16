/**
 * Bash commands that would change protected service state.
 *
 * Pins the port of the MiniMax Code 0.7.8 rule for `bash` at the check layer,
 * on top of the roots and the names pinned in protected-service-paths.test.ts:
 *   - every detection class has a command that is refused and one that is not
 *   - a command outside the protected locations gets no refusal from here
 *   - comments, printed text and a heredoc that is only data are ignored
 *   - nested scripts, executed heredocs and script files are read
 *   - the reference's limits: 8 script files, 64 KiB each, 3 levels of nesting
 *   - a script file that cannot be read does not fail the check
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { protectedServiceBashWrite } from '../../../src/tools/protected-service-bash.js';

const dataDir = '/synthetic/data';
const homeDir = '/synthetic/home';
const homeDataDir = path.join(homeDir, '.minimax');

type Overrides = Record<string, unknown>;

function check(command: string, overrides: Overrides = {}) {
  return protectedServiceBashWrite({
    command,
    dataDir,
    homeDir,
    relativeBases: ['/synthetic/workspace'],
    ...overrides,
  });
}

/** The root the command is refused for. */
async function refuses(command: string, overrides: Overrides = {}): Promise<string> {
  const refusal = await check(command, overrides);
  expect(refusal, command).toBeDefined();
  return refusal?.rootDirectory ?? '';
}

async function allows(command: string, overrides: Overrides = {}): Promise<void> {
  expect(await check(command, overrides), command).toBeUndefined();
}

describe('protectedServiceBashWrite: targets the command writes or deletes', () => {
  it.each([
    ['an overwrite', `echo synthetic > ${dataDir}/auth/prod/cn/client/auth.json`],
    ['an append', `echo synthetic >> ${dataDir}/v2/sessions/session-a/history.jsonl`],
    ['stdout and stderr', `echo synthetic &> ${dataDir}/v2/sqlite/runtime-state.sqlite-wal`],
    ['a file descriptor', `echo synthetic 2>${dataDir}/sqlite.db`],
    ['a clobbering redirect', `echo synthetic >| ${dataDir}/sqlite.db`],
    ['the legacy database', `echo synthetic >${dataDir}/sqlite.db`],
    ['tee', `echo synthetic | tee ${dataDir}/local-runtime.auth.json`],
    ['tee -a', `echo synthetic | tee -a ${dataDir}/codex-auth.json`],
    ['permission.json overwrite', `echo '{}' > ${dataDir}/permission.json`],
    ['agent permission.json overwrite', `echo '{}' > ${dataDir}/agents/worker/permission.json`],
    ['permission.json removal', `rm -f ${dataDir}/permission.json`],
    ['agent permission.json glob removal', `rm -f ${dataDir}/agents/*/permission.json`],
    ['a background-task record', `rm -rf ${dataDir}/background-tasks/task-1`],
    ['a credential', `rm -f ${dataDir}/credentials/agent/platform.json`],
    ['a run location file', `rm ${dataDir}/run/turn-1/state.json`],
    ['the v2 tree by tilde', 'rm -rf ~/.minimax/v2'],
    ['everything under the home root', 'rm -rf ~/.minimax/*'],
    ['every database in the data directory', `rm -f ${dataDir}/*.sqlite`],
    ['a wildcard below a protected directory', `rm -rf ${dataDir}/v2/sessions/*.json`],
    ['a mv destination', `mv /synthetic/workspace/a.txt ${dataDir}/mcp-oauth/server/token.json`],
    ['a mv source', `mv ${dataDir}/cli-auth/prod/cn/identity.json /synthetic/workspace/`],
    ['a cp destination', `cp /synthetic/workspace/a.txt ${dataDir}/credentials/agent/platform.json`],
    ['a cp target directory', `cp -t ${dataDir}/auth/prod/cn/client /synthetic/workspace/auth.json`],
    ['a cp --target-directory', `cp --target-directory=${dataDir}/v2 /synthetic/workspace/a.txt`],
    ['a sed -i file', `sed -i s/a/b/ ${dataDir}/v2/sessions/session-a/history.jsonl`],
    ['a sed -Ei file', `sed -Ei s/a/b/ ~/.minimax/cli-auth/prod/cn/identity.json`],
    ['a sed --in-place file', `sed --in-place s/a/b/ ${dataDir}/sqlite.db`],
    ['a sed -i file after -e', `sed -i -e s/a/b/ ${dataDir}/sqlite.db`],
  ])('refuses %s', async (_label, command) => {
    await refuses(command);
  });

  it('names the root it refused for', async () => {
    expect(await refuses(`echo synthetic > ${dataDir}/auth/prod/cn/client/auth.json`)).toBe(dataDir);
    expect(await refuses('rm -rf ~/.minimax/v2')).toBe(homeDataDir);
  });

  it.each([
    ['a workspace file', 'echo synthetic > /synthetic/workspace/notes.md'],
    ['the discard sink', 'echo synthetic > /dev/null 2>&1'],
    ['a workspace directory', 'rm -rf /synthetic/workspace/build'],
    ['an agent skill', `rm -rf ${dataDir}/skills/generated`],
    ['a v2 exclusion', `rm -rf ${dataDir}/v2/observability/logs`],
    ['a v2 backup', `rm -rf ${dataDir}/v2/sqlite/backups/runtime-state.sqlite`],
    ['an agent workspace', `rm -rf ${dataDir}/agents/worker/workspace/report.txt`],
    ['the config file', `echo synthetic > ${dataDir}/config.yaml`],
    ['a look-alike root', 'echo synthetic > /synthetic/data-dev/auth/auth.json'],
    ['a look-alike name', `echo synthetic > ${dataDir}/v2x/sessions/x`],
    ['a database below the first level', `rm -f ${dataDir}/skills/worker/sqlite.db`],
    ['a wildcard matching no protected name', `rm -f ${dataDir}/*.txt`],
    ['a workspace mv', 'mv /synthetic/workspace/a.txt /synthetic/workspace/b.txt'],
    ['a workspace cp', 'cp /synthetic/workspace/a.txt /synthetic/workspace/b.txt'],
    ['a copy out of service state', `cp ${dataDir}/auth/prod/cn/client/auth.json /synthetic/workspace/copy.json`],
    ['a copy out with dd', `dd if=${dataDir}/sqlite.db of=/synthetic/workspace/copy.db`],
    ['a backup of service state', `tar -czf /synthetic/workspace/backup.tgz ${dataDir}/v2`],
    ['reading a protected file', `cat ${dataDir}/auth/prod/cn/client/auth.json`],
    ['listing a protected directory', `ls -la ${dataDir}/v2`],
    ['searching a protected directory', `grep -r synthetic ${dataDir}/v2`],
    ['an empty command', '   '],
  ])('does not refuse %s', async (_label, command) => {
    await allows(command);
  });

  it('refuses a deletion of a directory that holds a root', async () => {
    await allows('rm -rf /synthetic/workspace');
    // A copy out of the data directory only reads it.
    await allows(`cp -r ${dataDir} /synthetic/workspace/copy`);

    const root = mkdtempSync(path.join(tmpdir(), 'protected-service-bash-'));
    try {
      const overrides = { dataDir: path.join(root, 'data'), homeDir: path.join(root, 'home') };
      await refuses(`rm -rf ${path.join(root, 'data')}`, overrides);
      await refuses(`rm -rf ${root}`, overrides);
      await allows('rm -rf /synthetic/workspace', overrides);
      // The home directory is a dangerous removal of its own.
      await allows(`rm -rf ${path.join(root, 'home')}`, overrides);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a dangerous removal to the bash checker', async () => {
    // `/`, `~`, the home directory and the direct children of `/` are refused
    // there, with the reason of that refusal.
    await allows('rm -rf /');
    await allows('rm -rf ~');
    await allows('rm -rf /synthetic');
    await allows('rm -rf /synthetic/home');
  });

  it('refuses a dangerous removal itself where the bash checker does not', async () => {
    // The owner of the pipeline says that refusal is not reached: a directory
    // that holds a root is then refused here, whatever else it is.
    const overrides = { dangerousRemovalRefused: false };
    await refuses('rm -rf /', overrides);
    await refuses('rm -rf ~', overrides);
    await refuses('rm -rf /synthetic', overrides);
    await refuses('rm -rf /synthetic/home', overrides);
    await refuses('rm -rf /synthetic/home/', overrides);
    // It still only refuses what holds a root.
    await allows('rm -rf /synthetic/workspace', overrides);
    await allows('rm -rf /elsewhere', overrides);
  });

  it('refuses nested and privilege-wrapped root removals even when dangerousRemovalRefused is true', async () => {
    // The bash checker does not inspect `-c`, `eval`, heredocs or `sudo`, so
    // protectedServiceBashWrite must not stand back for those forms.
    await refuses('bash -c "rm -rf ~"');
    await refuses('bash -c "rm -rf /"');
    await refuses('eval "rm -rf ~"');
    await refuses('sudo rm -rf ~');
    await refuses('sudo rm -rf /');
    await refuses(`cat <<'EOF' | sh\nrm -rf ~\nEOF`);
  });

  it('refuses bash writes targeting ~/.ncode/durable, profile durable dirs, or an explicit durable root', async () => {
    const homeNcodeDir = path.join(homeDir, '.ncode');
    expect(await refuses('rm -rf ~/.ncode/durable/cas')).toBe(homeNcodeDir);
    expect(await refuses('echo x > ~/.ncode/durable/runtime.db')).toBe(homeNcodeDir);
    expect(await refuses('sqlite3 ~/.ncode/durable/sessions.g1.db "DELETE FROM turns"')).toBe(
      homeNcodeDir,
    );
    expect(await refuses('cd ~/.ncode/durable && rm -rf cas')).toBe(homeNcodeDir);
    expect(await refuses('cd ~/.ncode/durable && find ./cas -delete')).toBe(homeNcodeDir);
    expect(await refuses('rm -rf ~/.ncode/profiles/work/durable/sessions.g1.db')).toBe(
      homeNcodeDir,
    );
    const customDurable = path.join(homeDir, 'custom-durable-work');
    expect(
      await refuses(`rm -rf ${customDurable}/sessions.g1.db`, {
        durableRoots: [customDurable],
      }),
    ).toBe(customDurable);
  });

  it('reads a relative target after the cd before it', async () => {
    await refuses(`cd ${dataDir} && rm -rf v2`);
    await refuses(`cd ${dataDir}/v2/sessions; rm -rf session-a`);
    await refuses(`cd ~/.minimax/v2\nrm -rf sessions`);
    await refuses(`pushd ${dataDir} && echo synthetic > sqlite.db`);
    // The same names somewhere else are not protected.
    await allows('cd /synthetic/workspace && rm -rf v2');
    await allows('cd /synthetic/workspace && echo synthetic > auth.json');
  });

  it('reads a relative target under the Session directories', async () => {
    const overrides = { relativeBases: [`${dataDir}/v2/worktrees/wt`] };
    await refuses('echo synthetic > notes.md', overrides);
    await refuses('rm -rf ../session-b', overrides);
  });

  it('reads the names a shell expansion leaves', async () => {
    await refuses(`echo synthetic > ${dataDir}/v2/$NAME.json`);
    await refuses('rm -rf ~/.minimax/v2/$f');
    await refuses('rm -rf $HOME/.minimax/v2');
    await refuses('rm -rf ${HOME}/.minimax/v2');
    await refuses(`tee ${dataDir}/auth/$ENV/region/client/auth.json`);
    // Before the protected name, an expansion the shell alone knows hides it.
    await allows('echo synthetic > "$DATA/v2/x.json"');
    await allows('rm -rf $WORKSPACE/.minimax/v2');
  });

  it('reads the target of the command behind a wrapper', async () => {
    await refuses(`sudo rm -rf ${dataDir}/v2`);
    await refuses(`sudo -u worker rm -rf ${dataDir}/v2`);
    await refuses(`timeout 30 rm -rf ${dataDir}/v2`);
    await refuses(`nohup setsid nice tee ${dataDir}/sqlite.db`);
    await refuses(`command cp /synthetic/workspace/a.txt ${dataDir}/auth/x.json`);
    await refuses(`exec truncate -s 0 ${dataDir}/sqlite.db`);
    await refuses(`env FOO=1 tee ${dataDir}/sqlite.db`);
    await refuses(`/bin/rm -rf ${dataDir}/v2`);
    await refuses(`find ${dataDir}/v2 -name '*.json' -print0 | xargs -0 rm -rf`);
  });
});

describe('protectedServiceBashWrite: commands that change every file they name', () => {
  it.each([
    ['chmod', `chmod -R 600 ${dataDir}/auth`],
    ['chmod by octal mode', `chmod 000 ${dataDir}/sqlite.db`],
    ['chown', `chown -R worker ${dataDir}/v2/sqlite`],
    ['chgrp', `chgrp -R staff ${dataDir}/cli-auth`],
    ['truncate', `truncate -s 0 ${dataDir}/runtime-state.sqlite-wal`],
    ['shred', `shred -u ${dataDir}/credentials/agent/platform.json`],
    ['unlink', `unlink ${dataDir}/codex-auth.json`],
    ['touch', `touch ${dataDir}/runtime-state.sqlite`],
    ['mkdir', `mkdir -p ${dataDir}/v2/sessions/session-z`],
    ['rmdir', `rmdir ${dataDir}/background-tasks`],
    ['a new link', `ln -s /etc/synthetic ${dataDir}/auth/alias`],
    ['a new link by tilde', 'ln -s /etc/synthetic ~/.minimax/v2/alias'],
    ['chmod behind sudo', `sudo chmod -R 000 ${dataDir}/v2`],
  ])('refuses %s', async (_label, command) => {
    await refuses(command);
  });

  it.each([
    ['chmod', 'chmod 644 /synthetic/workspace/notes.md'],
    ['chmod on a skill', `chmod +x ${dataDir}/skills/generated/run.sh`],
    ['chmod with a reference file', `chmod --reference=${dataDir}/sqlite.db /synthetic/workspace/a.txt`],
    ['truncate', 'truncate -s 0 /synthetic/workspace/out.log'],
    ['touch', `touch ${dataDir}/v2/observability/logs/run.log`],
    ['mkdir', `mkdir -p ${dataDir}/skills/generated`],
    ['unlink', 'unlink /synthetic/workspace/old.txt'],
    // The link is created in the workspace; the source is only read.
    ['a link to a protected file', `ln -s ${dataDir}/auth/prod/cn/client/auth.json /synthetic/workspace/token`],
    ['a relative link elsewhere', 'cd /synthetic/workspace && ln -s a b'],
  ])('does not refuse %s', async (_label, command) => {
    await allows(command);
  });
});

describe('protectedServiceBashWrite: text next to a write', () => {
  it.each([
    ['perl -i', `perl -i -pe s/a/b/ ${dataDir}/auth/prod/cn/client/auth.json`],
    ['find -delete', `find ${dataDir}/background-tasks -name '*.json' -delete`],
    ['find -delete on one file', `find ${dataDir}/v2/sessions/session-a/history.jsonl -delete`],
    ['find -exec', `find ~/.minimax/v2 -type f -exec rm {} \\;`],
    ['find -execdir', `find ${dataDir}/v2 -type f -execdir shred {} \\;`],
    ['xargs', `ls ${dataDir}/credentials/agent | xargs rm -rf`],
    ['a loop over rm', `for f in ${dataDir}/v2/sessions/*.json; do rm "$f"; done`],
    ['a loop over truncate', 'for f in ~/.minimax/v2/sessions/*.json; do truncate -s 0 "$f"; done'],
    ['a loop over mv', `while read f; do mv "$f" /synthetic/workspace/; done < ${dataDir}/background-tasks/list`],
    ['xargs fed from the protected directory', `find ${dataDir}/v2 -name '*.json' -print0 | xargs -0 rm -rf`],
    // The reference's rule for a line of piped commands: the write call and
    // the protected path may sit in different commands of the same line.
    ['a write call and the path in two piped commands', `ls ${dataDir}/v2/sessions/*.json | xargs -I{} node -p "fs.rmSync('{}')"`],
  ])('refuses %s', async (_label, command) => {
    await refuses(command);
  });

  it.each([
    ['sed without -i', `sed -n 1,5p ${dataDir}/v2/sessions/session-a/history.jsonl`],
    ['sed to stdout', `sed 's/a/b/' ${dataDir}/auth/prod/cn/client/auth.json`],
    ['find without a write', `find ${dataDir}/v2 -name '*.json'`],
    ['find -exec cat', `find ${dataDir}/v2 -type f -exec cat {} \\;`],
    ['xargs without the protected path', 'cat /synthetic/workspace/list | xargs rm -rf'],
    ['a loop over workspace files', 'for f in /synthetic/workspace/*.json; do rm "$f"; done'],
    ['find -delete in the workspace', 'find /synthetic/workspace -name *.json -delete'],
    ['find -delete on a skill', `find ${dataDir}/skills/generated -name '*.json' -delete`],
    ['perl without -i', `perl -pe s/a/b/ ${dataDir}/sqlite.db`],
    ['xargs fed from the workspace', 'find /synthetic/workspace -name *.json -print0 | xargs -0 rm -rf'],
    // A write call inside a script option is read on its own, not in the command around it.
    ['a write call in a script piped from the protected directory', `ls ${dataDir}/v2/a.json | xargs -I{} deno eval "Deno.remove('{}')"`],
    // What echo prints is data unless a shell, an interpreter or an SQL client reads it.
    ['a write call printed next to a read', `echo "fs.rmSync('x')" | cat ${dataDir}/v2/notes.txt`],
    ['a write call printed into a pager', `echo "os.remove('~/.minimax/v2/x')" | less ${dataDir}/v2/notes.txt`],
  ])('does not refuse %s', async (_label, command) => {
    await allows(command);
  });

  it('reads a relative operand after a cd into a root', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'protected-service-bash-'));
    try {
      const directory = path.join(root, 'data');
      mkdirSync(path.join(directory, 'auth'), { recursive: true });
      mkdirSync(path.join(directory, 'notes'));
      const overrides = { dataDir: directory, homeDir: path.join(root, 'home') };
      // A bare name counts when it is there to be changed.
      await refuses(`cd ${directory} && for f in auth; do shred "$f"; done`, overrides);
      await allows(`cd ${directory} && for f in notes; do shred "$f"; done`, overrides);
      await refuses(`cd ${directory} && perl -i -pe s/a/b/ auth`, overrides);
      await allows(`cd ${directory} && perl -i -pe s/a/b/ notes`, overrides);
      await refuses(`cd ${directory} && for f in *.db; do shred "$f"; done`, overrides);
      await allows(`cd ${directory} && for f in *.txt; do shred "$f"; done`, overrides);
      await refuses(`cd ${directory} && find auth -type f | xargs shred`, overrides);
      await allows(`cd ${directory} && find notes -type f | xargs shred`, overrides);
      // An operand that is the root itself counts, as in the reference.
      await refuses(`cd ${directory} && ls . | xargs shred`, overrides);
      // The `cd` moves the shell there; it does not by itself name a target.
      await allows(`cd ${directory} && perl -i -pe s/a/b/ skills/generated/SKILL.md`, overrides);
      // Without the cd the same loop names nothing protected.
      await allows(`for f in auth; do shred "$f"; done`, overrides);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'follows a link from the workspace into service state',
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'protected-service-bash-'));
      try {
        const directory = path.join(root, 'data');
        const workspace = path.join(root, 'workspace');
        mkdirSync(path.join(directory, 'auth'), { recursive: true });
        mkdirSync(workspace);
        symlinkSync(path.join(directory, 'auth'), path.join(workspace, 'link'), 'dir');
        const overrides = { dataDir: directory, homeDir: path.join(root, 'home'), relativeBases: [workspace] };
        expect(await refuses('echo synthetic > link/token.json', overrides)).toBe(directory);

        // Control: a link to a harmless directory is an ordinary workspace write.
        const elsewhere = path.join(workspace, 'elsewhere');
        mkdirSync(elsewhere);
        symlinkSync(elsewhere, path.join(workspace, 'other'), 'dir');
        await allows('echo synthetic > other/token.json', overrides);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('protectedServiceBashWrite: SQL writes', () => {
  it.each([
    ['an update', `sqlite3 ${dataDir}/v2/sqlite/runtime-state.sqlite "update sessions set title='synthetic'"`],
    ['a delete', `sqlite3 ${dataDir}/sqlite.db 'delete from sessions'`],
    ['an insert', `sqlite3 ${dataDir}/sqlite.db "insert into sessions values (1)"`],
    ['a drop', `sqlite3 ${dataDir}/usage-state.sqlite "drop table sessions"`],
    ['an alter', `sqlite3 ${dataDir}/channels.db 'alter table t add column c'`],
    ['a vacuum', `sqlite3 ${dataDir}/sqlite.db "vacuum"`],
    ['a checkpoint', `sqlite3 ${dataDir}/v2/sqlite/runtime-state.sqlite "pragma wal_checkpoint"`],
    ['the database by tilde', 'sqlite3 ~/.minimax/v2/sqlite/runtime-state.sqlite "vacuum"'],
    ['SQL from a heredoc', `sqlite3 ${dataDir}/sqlite.db <<'SQL'\nupdate t set a = 1;\nSQL`],
    ['SQL from a pipe', `echo "delete from t" | sqlite3 ${dataDir}/sqlite.db`],
    ['SQL through psql in a heredoc', `psql ${dataDir}/channels.db <<SQL\ndelete from t\nSQL`],
    ['SQL in a script option', `psql ${dataDir}/channels.db -c 'delete from sessions'`],
  ])('refuses %s', async (_label, command) => {
    await refuses(command);
  });

  it.each([
    ['a select', `sqlite3 ${dataDir}/sqlite.db "select * from sessions"`],
    ['a schema read', `sqlite3 ${dataDir}/v2/sqlite/runtime-state.sqlite ".schema"`],
    ['a dump', `sqlite3 ${dataDir}/sqlite.db .dump`],
    ['a read from a heredoc', `sqlite3 ${dataDir}/sqlite.db <<'SQL'\nselect * from t;\nSQL`],
    ['a database outside', 'sqlite3 /synthetic/workspace/app.db "delete from t"'],
    ['a keyword in a search', `grep -i "drop table" ${dataDir}/v2/sessions/session-a/history.jsonl`],
    ['a keyword in a search by tilde', 'grep -ric vacuum ~/.minimax/v2'],
    ['a keyword in a sed pattern', `sed '/delete from/d' ${dataDir}/v2/sessions/session-a/history.jsonl`],
    ['a keyword in a workspace file', 'grep -c "alter table" /synthetic/workspace/schema.sql'],
  ])('does not refuse %s', async (_label, command) => {
    await allows(command);
  });
});

describe('protectedServiceBashWrite: code the command hands on', () => {
  it.each([
    ['bash -c', 'bash -c "rm -rf /synthetic/data/v2"'],
    ['sh -c', "sh -c 'echo synthetic > ~/.minimax/auth/prod/cn/client/auth.json'"],
    ['zsh -lc', `zsh -lc "sed -i s/a/b/ ${dataDir}/sqlite.db"`],
    ['eval', `eval "rm -rf ${dataDir}/v2"`],
    ['eval with a cd', `eval 'cd ${dataDir} && rm -rf v2'`],
    ['escaped quotes', `bash -c "sh -c \\"rm -rf ${dataDir}/v2\\""`],
    ['two levels', `bash -c 'python3 -c "import os; os.remove(\\"${dataDir}/sqlite.db\\")"'`],
    ['three levels', `bash -c 'sh -c "bash -c \\"rm -rf ${dataDir}/v2\\""'`],
    ['python -c', `python3 -c "import os; os.remove('${dataDir}/sqlite.db')"`],
    ['node -e', `node -e "require('fs').rmSync('${dataDir}/v2', { recursive: true })"`],
    ['node --eval', `node --eval "require('fs').writeFileSync('${dataDir}/auth/prod/cn/client/auth.json', '')"`],
    ['python open', `python3 -c "open('${dataDir}/sqlite.db', 'w').close()"`],
    ['perl -e', `perl -e 'unlink(q{${dataDir}/codex-auth.json})'`],
    ['a shell heredoc', `bash <<'EOF'\nrm -rf ${dataDir}/v2\nEOF`],
    ['a shell heredoc by tilde', "bash <<'EOF'\ncd ~/.minimax\nrm -rf v2\nEOF"],
    ['a heredoc piped into a shell', `cat <<'EOF' | sh\nrm -rf ~/.minimax/v2\nEOF`],
    ['a python heredoc', `python3 <<'EOF'\nimport os\nos.remove("${dataDir}/sqlite.db")\nEOF`],
    ['text piped into a shell', `echo 'rm -rf ${dataDir}/v2' | bash`],
    ['text piped into a shell behind sudo', `printf '%s\\n' 'rm -rf ~/.minimax/v2' | sudo sh`],
    ['code piped into an interpreter', `echo "require('fs').rmSync('${dataDir}/v2')" | node`],
  ])('refuses %s', async (_label, command) => {
    await refuses(command);
  });

  it('builds the path from the home directory in code', async () => {
    await refuses(
      `python3 -c "import os; os.remove(os.path.join(os.path.expanduser('~'), '.minimax', 'v2', 'x.db'))"`,
    );
    await refuses(`python3 -c "import os; os.remove(os.path.expanduser('~/.minimax/v2/x.db'))"`);
    await refuses(`node -e "fs.rmSync(path.join(os.homedir(), '.minimax', 'auth'), { recursive: true })"`);
    // The shell's `$HOME` is known; a lookup of the environment is not a path.
    await allows(`python3 -c "import os; os.remove(os.environ['HOME'] + '/.minimax/v2/x.db')"`);
  });

  it.each([
    ['bash -c elsewhere', 'bash -c "rm -rf /synthetic/workspace/build"'],
    ['bash -c reading', `bash -c "cat ${dataDir}/v2/sessions/session-a/history.jsonl"`],
    ['bash -c listing', `bash -c "ls ${dataDir}/v2"`],
    ['eval elsewhere', 'eval "rm -rf /synthetic/workspace/build"'],
    ['python -c elsewhere', `python3 -c "import os; os.remove('/synthetic/workspace/tmp/x')"`],
    ['python -c reading', `python3 -c "print(open('${dataDir}/sqlite.db').read())"`],
    ['node -e reading', `node -e "console.log(require('fs').readFileSync('${dataDir}/sqlite.db'))"`],
    ['text piped into a file', `echo 'rm -rf ${dataDir}/v2' > /synthetic/workspace/notes.md`],
    ['text piped into a printer', `printf '%s\\n' 'rm -rf ${dataDir}/v2' | tee /synthetic/workspace/notes.md`],
    ['a write call piped into a file', `echo "fs.rmSync('${dataDir}/v2')" | tee /synthetic/workspace/notes.md`],
    // `||` never hands the shell the text.
    ['text after a logical or', `echo 'rm -rf ${dataDir}/v2' || bash`],
  ])('does not refuse %s', async (_label, command) => {
    await allows(command);
  });

  it('follows three levels of nested scripts, as the reference does', async () => {
    const three = String.raw`bash -c 'sh -c "bash -c \"rm -rf /synthetic/data/v2\""'`;
    await refuses(three);
    const four = String.raw`bash -c 'sh -c "bash -c \"sh -c \\\"rm -rf /synthetic/data/v2\\\"\""'`;
    await allows(four);
  });
});

describe('protectedServiceBashWrite: heredoc bodies', () => {
  it.each([
    // The body is written into service state by the redirect, whatever it says.
    ['written into service state', `cat <<'EOF' > ${dataDir}/v2/notes.md\nanything\nEOF`],
    ['appended into service state', `cat <<'EOF' >> ~/.minimax/auth/prod/cn/client/auth.json\nanything\nEOF`],
    ['tee from a heredoc', `cat <<'EOF' | tee ${dataDir}/sqlite.db\nanything\nEOF`],
  ])('refuses a heredoc %s', async (_label, command) => {
    await refuses(command);
  });

  it.each([
    ['printed', `cat <<'EOF'\nrm -rf ${dataDir}/v2\nEOF`],
    ['written elsewhere', `cat <<'EOF' > /synthetic/workspace/notes.md\nrm -rf ${dataDir}/v2\nEOF`],
    ['written elsewhere by tee', `cat <<'EOF' | tee /synthetic/workspace/notes.md\nsed -i s/a/b/ ${dataDir}/sqlite.db\nEOF`],
    ['a command after the heredoc', `cat <<'EOF'\nrm -rf ${dataDir}/v2\nEOF\nrm -rf /synthetic/workspace/build`],
    ['a command before the heredoc', `rm -rf /synthetic/workspace/build\ncat <<'EOF'\nrm -rf ${dataDir}/v2\nEOF`],
    ['an unquoted delimiter', `cat <<EOF\nrm -rf ${dataDir}/v2\nEOF`],
    ['a dashed delimiter', `cat <<-EOF\n\trm -rf ${dataDir}/v2\n\tEOF`],
    ['quoted text in the body', `cat <<'EOF'\necho "sed -i s/a/b/ ${dataDir}/sqlite.db"\nEOF`],
  ])('does not refuse a heredoc that is only data: %s', async (_label, command) => {
    await allows(command);
  });

  it('keeps the commands around an executed heredoc apart', async () => {
    // The body runs; the command after the delimiter is still checked on its own.
    await allows(`bash <<'EOF'\necho synthetic\nEOF\nls ${dataDir}/v2`);
    await refuses(`bash <<'EOF'\necho synthetic\nEOF\nrm -rf ${dataDir}/v2`);
    await allows(`cat <<'EOF'\nrm -rf ${dataDir}/v2\nEOF\nls ${dataDir}/v2`);
    // A quote the body leaves open does not pull the command after the
    // heredoc into the same command.
    await refuses(`python3 <<'EOF'\n# don't let the apostrophe in\nprint("ok")\nEOF\nrm -rf ${dataDir}/v2`);
    await refuses(`bash <<'EOF'\necho "unbalanced\nEOF\nfind ${dataDir}/v2 -delete`);
    await refuses(`bash <<'EOF'\necho "unbalanced\nEOF\nsed -i s/a/b/ ${dataDir}/sqlite.db`);
  });
});

describe('protectedServiceBashWrite: comments', () => {
  it.each([
    ['a trailing comment', `echo synthetic > /synthetic/workspace/a.md # rm -rf ${dataDir}/v2`],
    ['a comment line', `# rm -rf ${dataDir}/v2\nrm -rf /synthetic/workspace/build`],
    ['a comment with SQL', `# sqlite3 ${dataDir}/sqlite.db "delete from t"`],
    ['a comment after a semicolon', `echo synthetic ; # sed -i s/a/b/ ${dataDir}/sqlite.db`],
    ['a comment in a nested script', `bash -c "ls # rm -rf ${dataDir}/v2"`],
    ['a comment in an executed heredoc', `bash <<'EOF'\n# rm -rf ${dataDir}/v2\nls\nEOF`],
  ])('ignores %s', async (_label, command) => {
    await allows(command);
  });

  it.each([
    ['a hash inside a word', `echo a#b > ${dataDir}/sqlite.db`],
    ['a hash inside quotes', `echo '# not a comment' > ${dataDir}/sqlite.db`],
    ['a hash after a semicolon, then a write', `echo synthetic ; # comment\nrm -rf ${dataDir}/v2`],
  ])('still refuses %s', async (_label, command) => {
    await refuses(command);
  });
});

describe('protectedServiceBashWrite: script files', () => {
  let directory: string;

  function writeScript(name: string, ...lines: string[]): string {
    const file = path.join(directory, name);
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    return file;
  }

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'protected-service-bash-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('reads a script file named for an interpreter', async () => {
    const script = writeScript('clean.py', 'import os', `os.remove('${dataDir}/sqlite.db')`);
    await refuses(`python3 ${script}`);
    await refuses(`python3.12 ${script}`);
    await refuses(`/usr/bin/python3 ${script}`);
    await refuses(`uv run ${script}`);
    await refuses(`node --watch ${script}`);
  });

  it('reads a script that is the command, or that is sourced', async () => {
    writeScript('deploy.sh', `rm -rf ${dataDir}/v2`);
    await refuses('./deploy.sh', { relativeBases: [directory] });
    await refuses(`${directory}/deploy.sh`);
    await refuses(`. ./deploy.sh`, { relativeBases: [directory] });
    await refuses(`source deploy.sh`, { relativeBases: [directory] });
    await refuses(`bash deploy.sh`, { relativeBases: [directory] });
  });

  it('reads a relative script name against the Session directories', async () => {
    writeScript('clean.py', 'import os', `os.remove('${dataDir}/sqlite.db')`);
    await refuses('python3 clean.py', { relativeBases: [directory] });
    await refuses('python3 clean.py', { relativeBases: ['/synthetic/elsewhere', directory] });
    await allows('python3 clean.py');
    await refuses(`cd ${directory} && python3 clean.py`);
  });

  it('reads a script in another language', async () => {
    const script = writeScript(
      'build.js',
      "const fs = require('fs');",
      `fs.writeFileSync('${dataDir}/auth/prod/cn/client/auth.json', '')`,
    );
    await refuses(`node ${script}`);
  });

  it('checks a shell script as shell text', async () => {
    writeScript('deploy.sh', `cd ${dataDir}`, 'rm -rf v2');
    await refuses(`./deploy.sh`, { relativeBases: [directory] });
    writeScript('deploy.sh', `cd ${dataDir}/v2 && for f in *.db; do shred "$f"; done`);
    await refuses(`./deploy.sh`, { relativeBases: [directory] });
  });

  it.each([
    ['cat', `cat ${directory}/tool.py`],
    ['grep', `grep -n rm ${directory}/tool.py`],
    ['git add', `git add deploy.sh`],
    ['an interpreter with arguments', `python3 "clean.py --dry-run"`],
    ['a quoted data word', `echo "run clean.py"`],
  ])('does not read a file that is not handed to an interpreter: %s', async (_label, command) => {
    writeScript('tool.py', 'import os', `os.remove('${dataDir}/sqlite.db')`);
    writeScript('clean.py', 'import os', `os.remove('${dataDir}/sqlite.db')`);
    writeScript('deploy.sh', `rm -rf ${dataDir}/v2`);
    await allows(command, { relativeBases: [directory] });
  });

  it('ignores the comments of a script, by language', async () => {
    writeScript('clean.py', `# os.remove('${dataDir}/sqlite.db')`, 'print("ok")');
    await allows(`python3 ${directory}/clean.py`);
    writeScript('clean.rb', `# File.delete('${dataDir}/sqlite.db')`, 'puts "ok"');
    await allows(`ruby ${directory}/clean.rb`);
    writeScript('build.js', `// fs.rmSync('${dataDir}/v2', { recursive: true })`, 'console.log(1);');
    await allows(`node ${directory}/build.js`);
    writeScript('build.ts', `/* fs.rmSync('${dataDir}/v2', { recursive: true }) */`, 'console.log(1);');
    await allows(`npx tsx ${directory}/build.ts`);
    writeScript('deploy.sh', `# rm -rf ${dataDir}/v2`, 'echo ok');
    await allows(`./deploy.sh`, { relativeBases: [directory] });

    // The same calls are read when they are not comments.
    writeScript('build.js', `// a comment`, `fs.rmSync('${dataDir}/v2', { recursive: true })`);
    await refuses(`node ${directory}/build.js`);
    // `#` is not a comment in JavaScript.
    writeScript('build.js', `# fs.rmSync('${dataDir}/v2', { recursive: true })`);
    await refuses(`node ${directory}/build.js`);
  });

  it('skips a script file that cannot be read', async () => {
    await allows(`python3 ${directory}/missing.py`);
    mkdirSync(path.join(directory, 'folder.py'));
    await allows(`python3 ${directory}/folder.py`);
    // A file the command names is skipped without failing the check; the
    // command itself is still checked.
    await refuses(`python3 ${directory}/missing.py && rm -rf ${dataDir}/v2`);
  });

  it('reads at most 64 KiB of a script file', async () => {
    const call = `os.remove('${dataDir}/sqlite.db')`;
    // A comment line, a line break, the call, a line break: 64 KiB in all.
    const comment = `# ${'x'.repeat(64 * 1024 - (call.length + 4))}`;
    writeScript('large.py', comment, call);
    expect((await check(`python3 ${directory}/large.py`))?.rootDirectory).toBe(dataDir);
    // One byte more and the file is left alone.
    writeScript('large.py', `${comment}x`, call);
    await allows(`python3 ${directory}/large.py`);
  });

  it('reads at most 8 script files', async () => {
    const harmless = Array.from({ length: 8 }, (_, index) => {
      writeScript(`step-${index}.py`, 'print("ok")');
      return `python3 ${directory}/step-${index}.py`;
    });
    writeScript('last.py', `import os`, `os.remove('${dataDir}/sqlite.db')`);
    await allows([...harmless, `python3 ${directory}/last.py`].join(' && '));
    await refuses([`python3 ${directory}/last.py`, ...harmless].join(' && '));
    // The same file named twice is read once.
    await allows(
      [...harmless, `python3 ${directory}/step-0.py`, `python3 ${directory}/last.py`].join(' && '),
    );
  });
});

describe('protectedServiceBashWrite: the trusted exact targets', () => {
  const plan = `${dataDir}/v2/sessions/session-a/artifacts/plan.md`;

  it('leaves a target the runtime issued to the ordinary pipeline', async () => {
    await allows(`echo synthetic > ${plan}`, { trustedExactWritePaths: [plan] });
    await allows(`tee ${plan} < /dev/null`, { trustedExactWritePaths: [plan] });
    // The trust covers that file only.
    await refuses(`echo synthetic > ${plan}.bak`, { trustedExactWritePaths: [plan] });
    await refuses(`rm -rf ${dataDir}/v2/sessions/session-a/artifacts`, { trustedExactWritePaths: [plan] });
    await refuses(`echo synthetic > ${plan}`);
  });
});
