import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { dump } from 'js-yaml';
import { isShellcheckAvailable } from '../../src/lib/shell-lint';

const CLI = 'node_modules/.bin/tsx';
const INDEX = 'src/cli/index.ts';

function runCli(args: string[]): {
  stdout: string;
  stderr: string;
  status: number | null;
} {
  const result = spawnSync(CLI, [INDEX, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  };
}

describe('validate --lint', () => {
  it('validates a clean example and reports lint status', () => {
    const result = runCli(['validate', 'examples/deployment.yaml', '--lint']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /Operation validation passed/);

    if (isShellcheckAvailable()) {
      // When shellcheck IS available, the example should lint cleanly (no
      // shell-lint warnings) and the skip notice must NOT appear.
      assert.ok(!result.stdout.includes('shell-lint skipped'));
    } else {
      // Otherwise the graceful skip notice is printed and validation still passes.
      assert.match(result.stdout, /shell-lint skipped: shellcheck not found/);
    }
  });

  it('does not run shell-lint without the --lint flag', () => {
    const result = runCli(['validate', 'examples/deployment.yaml']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('shell-lint'));
  });
});

describe('validate variable warnings', () => {
  it('does not warn about shell parameter-expansion guards like ${X:?}', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-shell-guard-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Shell Guard Test
version: 1.0.0
environments:
  - name: staging
    variables:
      SERVICE: web
steps:
  - name: Restart
    type: manual
    command: |
      POD=$(kubectl get pods -l app=\${SERVICE} -o name | head -1)
      kubectl delete "\${POD:?no pod found}"
`,
    );
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(
      !result.stdout.includes('POD'),
      `must not warn about \${POD:?}, got: ${result.stdout}`,
    );
  });
});

describe('validate regex-lint', () => {
  function writeOp(expectYaml: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-regex-lint-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Regex Lint Test
version: 1.0.0
environments:
  - name: default
steps:
  - name: Check
    type: manual
    command: echo hi
    expect:
${expectYaml}
`,
    );
    return file;
  }

  it('fails validation on an invalid regex pattern', () => {
    const file = writeOp('      matches: "[unterminated"');
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /regex-lint:.*invalid regex/);
  });

  it('warns (but passes) on a ReDoS-prone pattern', () => {
    const file = writeOp('      any_line_matches: "(a+)+$"');
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /regex-lint:.*catastrophic/);
  });

  it('promotes a ReDoS-prone pattern to an error under --strict', () => {
    const file = writeOp('      any_line_matches: "(a+)+$"');
    const result = runCli(['validate', file, '--strict']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /regex-lint:.*catastrophic/);
  });
});

describe('validate expect-lint ($VAR in expect)', () => {
  function writeOp(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-expect-lint-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Expect Lint Test
version: 1.0.0
environments:
  - name: default
${body}
steps:
  - name: Who
    type: manual
    command: echo $USER
    expect:
      contains: $USER
`,
    );
    return file;
  }

  it('warns that a bare $VAR in expect is compared literally', () => {
    const result = runCli(['validate', writeOp('')]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /expect-lint: step "Who" \(expect\.contains\): "\$USER" is compared literally/,
    );
  });

  it('stays quiet when $VAR names an operation variable (resolved at verify)', () => {
    const result = runCli([
      'validate',
      writeOp('common_variables:\n  USER: deployer'),
    ]);
    assert.strictEqual(result.status, 0, result.stderr);
    // (The self-match lint still fires: `$USER` is in `echo $USER` too.)
    assert.doesNotMatch(result.stdout, /is compared literally/);
  });
});

describe('validate expect-lint (self-match, bare number)', () => {
  function writeOp(steps: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-expect-match-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Expect Match Test
version: 1.0.0
environments:
  - name: default
steps:
${steps}`,
    );
    return file;
  }

  it('warns when expect.contains also appears in the command', () => {
    const result = runCli([
      'validate',
      writeOp(`  - name: Build
    type: manual
    command: npm run build && ls -la dist/main.js
    expect:
      contains: dist/main.js
`),
    ]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /expect-lint: step "Build" \(expect\.contains\): "dist\/main\.js" also appears in the step's command/,
    );
  });

  it('warns on a bare number in contains', () => {
    const result = runCli([
      'validate',
      writeOp(`  - name: Count
    type: manual
    command: kubectl get deploy web -o jsonpath='{.status.readyReplicas}'
    expect:
      contains: '2'
`),
    ]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /expect-lint: step "Count" \(expect\.contains\): 2 is a substring check/,
    );
  });
});

describe('validate --strict evidence recommendation', () => {
  it('counts evidence.required on sub-steps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-strict-evidence-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Strict Evidence
version: 1.0.0
environments:
  - name: default
steps:
  - name: Deploy group
    type: manual
    sub_steps:
      - name: Deploy app
        type: manual
        command: ./deploy.sh
        evidence:
          required: true
`,
    );
    const result = runCli(['validate', file, '--strict']);
    assert.doesNotMatch(result.stdout, /No steps require evidence collection/);
  });
});

describe('validate built-in variable shadowing', () => {
  function writeOp(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-builtin-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(file, body);
    return file;
  }

  it('warns when a user variable shadows a built-in run-time variable', () => {
    const file = writeOp(`name: Shadow Test
version: 1.0.0
common_variables:
  CURRENT_DATE: not-a-date
environments:
  - name: staging
    description: Staging
    variables: {}
steps:
  - name: Step
    type: manual
    command: echo hi
`);
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /CURRENT_DATE.*shadows a built-in/);
  });

  it('does not warn "not defined" for built-ins used but not declared', () => {
    const file = writeOp(`name: Builtin Use
version: 1.0.0
environments:
  - name: staging
    description: Staging
    variables: {}
steps:
  - name: Step
    type: manual
    command: echo \${CURRENT_DATE}
`);
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(
      !result.stdout.includes(
        "Variable 'CURRENT_DATE' used in steps but not defined",
      ),
      'built-in use must not trigger an undefined-variable warning',
    );
  });

  it('does not warn "not defined" for a name a step captures', () => {
    const file = writeOp(`name: Capture Use
version: 1.0.0
environments:
  - name: staging
    description: Staging
    variables: {}
steps:
  - name: Read replicas
    type: manual
    command: kubectl get deployment web-server -o jsonpath='{.spec.replicas}'
    capture:
      OLD_REPLICAS:
        line: last
  - name: Restore replicas
    type: manual
    command: kubectl scale deployment web-server --replicas=\${OLD_REPLICAS}
  - name: Nested
    type: manual
    sub_steps:
      - name: Read image
        type: manual
        command: kubectl get deployment web-server -o name
        capture:
          OLD_IMAGE:
            line: last
  - name: Use image
    type: manual
    command: echo \${OLD_IMAGE}
`);
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /OLD_REPLICAS.*not defined/);
    assert.doesNotMatch(result.stdout, /OLD_IMAGE.*not defined/);
  });

  it('still warns for a name nothing defines or captures', () => {
    const file = writeOp(`name: Missing Use
version: 1.0.0
environments:
  - name: staging
    description: Staging
    variables: {}
steps:
  - name: Use it
    type: manual
    command: echo \${NOT_CAPTURED}
    capture:
      OTHER:
        line: last
`);
    const result = runCli(['validate', file]);
    assert.match(
      result.stdout,
      /Variable 'NOT_CAPTURED' used in steps but not defined in environment 'staging'/,
    );
  });
});

describe('validate step ID uniqueness', () => {
  it('errors once per repeated ID, naming every step that carries it', () => {
    const result = runCli([
      'validate',
      'tests/fixtures/operations/invalid/duplicate-step-id.yaml',
    ]);
    assert.strictEqual(result.status, 1);
    const lines = result.stdout
      .split('\n')
      .filter((l) => l.includes('Duplicate step ID'));
    assert.deepStrictEqual(
      lines.map((l) => l.trim()),
      ['Duplicate step ID: deploy (steps 1, 3)'],
    );
  });

  it('does not flag unique IDs', () => {
    const result = runCli(['validate', 'examples/deployment-with-needs.yaml']);
    assert.strictEqual(result.status, 0, result.stdout);
    assert.ok(!result.stdout.includes('Duplicate step ID'));
  });
});

describe('validate step dependencies (needs)', () => {
  it('errors on a dependency cycle', () => {
    const result = runCli([
      'validate',
      'tests/fixtures/operations/invalid/needs-cycle.yaml',
    ]);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /dependency cycle/);
  });

  it('errors on a forward reference (needing a later step)', () => {
    const result = runCli([
      'validate',
      'tests/fixtures/operations/invalid/needs-forward-ref.yaml',
    ]);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /depends on a later step/);
  });

  it('fails on an unknown dependency (it can never be met)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Unknown Dep
version: 1.0.0
environments:
  - name: staging
    description: Staging
steps:
  - name: A
    type: manual
    needs: [ghost]
    command: echo a
`,
    );
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stdout, /dependency 'ghost' not found/);
  });

  it('promotes an unknown dependency to an error under --strict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-strict-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Unknown Dep Strict
version: 1.0.0
environments:
  - name: staging
    description: Staging
steps:
  - name: A
    type: manual
    needs: [ghost]
    command: echo a
`,
    );
    const result = runCli(['validate', file, '--strict']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /dependency 'ghost' not found/);
  });

  it('fails on a dependency `when:` leaves out, per env, and on a rollback entry needing a forward step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-scope-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      `name: Needs Scope
version: 1.0.0
environments:
  - name: staging
    description: Staging
  - name: production
    description: Production
steps:
  - name: prod-only-derive
    type: manual
    when: [production]
    command: echo derive
  - name: uses-it
    type: manual
    needs: [prod-only-derive]
    command: echo use
    rollback:
      - name: undo
        needs: [prod-only-derive]
        command: echo undo
`,
    );
    const result = runCli(['validate', file]);
    assert.strictEqual(result.status, 1);
    assert.match(
      result.stdout,
      /\[staging\] Step 2 \(uses-it\): needs 'prod-only-derive', which does not run in staging \(when: \[production\]\)/,
    );
    assert.ok(!result.stdout.includes('[production] Step 2'), result.stdout);
    assert.match(
      result.stdout,
      /Step 2 \(uses-it\) rollback, entry 1 \(undo\): needs 'prod-only-derive', a step of the forward flow/,
    );
  });

  it('accepts a valid backward chain including a foreach dependency', () => {
    const result = runCli([
      'validate',
      'tests/fixtures/operations/features/step-needs.yaml',
    ]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /validation passed/);
  });
});

describe('validate run.tmux_session / run.default_session (wiring)', () => {
  // The rules themselves are unit-tested in tests/lib/run-config-lint.test.ts;
  // these two spawns only prove `validate` reports them.
  it('the tmux-session-name example validates clean', () => {
    const result = runCli(['validate', 'examples/tmux-session-name.yaml']);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(!result.stdout.includes('run.'), result.stdout);
  });

  it('an undeclared default_session fails validation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-tmux-name-'));
    const file = join(dir, 'op.yaml');
    writeFileSync(
      file,
      readFileSync('examples/tmux-session-name.yaml', 'utf-8').replace(
        'default_session: remote',
        'default_session: wrok',
      ),
    );
    try {
      const result = runCli(['validate', file]);
      assert.notStrictEqual(result.status, 0);
      assert.match(
        result.stdout,
        /run\.default_session "wrok" is not declared in sessions: \(declared: remote, local\)/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('validate: a sub-step gets the checks a top-level step gets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-validate-substep-'));
  /** Validate `steps`, once at top level and once under a section. */
  const both = (steps: object[]) =>
    (['top', 'sub'] as const).map((pos) => {
      const file = join(
        dir,
        `${pos}-${Math.random().toString(36).slice(2)}.yaml`,
      );
      const placed =
        pos === 'top'
          ? steps
          : [
              {
                name: 'Section',
                type: 'manual',
                instruction: 'Group',
                sub_steps: steps,
              },
            ];
      writeFileSync(
        file,
        dump({
          name: 'Sub-step checks',
          version: '1.0.0',
          description: 'One check at two positions',
          environments: [{ name: 'staging' }],
          steps: placed,
        }),
      );
      return runCli(['validate', '--strict', file]);
    });

  it('duplicate ids are an error at any depth, named by step number', () => {
    const [top, sub] = both([
      { id: 'same', name: 'A', type: 'manual', instruction: 'a' },
      { id: 'same', name: 'B', type: 'manual', instruction: 'b' },
    ]);
    assert.strictEqual(top.status, 1);
    assert.match(top.stdout, /Duplicate step ID: same \(steps 1, 2\)/);
    assert.strictEqual(sub.status, 1, sub.stdout);
    assert.match(sub.stdout, /Duplicate step ID: same \(steps 1\.1, 1\.2\)/);
  });

  it('per-step warnings name the sub-step by its number', () => {
    const [top, sub] = both([
      {
        name: 'Capture',
        type: 'manual',
        instruction: 'Do it',
        evidence: { required: true },
        rollback: [{}],
      },
    ]);
    for (const [out, label] of [
      [top.stdout, '1'],
      [sub.stdout, '1.1'],
    ]) {
      assert.ok(
        out.includes(
          `Step ${label} (Capture): evidence required but no evidence types specified`,
        ),
        out,
      );
      assert.ok(
        out.includes(
          `Step ${label} (Capture): rollback entry 1 has no command, script, instruction or sub-steps`,
        ),
        out,
      );
    }
  });

  it('an undefined ${VAR} in a sub-step is reported', () => {
    for (const r of both([
      { name: 'Echo', type: 'manual', command: 'echo ${MISSING_VAR}' },
    ]))
      assert.match(
        r.stdout,
        /Variable 'MISSING_VAR' used in steps but not defined in environment 'staging'/,
      );
  });

  it("'phase' on a sub-step is a warning: only top-level steps are grouped by phase", () => {
    const [top, sub] = both([
      { name: 'Phased', type: 'manual', instruction: 'x', phase: 'postflight' },
    ]);
    assert.ok(!top.stdout.includes("'phase' is read on top-level steps only"));
    assert.match(
      sub.stdout,
      /Step 1\.1 \(Phased\): 'phase' is read on top-level steps only/,
    );
    assert.strictEqual(sub.status, 0, 'a warning, not an error');
  });

  it('-v counts every step, sub-steps included, like the run banner', () => {
    const r = runCli(['validate', '-v', 'examples/needs-substep.yaml']);
    assert.strictEqual(r.status, 0, r.stdout);
    assert.match(r.stdout, /🔧 Steps: 7 \(3 top-level\)/);
  });

  after(() => rmSync(dir, { recursive: true, force: true }));
});
