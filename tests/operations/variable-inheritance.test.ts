import assert from 'node:assert';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { OperationValidator } from '../../src/cli/commands/validate';
import { defaultLintConfig } from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { BUILTIN_PRESETS } from '../../src/lib/lint/rules';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { parseOperation } from '../../src/operations/parser';
import { inheritedVariableNames } from '../../src/operations/variable-inheritance';
import { getFixturePath, parseFixture } from '../fixtures/fixtures';

// A sub-step is a step inside another one: it sees its parent's
// `variables:`, and its own add to them or win. Before, a sub-step's
// `${TARGET}` stayed literal in the manuals and the run (`validate` called
// it undefined), while lint and a rollback entry already resolved it.

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

/** One answer per prompt, sent once the CLI waits at it. */
function runSequenced(
  args: string[],
  inputs: string[],
  home: string,
): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(CLI, [INDEX, ...args], {
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
    });
    let out = '';
    let next = 0;
    let settle: NodeJS.Timeout | undefined;
    const answerWhenWaiting = () => {
      clearTimeout(settle);
      if (!/[>:\]] $/.test(out)) return;
      settle = setTimeout(() => {
        if (next < inputs.length) {
          child.stdin.write(`${inputs[next]}\n`);
          next += 1;
        } else {
          child.stdin.end();
        }
      }, 150);
    };
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      answerWhenWaiting();
    });
    child.stderr.on('data', (chunk) => {
      out += chunk.toString();
    });
    const kill = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', () => {
      clearTimeout(kill);
      clearTimeout(settle);
      resolve(out);
    });
  });
}

describe('a sub-step inherits its parent’s variables', () => {
  it('parse: the parent’s variables are in scope, the sub-step’s own win', async () => {
    const op = await parseFixture('substepInheritedVariables');
    const [drain, checks] = op.steps[0].sub_steps ?? [];
    assert.deepStrictEqual(drain.variables, { TARGET: 'node-1', PORT: '8080' });
    const check = checks.sub_steps?.[0];
    assert.deepStrictEqual(check?.variables, {
      TARGET: 'node-1',
      PORT: '9090',
    });
    assert.deepStrictEqual(
      [...inheritedVariableNames(drain)],
      ['TARGET', 'PORT'],
    );
    // PORT is the sub-sub-step's own: not inherited.
    assert.deepStrictEqual(
      [...inheritedVariableNames(check ?? {})],
      ['TARGET'],
    );
    // The parent's `variants.production.variables` reach the sub-steps.
    assert.strictEqual(drain.variants?.production?.variables?.TARGET, 'node-2');
    assert.strictEqual(
      check?.variants?.production?.variables?.PORT,
      '9090',
      'the sub-step’s own value still wins in that environment',
    );
    // A rollback entry gets its step's variables where it is used (the
    // owner as resolved for the environment, variant included), so they are
    // not copied in at parse time; a rollback sub-step inherits its entry's.
    assert.strictEqual(drain.rollback?.[0].variables, undefined);
    assert.deepStrictEqual(op.rollback?.steps[0].sub_steps?.[0].variables, {
      POOL: 'blue',
    });
  });

  it('manuals resolve it: --env (each env), multi-env and ADF', async () => {
    const op = await parseFixture('substepInheritedVariables');
    const staging = generateSingleEnvManual(op, 'staging', true);
    assert.match(staging, /Step 1\.1: Drain node-1/);
    assert.match(staging, /echo drain node-1 web-server/);
    assert.match(staging, /Check node-1 on 9090/);
    assert.match(staging, /echo check node-1 9090/);
    assert.match(staging, /echo undrain node-1/);
    const production = generateSingleEnvManual(op, 'production', true);
    assert.match(production, /echo drain node-2 api-gateway/);
    assert.match(production, /echo check node-2 9090/);
    assert.match(production, /echo undrain node-2/);
    const multi = generateManualWithMetadata(op, undefined, undefined, true);
    assert.match(
      multi,
      /`echo drain node-1 web-server` \| `echo drain node-2 api-gateway`/,
    );
    assert.match(multi, /echo point blue/);
    for (const md of [staging, production, multi]) {
      assert.doesNotMatch(md, /\$\{TARGET\}|\$\{PORT\}|\$\{POOL\}/);
    }
    const adf = generateADFString(op, undefined, 'production', true);
    assert.match(adf, /echo drain node-2 api-gateway/);
    assert.match(adf, /echo check node-2 9090/);
    assert.doesNotMatch(adf, /\$\{TARGET\}/);
  });

  it('validate: an inherited name is defined; a parent’s broken chain is reported once', async () => {
    const result = await new OperationValidator().validateFile(
      getFixturePath('substepInheritedVariables'),
      { strict: true, quiet: true },
    );
    assert.deepStrictEqual(
      result.warnings.filter((w) => /TARGET|PORT|POOL/.test(w)),
      [],
    );

    const dir = mkdtempSync(join(tmpdir(), 'samaritan-inherit-'));
    try {
      const file = join(dir, 'chain.yaml');
      writeFileSync(
        file,
        [
          'name: Chain',
          'version: 1.0.0',
          'description: A parent variable with a broken reference',
          'environments:',
          '  - name: staging',
          '    description: Staging',
          '    variables: { APP: web-server }',
          'steps:',
          '  - name: Parent',
          '    instruction: Do it',
          '    variables: { HOST: "${APP}.${MISSING}" }',
          '    sub_steps:',
          '      - name: Child',
          '        command: echo ${HOST}',
          '      - name: Child two',
          '        variables: { PORT: "80" }',
          '        command: echo ${HOST}:${PORT}',
          '',
        ].join('\n'),
      );
      const chain = await new OperationValidator().validateFile(file, {
        quiet: true,
      });
      const hits = chain.warnings.filter((w) => /HOST/.test(w));
      assert.deepStrictEqual(hits.length, 1, hits.join('\n'));
      assert.match(hits[0], /step "Parent"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lint: a parent’s literal value is reported on the parent only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-inherit-'));
    try {
      const file = join(dir, 'foreign.yaml');
      writeFileSync(
        file,
        [
          'name: Foreign',
          'version: 1.0.0',
          'description: A literal production value in a staging-only parent',
          'environments:',
          '  - name: staging',
          '    description: Staging',
          '    variables: { HOST: staging.example.com }',
          '  - name: production',
          '    description: Production',
          '    variables: { HOST: production.example.com }',
          'steps:',
          '  - name: Parent',
          '    when: [staging]',
          '    command: echo parent',
          '    variables: { URL: "https://production.example.com" }',
          '    sub_steps:',
          '      - name: Child',
          '        command: curl ${URL}',
          '',
        ].join('\n'),
      );
      const findings = lintOperation(await parseOperation(file), {
        operationFile: file,
        config: {
          ...defaultLintConfig(),
          rules: { ...BUILTIN_PRESETS['samaritan:all'] },
        },
      });
      const foreign = findings.filter(
        (f) => f.ruleId === 'env/foreign-reference',
      );
      assert.strictEqual(foreign.length, 1, JSON.stringify(foreign, null, 2));
      assert.match(JSON.stringify(foreign[0]), /Parent/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('run: a sub-step’s heading and command use its parent’s variables', () => {
  let dir: string;
  let home: string;
  let op: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-inherit-run-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-inherit-home-'));
    op = join(dir, 'op.yaml');
    copyFileSync(getFixturePath('substepInheritedVariables'), op);
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('production: the variant’s value, in the run, events and report', async () => {
    const out = await runSequenced(
      ['run', op, '--env', 'production'],
      ['', '', '', '', ''],
      home,
    );
    assert.match(out, /Drain node-2/);
    assert.match(out, /echo drain node-2 api-gateway/);
    assert.match(out, /echo check node-2 9090/);
    assert.doesNotMatch(out, /\$\{TARGET\}/);

    const runs = join(dir, '.samaritan-runs');
    const runDir = join(runs, readdirSync(runs)[0]);
    const start = JSON.parse(
      readFileSync(join(runDir, 'events.jsonl'), 'utf8').split('\n')[0],
    );
    assert.deepStrictEqual(
      start.steps.map((s: { name: string }) => s.name),
      [
        'Rotate api-gateway',
        'Drain node-2',
        'Checks on node-2',
        'Check node-2 on 9090',
      ],
    );
    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.match(report, /## Step 1\.1: Drain node-2/);
    assert.match(report, /## Step 1\.2\.1: Check node-2 on 9090/);
  });
});
