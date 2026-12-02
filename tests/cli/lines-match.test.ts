import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const CLI = 'node_modules/.bin/tsx';
const INDEX = 'src/cli/index.ts';
const EXAMPLE = 'examples/expect-lines-match.yaml';

function runCli(args: string[]) {
  const result = spawnSync(CLI, [INDEX, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    status: result.status,
  };
}

const dir = mkdtempSync(join(tmpdir(), 'samaritan-lines-match-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

const op = (linesMatch: string, sample: string) => `name: lines-match
version: 1.0.0
description: x
common_variables:
  APP: web-server
environments:
  - name: staging
    description: s
steps:
  - name: Read the restore
    command: curl -fsS https://backup.example.com/restores/\${APP}
    expect:
      lines_match:
${linesMatch}
    evidence:
      results:
        staging:
          - type: command_output
            content: |
${sample
  .split('\n')
  .map((l) => `              ${l}`)
  .join('\n')}
`;

const GOOD_TEMPLATES =
  "        - 'restore id: ${APP}-restore-<timestamp>'\n        - 'status: <word>'";

describe('lines_match: an unknown placeholder stops every command at load', () => {
  const bad = () =>
    write(
      'bad.yaml',
      op(
        "        - 'restore id: ${APP}-restore-<timestmp>'",
        'restore id: web-server-restore-202601011130',
      ),
    );

  for (const [label, args, status] of [
    ['validate', ['validate'], 1],
    ['lint', ['lint'], 2],
    ['generate manual', ['generate', 'manual', '--output', '/dev/null'], 1],
    ['run --mock', ['run', '--env', 'staging', '--mock'], 1],
  ] as const) {
    it(`${label} refuses it and names the placeholder`, () => {
      const file = bad();
      const r = runCli(
        label === 'generate manual'
          ? ['generate', 'manual', file, '--output', join(dir, 'x.md')]
          : [...args.slice(0, 1), file, ...args.slice(1)],
      );
      assert.strictEqual(r.status, status, r.out);
      assert.match(r.out, /unknown placeholder <timestmp>/, r.out);
    });
  }
});

describe('lines_match: run --mock', () => {
  it('passes the example', () => {
    const r = runCli(['run', EXAMPLE, '--env', 'staging', '--mock']);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /2 passed, 0 failed/);
  });

  it('reports pass or fail per template, with the pattern on failure', () => {
    const file = write(
      'short.yaml',
      op(GOOD_TEMPLATES, 'restore id: web-server-restore\nstatus: completed'),
    );
    const r = runCli(['run', file, '--env', 'staging', '--mock']);
    assert.strictEqual(r.status, 1, r.out);
    assert.match(
      r.out,
      /❌ a line matches: restore id: web-server-restore-<timestamp>/,
    );
    assert.match(r.out, /✅ a line matches: status: <word>/);
    assert.match(
      r.out,
      /pattern: \^\(\?:restore\\s\+id:\\s\+web-server-restore-\(\?:\[0-9\]\{12,14\}\)\)\$/,
    );
  });
});

describe('lines_match: manuals print the template verbatim', () => {
  const file = () =>
    write(
      'manual.yaml',
      op(GOOD_TEMPLATES, 'restore id: web-server-restore-202601011130'),
    );

  it('Markdown --env (code span, ${VAR} resolved), multi-env table', () => {
    const f = file();
    const one = join(dir, 'one.md');
    runCli([
      'generate',
      'manual',
      f,
      '--env',
      'staging',
      '--resolve-vars',
      '--output',
      one,
    ]);
    const md = readFileSync(one, 'utf8');
    assert.ok(
      md.includes(
        '- [ ] a line matches: `restore id: web-server-restore-<timestamp>`',
      ),
      md,
    );
    const all = join(dir, 'all.md');
    runCli(['generate', 'manual', f, '--output', all]);
    assert.ok(
      readFileSync(all, 'utf8').includes(
        'a line matches: `restore id: ${APP}-restore-<timestamp>`',
      ),
    );
  });

  it('Confluence (monospace, wiki markup escaped) and ADF (plain text)', () => {
    const f = file();
    const wiki = join(dir, 'c.txt');
    runCli(['generate', 'manual', f, '-f', 'confluence', '--output', wiki]);
    assert.ok(
      readFileSync(wiki, 'utf8').includes(
        'a line matches: {{restore id: $\\{APP\\}\\-restore\\-<timestamp>}}',
      ),
    );
    const adf = join(dir, 'a.json');
    runCli(['generate', 'manual', f, '-f', 'adf', '--output', adf]);
    assert.ok(
      readFileSync(adf, 'utf8').includes(
        'a line matches: restore id: ${APP}-restore-<timestamp>',
      ),
    );
  });

  it('never prints the compiled pattern in a manual', () => {
    const f = file();
    const one = join(dir, 'p.md');
    runCli(['generate', 'manual', f, '--env', 'staging', '--output', one]);
    assert.ok(!readFileSync(one, 'utf8').includes('[0-9]{12,14}'));
  });
});

describe('expect/token-from-command after ${VAR} substitution', () => {
  it('warns when the value appears only in the resolved command', () => {
    const file = write(
      'echo.yaml',
      `name: echo
version: 1.0.0
description: x
common_variables:
  APP: web-server
environments:
  - name: staging
    description: s
steps:
  - name: List snapshots
    command: aws ec2 describe-snapshots --no-cli-pager --filters Name=tag:app,Values=\${APP}
    expect:
      contains: web-server
`,
    );
    const v = runCli(['validate', file]);
    assert.match(
      v.out,
      /expect-lint: step "List snapshots" \(expect\.contains\): "web-server" appears in the step's command once \$\{VAR\} is resolved \(staging\)/,
    );
    const l = runCli(['lint', file]);
    assert.match(l.out, /expect\/token-from-command/);
  });
});
