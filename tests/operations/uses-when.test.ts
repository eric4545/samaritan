import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { diffEnvironments } from '../../src/lib/environment-diff';
import { defaultLintConfig, type LintConfig } from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { intersectWhen } from '../../src/operations/import-scope';
import { parseOperation } from '../../src/operations/parser';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const FRAGMENT = `- name: Upload
  command: echo upload
- name: Checksum
  when: production
  command: echo checksum
`;

/** An operation (dev, staging, production) next to `frag.yaml`. */
function write(body: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'samaritan-uses-when-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries({
    'frag.yaml': FRAGMENT,
    ...files,
  }))
    writeFileSync(join(dir, name), text);
  const file = join(dir, 'op.yaml');
  writeFileSync(
    file,
    `name: Uses when
version: 1.0.0
description: x
environments: [{ name: dev }, { name: staging }, { name: production }]
${body}`,
  );
  return file;
}
const parse = (body: string, files?: Record<string, string>) =>
  parseOperation(write(body, files));
const scopes = (steps: { name?: string; when?: string[] }[] | undefined) =>
  (steps ?? []).map((s) => [s.name, s.when]);
const lint = async (
  file: string,
  config: LintConfig = defaultLintConfig(),
  env?: string,
) =>
  lintOperation(await parseOperation(file), {
    operationFile: file,
    config,
    env,
  }).map((f) => ({
    id: f.ruleId,
    at: f.location && `${f.location.line}:${f.location.column}`,
    message: f.message,
  }));

describe('when: on a uses: entry', () => {
  it('scopes every imported step, and never as an empty list', async () => {
    // `when: []` would mean every environment: the production-only step has to
    // leave the list instead.
    const op = await parse(`steps:
  - uses: ./frag.yaml
    when: [dev, staging]
`);
    assert.deepEqual(scopes(op.steps), [['Upload', ['dev', 'staging']]]);
  });

  it('takes the short form, and leaves a plain import as it was', async () => {
    const op = await parse(`steps:
  - uses: ./frag.yaml
    when: production
  - uses: ./frag.yaml
`);
    assert.deepEqual(scopes(op.steps), [
      ['Upload', ['production']],
      ['Checksum', ['production']],
      ['Upload', undefined],
      ['Checksum', ['production']],
    ]);
  });

  it('narrows through nested imports and inside sub_steps', async () => {
    const op = await parse(
      `steps:
  - uses: ./outer.yaml
    when: [dev, production]
  - name: Block
    sub_steps:
      - uses: ./frag.yaml
        when: dev
`,
      { 'outer.yaml': '- uses: ./frag.yaml\n  when: [staging, production]\n' },
    );
    assert.deepEqual(scopes(op.steps.slice(0, 2)), [
      ['Upload', ['production']],
      ['Checksum', ['production']],
    ]);
    assert.deepEqual(scopes(op.steps[2].sub_steps), [['Upload', ['dev']]]);
  });

  it('works on step-level and operation-level rollback imports', async () => {
    const op = await parse(`steps:
  - name: Deploy
    command: echo deploy
    rollback:
      - uses: ./frag.yaml
        when: dev
rollback:
  steps:
    - uses: ./frag.yaml
      when: [staging]
`);
    assert.deepEqual(scopes(op.steps[0].rollback), [['Upload', ['dev']]]);
    assert.deepEqual(scopes(op.rollback?.steps), [['Upload', ['staging']]]);
    const md = generateSingleEnvManual(op, 'production');
    assert.ok(!md.includes('echo upload'), md);
  });

  it('combines with groups: on the same entry', async () => {
    const file = write(`groups: [{ name: web }, { name: api }]
steps:
  - name: Common
    command: echo common
  - uses: ./frag.yaml
    groups: [web]
    when: dev
`);
    const web = await parseOperation(file, { group: 'web' });
    const api = await parseOperation(file, { group: 'api' });
    assert.deepEqual(scopes(web.steps), [
      ['Common', undefined],
      ['Upload', ['dev']],
    ]);
    assert.deepEqual(scopes(api.steps), [['Common', undefined]]);
  });

  it('rejects an empty or malformed list, as on a plain step', async () => {
    for (const when of ['[]', '5', '[1]'])
      await assert.rejects(
        parse(`steps:\n  - uses: ./frag.yaml\n    when: ${when}\n`),
        /when|uses/i,
      );
  });

  it('no manual shows the command in a left-out environment', async () => {
    const op = await parse(`steps:
  - uses: ./frag.yaml
    when: [dev, staging]
`);
    const table = generateManualWithMetadata(op);
    assert.match(table, /Upload.*\| `echo upload` \| `echo upload` \| — \|/);
    for (const out of [
      generateSingleEnvManual(op, 'production'),
      generateConfluenceContent(op, false, false, 'production'),
      generateADFString(op, undefined, 'production'),
    ]) {
      assert.ok(!out.includes('echo upload'), out);
      assert.match(out, /runs only in dev, staging/);
    }
  });
});

describe('a rollback list means the same wherever it is written', () => {
  // `uses:` with `when:`, a bare command and foreach, as one YAML list.
  const LIST = (indent: string) =>
    [
      '- uses: ./frag.yaml',
      '  when: [dev, production]',
      '- echo bare',
      '- name: Undo',
      '  command: echo undo ${X}',
      '  foreach: { var: X, values: [a, b] }',
    ]
      .map((line) => indent + line)
      .join('\n');
  const EXPECTED = ['echo upload', 'echo checksum', 'echo bare'];

  const PLACES: Record<
    string,
    [body: string, pick: (op: Awaited<ReturnType<typeof parse>>) => unknown]
  > = {
    'step rollback': [
      `steps:\n  - name: S\n    command: echo s\n    rollback:\n${LIST('      ')}\n`,
      (op) => op.steps[0].rollback,
    ],
    'sub_steps of a step rollback entry': [
      `steps:\n  - name: S\n    command: echo s\n    rollback:\n      - name: Block\n        sub_steps:\n${LIST('          ')}\n`,
      (op) => op.steps[0].rollback?.[0].sub_steps,
    ],
    'sub_steps two levels down in the operation rollback': [
      `steps:\n  - echo s\nrollback:\n  steps:\n    - name: Block\n      sub_steps:\n        - name: Inner\n          sub_steps:\n${LIST('            ')}\n`,
      (op) => op.rollback?.steps?.[0].sub_steps?.[0].sub_steps,
    ],
    'variants.<env>.rollback': [
      `steps:\n  - name: S\n    command: echo s\n    variants:\n      production:\n        rollback:\n${LIST('          ')}\n`,
      (op) => op.steps[0].variants?.production.rollback,
    ],
    'sub_steps in variants.<env>.rollback': [
      `steps:\n  - name: S\n    command: echo s\n    variants:\n      production:\n        rollback:\n          - name: Block\n            sub_steps:\n${LIST('              ')}\n`,
      (op) => op.steps[0].variants?.production.rollback?.[0].sub_steps,
    ],
  };

  for (const [place, [body, pick]] of Object.entries(PLACES))
    it(place, async () => {
      const file = write(body);
      const op = await parseOperation(file);
      const list = pick(op) as {
        command?: string;
        when?: string[];
        variables?: Record<string, unknown>;
      }[];
      assert.deepEqual(
        list.map((s) => s.command),
        [...EXPECTED, 'echo undo a', 'echo undo b'],
      );
      assert.deepEqual(
        list.map((s) => s.when),
        [
          ['dev', 'production'],
          ['production'],
          undefined,
          undefined,
          undefined,
        ],
      );
      assert.deepEqual(
        list.slice(3).map((s) => s.variables?.X),
        ['a', 'b'],
      );
      const manual = generateSingleEnvManual(op, 'production');
      const table = generateManualWithMetadata(op);
      const adf = generateADFString(op);
      const wiki = generateConfluenceContent(op);
      for (const command of EXPECTED)
        for (const out of [manual, table, adf, wiki])
          assert.ok(out.includes(command), `${command}\n${out}`);
      assert.ok(
        !(await lint(file)).some((f) => f.id === 'rollback/empty'),
        'nothing was lost',
      );
    });

  it('drops another group and rejects an unknown one at every depth', async () => {
    const body = (group: string) => `groups: [{ name: web }, { name: api }]
steps:
  - name: S
    command: echo s
    rollback:
      - name: Block
        sub_steps:
          - name: Web only
            groups: [web]
            command: echo web
          - uses: ./frag.yaml
            groups: [${group}]
`;
    const op = await parseOperation(write(body('api')), { group: 'web' });
    assert.deepEqual(
      op.steps[0].rollback?.[0].sub_steps?.map((s) => s.name),
      ['Web only'],
    );
    await assert.rejects(
      parse(body('nope')),
      /Unknown group\(s\) nope|validation/,
    );
  });

  it('locates a finding in the file it was written in', async () => {
    const found = await lint(
      write(
        'steps:\n  - name: S\n    command: echo s\n    variants:\n      production:\n        rollback:\n          - name: Block\n            sub_steps:\n              - uses: ./typo.yaml\n',
        { 'typo.yaml': '- name: T\n  command: echo t\n  when: prod\n' },
      ),
    );
    const hit = found.find((f) => f.id === 'flow/when-undeclared');
    assert.equal(hit?.at, '3:3', JSON.stringify(found));
  });
});

describe('intersectWhen', () => {
  it('no list or an empty one is every environment', () => {
    assert.deepEqual(intersectWhen(undefined, ['a']), ['a']);
    assert.deepEqual(intersectWhen([], ['a']), ['a']);
    assert.deepEqual(intersectWhen(['a'], undefined), ['a']);
    assert.deepEqual(intersectWhen(['a', 'b'], ['b', 'c']), ['b']);
    assert.deepEqual(intersectWhen(['a'], ['b']), []);
  });
});

describe('a when: that cannot be right stops every command', () => {
  const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
  const INDEX = join(process.cwd(), 'src/cli/index.ts');
  const cli = (...args: string[]) =>
    spawnSync(CLI, [INDEX, ...args], { encoding: 'utf8', timeout: 60_000 });
  const UNDECLARED = 'steps:\n  - uses: ./frag.yaml\n    when: [dev, prod]\n';

  it('validate exits 1 on an undeclared environment, --strict or not', () => {
    const file = write(UNDECLARED);
    for (const args of [[], ['--strict']]) {
      const result = cli('validate', file, ...args);
      assert.equal(result.status, 1, result.stdout);
      assert.match(
        result.stdout + result.stderr,
        /names 'prod', not declared under `environments:`/,
      );
    }
  });

  it('generate and run refuse it too', () => {
    const file = write(UNDECLARED);
    for (const args of [
      ['generate', 'manual', file],
      ['run', file, '--env', 'dev'],
    ])
      assert.notEqual(cli(...args).status, 0, args.join(' '));
  });

  it('validate exits 0 with a warning when a step is left out', () => {
    const result = cli(
      'validate',
      write('steps:\n  - uses: ./frag.yaml\n    when: dev\n'),
    );
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /flow\/uses-leaves-out.*"Checksum"/);
  });

  it('names an outer typo that an inner import would hide', async () => {
    await assert.rejects(
      parse('steps:\n  - uses: ./outer.yaml\n    when: prod\n', {
        'outer.yaml': '- uses: ./prod.yaml\n  when: dev\n',
        'prod.yaml': '- name: P\n  when: production\n  command: echo p\n',
      }),
      (e: { errors?: { message: string }[] }) =>
        /names 'prod'/.test(e.errors?.[0].message ?? ''),
    );
  });

  it('checks a list in an imported file, after with: is filled in', async () => {
    const files = {
      'nested.yaml': 'steps:\n  - uses: ./frag.yaml\n    when: ${WHEN}\n',
    };
    const withWhen = (value: string) =>
      parse(
        `steps:\n  - uses: ./nested.yaml\n    with: { WHEN: ${value} }\n`,
        files,
      );
    for (const bad of ['[]', '5', 'true', '{ a: 1 }', '[1]', '""', '[""]'])
      await assert.rejects(withWhen(bad), /validation failed|when/i, bad);
    for (const good of ['[dev, staging]', 'dev'])
      assert.equal((await withWhen(good)).steps[0].when?.[0], 'dev');
    await assert.rejects(
      parse('steps:\n  - uses: ./empty.yaml\n', {
        'empty.yaml': '- uses: ./frag.yaml\n  when: []\n',
      }),
    );
  });

  it('a ${VAR} nothing fills in is an error', async () => {
    await assert.rejects(
      parse(
        'common_variables: { ENVS: dev }\nsteps:\n  - uses: ./frag.yaml\n    when: ${ENVS}\n',
      ),
      (e: { errors?: { message: string }[] }) =>
        /still holds '\$\{ENVS\}'/.test(e.errors?.[0].message ?? ''),
    );
  });
});

describe('when: on a uses: entry under a foreach', () => {
  const LOOP = 'foreach: { var: T, values: [dev, production] }';

  it('is compared after the loop variable has its value', async () => {
    // Compared earlier, `[production]` and `["${T}"]` share nothing and the
    // checksum step was gone from both items.
    const op = await parse(`steps:
  - name: Target
    ${LOOP}
    sub_steps:
      - uses: ./frag.yaml
        when: ["\${T}"]
`);
    assert.deepEqual(scopes(op.steps[0].sub_steps), [['Upload', ['dev']]]);
    assert.deepEqual(scopes(op.steps[1].sub_steps), [
      ['Upload', ['production']],
      ['Checksum', ['production']],
    ]);
    assert.ok(!JSON.stringify(op).includes('importScopes'));
  });

  it('also in a rollback', async () => {
    const op = await parse(`steps:
  - name: S
    command: echo s
    rollback:
      - name: Undo
        ${LOOP}
        sub_steps:
          - uses: ./frag.yaml
            when: \${T}
`);
    assert.deepEqual(
      op.steps[0].rollback?.map((r) => scopes(r.sub_steps)),
      [
        [['Upload', ['dev']]],
        [
          ['Upload', ['production']],
          ['Checksum', ['production']],
        ],
      ],
    );
  });

  it('a loop value that is no environment is an error', async () => {
    await assert.rejects(
      parse(`steps:
  - name: Target
    foreach: { var: T, values: [dev, prod] }
    sub_steps:
      - uses: ./frag.yaml
        when: \${T}
`),
    );
  });
});

describe('variants on an imported step', () => {
  it('apply only where the import lets the step run', async () => {
    const op = await parse(
      'steps:\n  - uses: ./var.yaml\n    when: [dev, production]\n',
      {
        'var.yaml': `- name: V
  command: echo base
  variants:
    staging: { command: echo staging-only }
    production:
      command: echo prod-only
      rollback:
        - uses: ./frag.yaml
          when: production
`,
      },
    );
    assert.match(
      generateManualWithMetadata(op),
      /V.*\| `echo base` \| — \| `echo prod-only` \|/,
    );
    const staging = generateSingleEnvManual(op, 'staging');
    assert.ok(!staging.includes('echo'), staging);
    const production = generateSingleEnvManual(op, 'production');
    assert.ok(production.includes('echo prod-only'));
    assert.ok(production.includes('echo checksum'));
  });
});

describe('lint on a uses: entry', () => {
  it('an undeclared name in a shared file is a finding, not an error', async () => {
    // The file may serve another operation that declares `qa`.
    const found = await lint(
      write('steps:\n  - uses: ./outer.yaml\n', {
        'outer.yaml': '- uses: ./plain.yaml\n  when: [dev, qa]\n',
        'plain.yaml': '- name: P\n  command: echo p\n',
      }),
    );
    assert.deepEqual(
      found.map((f) => [f.id, f.at]),
      [['flow/when-undeclared', '2:3']],
    );
    assert.match(found[0].message, /names 'qa'/);
  });

  it('still reports a bad name in the file that the import filtered away', async () => {
    const found = await lint(
      write('steps:\n  - uses: ./typo.yaml\n    when: [dev, staging]\n', {
        'typo.yaml':
          '- name: Kept\n  when: [dev, stagin]\n  command: echo a\n- name: Dropped\n  when: prod\n  command: echo b\n',
      }),
    );
    const messages = found
      .filter((f) => f.id === 'flow/when-undeclared')
      .map((f) => f.message)
      .join('\n');
    assert.match(messages, /"Kept".*'stagin'/);
    assert.match(messages, /"Dropped".*'prod'/);
  });

  it('names each step an import leaves out, and only then', async () => {
    const leavesOut = async (body: string, files?: Record<string, string>) =>
      (await lint(write(body, files)))
        .filter((f) => f.id === 'flow/uses-leaves-out')
        .map((f) => f.message);
    const [partial] = await leavesOut(
      'steps:\n  - uses: ./frag.yaml\n    when: [dev, staging]\n',
    );
    assert.match(partial, /leaves out "Checksum" \(production\)/);
    const prod = {
      'prod.yaml': '- name: P\n  when: production\n  command: echo p\n',
    };
    const [all] = await leavesOut(
      'steps:\n  - uses: ./prod.yaml\n    when: dev\n',
      prod,
    );
    assert.match(all, /leaves no step that runs/);
    assert.deepEqual(
      await leavesOut(
        'steps:\n  - uses: ./prod.yaml\n    when: production\n',
        prod,
      ),
      [],
    );
  });

  it('sees that a kept step runs in no declared environment', async () => {
    // [dev, qa] and [qa] share `qa`, which this operation does not have.
    const found = await lint(
      write('steps:\n  - uses: ./outer.yaml\n', {
        'outer.yaml': '- uses: ./qa.yaml\n  when: [dev, qa]\n',
        'qa.yaml': '- name: Q\n  when: qa\n  command: echo q\n',
      }),
    );
    assert.ok(
      found.some(
        (f) =>
          f.id === 'flow/uses-leaves-out' && /leaves no step/.test(f.message),
      ),
      JSON.stringify(found),
    );
  });

  it('warns on keys the import does not read, not on its label', async () => {
    const found = await lint(
      write(`steps:
  - name: Upload block
    description: label only
    uses: ./frag.yaml
    x-note: mine
    wehn: [dev]
    if: failure()
  - name: Deploy
    command: echo deploy
    expect: deploy
    rollback:
      - uses: ./frag.yaml
        pic: alice
`),
    );
    const unused = found.filter((f) => f.id === 'compat/unused-field');
    assert.deepEqual(
      unused.map((f) => f.at),
      ['10:5', '11:5', '17:9'],
    );
    assert.match(unused[0].message, /did you mean `when`/);
    assert.match(unused[1].message, /`if:` on a `uses:` entry does nothing/);
  });

  it('a declared environment is not "undeclared" in a per-environment pass', async () => {
    // Before: `lint --env dev` (and any `environments:` override) compared
    // `when:` with the environments of that pass only.
    const file = write(
      'steps:\n  - name: S\n    command: echo s\n    when: [dev, production]\n',
    );
    assert.deepEqual(await lint(file, defaultLintConfig(), 'dev'), []);
    const split: LintConfig = {
      ...defaultLintConfig(),
      overrides: [
        {
          environments: ['production'],
          layers: [{ rules: { 'aws/no-pager': 'off' } }],
        },
      ] as unknown as LintConfig['overrides'],
    };
    assert.deepEqual(await lint(file, split), []);
  });
});

describe('a sub-step under a step when: leaves out', () => {
  const BODY = `steps:
  - name: Block
    when: [dev, staging]
    sub_steps:
      - name: Child
        command: echo child
        sub_steps:
          - name: Grandchild
            command: echo grandchild
      - name: Never
        when: production
        command: echo never
`;

  it('has no command in that column of the Markdown table', async () => {
    const md = generateManualWithMetadata(await parse(BODY));
    assert.match(md, /Child.*\| `echo child` \| `echo child` \| — \|/);
    assert.match(
      md,
      /Grandchild.*\| `echo grandchild` \| `echo grandchild` \| — \|/,
    );
    assert.ok(!md.includes('echo never'), md);
    assert.match(md, /Never.*none of its parent step's environments/);
  });

  it('nor in Confluence and ADF', async () => {
    const op = await parse(BODY);
    for (const out of [generateConfluenceContent(op), generateADFString(op)]) {
      assert.equal(out.split('echo child').length - 1, 2, out);
      assert.equal(out.split('echo grandchild').length - 1, 2, out);
      assert.ok(!out.includes('echo never'), out);
    }
  });

  it('and diff lists it for the environment it runs in', async () => {
    const report = diffEnvironments(await parse(BODY), 'dev', 'production');
    assert.deepEqual(
      report.entries.map((e) => [e.path, e.status]),
      [
        ['1', 'envA-only'],
        ['1.1', 'envA-only'],
        ['1.1.1', 'envA-only'],
      ],
    );
  });
});

describe('a run of an import with when:', () => {
  const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
  const INDEX = join(process.cwd(), 'src/cli/index.ts');

  it('counts, records and reports only the steps of its environment', () => {
    const file = write(`steps:
  - uses: ./frag.yaml
    when: [dev, staging]
  - name: Finish
    command: echo finish
`);
    const dir = join(file, '..');
    const result = spawnSync(
      'bash',
      [
        '-c',
        `(sleep 2; printf '\\n'; sleep 2) | HOME="$0/home" timeout 60 "$1" "$2" run "$3" --env production --mode manual`,
        dir,
        CLI,
        INDEX,
        file,
      ],
      { encoding: 'utf8', timeout: 90_000 },
    );
    assert.match(result.stdout, /Steps: 1 \(1 only for other environments\)/);
    assert.match(result.stdout, /\[Step 2 · 1\/1\] MANUAL: Finish/);
    assert.ok(!result.stdout.includes('echo upload'), result.stdout);
    const runs = join(dir, '.samaritan-runs');
    const runDir = join(runs, readdirSync(runs)[0]);
    const [start] = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.type === 'session_start');
    assert.equal(start.total_steps, 1);
    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.match(report, /Steps completed.*1\/1/);
    assert.ok(!report.includes('echo upload'), report);
  });
});
