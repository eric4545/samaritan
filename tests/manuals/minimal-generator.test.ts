import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { generateMinimalManual } from '../../src/manuals/minimal-generator';
import { parseOperation } from '../../src/operations/parser';

const dir = mkdtempSync(join(tmpdir(), 'sam-minimal-'));
after(() => rmSync(dir, { recursive: true, force: true }));

async function parseYaml(yaml: string) {
  const file = join(dir, `op-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, `version: 1.0.0\n${yaml}`);
  return parseOperation(file);
}

describe('generate manual --minimal (generateMinimalManual)', () => {
  it('renders the example exactly: heading, raw command, expect, rollback', async () => {
    const op = await parseOperation('examples/minimal-manual.yaml');
    assert.strictEqual(
      generateMinimalManual(op, 'staging'),
      [
        '# Confirm the pods are running before the restart.',
        'kubectl get pods -n web-staging -l app=web-server',
        '### expect contains: Running',
        '',
        '# Restart deployment',
        'kubectl rollout restart deployment/web-server -n web-staging',
        '### rollback',
        'kubectl rollout undo deployment/web-server -n web-staging',
        '',
        '# Verify the restart',
        '',
        '## Wait for the rollout',
        'kubectl rollout status deployment/web-server -n web-staging --timeout=300s',
        '### expect contains: successfully rolled out',
        '',
        '## Check ready replicas',
        "kubectl get deployment web-server -n web-staging -o jsonpath='{.status.readyReplicas}'",
        '### expect equals 2',
        '',
      ].join('\n'),
    );
  });

  it('has no code fences, tables, front matter, labels or step numbers', async () => {
    const op = await parseOperation('examples/deployment.yaml');
    const md = generateMinimalManual(op, 'production');
    for (const banned of [
      '```',
      '| ---',
      '---\n',
      '**',
      'Step 1',
      '- [ ]',
      '🔄',
    ]) {
      assert.ok(!md.includes(banned), `output contains ${banned}`);
    }
  });

  it('keeps only the selected environment: `when:` steps for others drop out', async () => {
    const op = await parseOperation('examples/minimal-manual.yaml');
    assert.ok(
      !generateMinimalManual(op, 'staging').includes('Announce'),
      'production-only step hidden in staging',
    );
    assert.ok(
      generateMinimalManual(op, 'production').includes(
        '# Announce in the production channel\nPost "web-server restarted" in the release channel.',
      ),
      'production-only step and its instruction shown in production',
    );
  });

  it('heading is the first line of the description, else the name', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s }]
steps:
  - name: Named only
    command: echo a
  - name: Has description
    description: |
      First line wins.
      Second line is dropped.
    command: echo b
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(md.includes('# Named only\necho a'));
    assert.ok(md.includes('# First line wins.\necho b'));
    assert.ok(!md.includes('Second line'));
  });

  it('multi-line commands stay raw lines; an authored fence is stripped', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s }]
steps:
  - name: Multi
    command: |
      kubectl get pods \\
        -n web
  - name: Fenced
    command: |
      \`\`\`bash
      echo fenced
      \`\`\`
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(md.includes('# Multi\nkubectl get pods \\\n  -n web\n'));
    assert.ok(md.includes('# Fenced\necho fenced'));
    assert.ok(!md.includes('```'));
  });

  it('one `### expect` line per check; multi-line checks stay one line', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s }]
steps:
  - name: Array expect
    command: curl -s https://example.com/health
    expect:
      - contains: ok
      - not_contains: error
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(
      md.includes(
        '### expect contains: ok\n### expect does not contain: error',
      ),
      md,
    );
  });

  it('a script step is one runnable line, not the inlined file', async () => {
    const op = await parseOperation('examples/deployment-with-scripts.yaml');
    const md = generateMinimalManual(op, 'staging');
    assert.ok(md.includes('bash ./scripts/deploy.sh'), md);
    assert.ok(!md.includes('#!/bin/bash'));
  });

  it('honours substitute_vars: false and step variables', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s, variables: { HOST: staging.example.com } }]
steps:
  - name: Resolved
    variables: { PORT: 8080 }
    command: curl http://\${HOST}:\${PORT}/
  - name: Literal
    options: { substitute_vars: false }
    command: echo \${HOST}
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(md.includes('curl http://staging.example.com:8080/'), md);
    assert.ok(md.includes('echo ${HOST}'), md);
  });

  it('operation-level rollback steps go under a final `# rollback`', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s }, { name: production, description: p }]
steps:
  - name: Deploy
    command: kubectl apply -f deploy.yaml
rollback:
  steps:
    - command: kubectl rollout undo deployment/web-server
    - command: echo production only
      when: [production]
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(
      md.endsWith('# rollback\nkubectl rollout undo deployment/web-server\n'),
      md,
    );
  });

  it('step-level rollback sub-steps and their `when:` are walked', async () => {
    const op = await parseYaml(`
name: t
environments: [{ name: staging, description: s }, { name: production, description: p }]
steps:
  - name: Deploy
    command: kubectl apply -f deploy.yaml
    rollback:
      - name: Undo
        sub_steps:
          - command: kubectl rollout undo deployment/web-server
          - command: echo production only
            when: [production]
`);
    const md = generateMinimalManual(op, 'staging');
    assert.ok(
      md.includes('### rollback\nkubectl rollout undo deployment/web-server'),
      md,
    );
    assert.ok(!md.includes('production only'));
  });

  describe('code blocks in description and instruction', () => {
    const yaml = `
name: t
environments: [{ name: staging, description: s, variables: { NS: web-staging } }]
steps:
  - name: Desc starts with fence
    description: |
      \`\`\`bash
      kubectl get pods
      \`\`\`
    command: echo a
  - name: Desc text then fence
    description: |
      Check the pods first:
      \`\`\`bash
      kubectl get pods -n \${NS}
      \`\`\`
      Look for Running.
    command: echo b
  - name: Instruction with fence
    instruction: |
      Run this on the bastion:
      \`\`\`bash
      kubectl rollout restart deployment/web-server -n \${NS}
      \`\`\`
      Then wait 2 minutes.
  - name: Rollback instruction with fence
    command: echo c
    rollback:
      - instruction: |
          Undo:
          ~~~sh
          kubectl rollout undo deployment/web-server -n \${NS}
          ~~~
`;

    it('never writes a fence marker anywhere', async () => {
      const md = generateMinimalManual(await parseYaml(yaml), 'staging');
      assert.ok(!md.includes('```'), md);
      assert.ok(!md.includes('~~~'), md);
    });

    it('a description that is only a code block falls back to the name; its code is kept', async () => {
      const md = generateMinimalManual(await parseYaml(yaml), 'staging');
      assert.ok(
        md.includes('# Desc starts with fence\nkubectl get pods\necho a\n'),
        md,
      );
    });

    it('heading is the first prose line; code in the description is kept as raw lines', async () => {
      const md = generateMinimalManual(await parseYaml(yaml), 'staging');
      assert.ok(
        md.includes(
          '# Check the pods first:\nkubectl get pods -n web-staging\necho b\n',
        ),
        md,
      );
      assert.ok(!md.includes('Look for Running.'), 'later prose is dropped');
    });

    it('instruction code blocks lose their fences, keep their lines (step and rollback)', async () => {
      const md = generateMinimalManual(await parseYaml(yaml), 'staging');
      assert.ok(
        md.includes(
          'Run this on the bastion:\nkubectl rollout restart deployment/web-server -n web-staging\nThen wait 2 minutes.',
        ),
        md,
      );
      assert.ok(
        md.includes(
          '### rollback\nUndo:\nkubectl rollout undo deployment/web-server -n web-staging',
        ),
        md,
      );
    });
  });

  describe('bug-hunt regressions', () => {
    const env =
      'environments: [{ name: staging, description: s, variables: { NS: web-staging, ENV_NAME: staging } }, { name: production, description: p }]';

    it('keeps a command line that starts with a fence marker but is content', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Comment
    command: |
      curl -X POST https://example.com/notes -d "Output:
      ~~~
      ok
      ~~~"
  - name: Heredoc
    command: |
      cat <<'EOF2' > notes.md
      \`\`\`
      code
      \`\`\`
      EOF2
`);
      const md = generateMinimalManual(op, 'staging');
      assert.ok(
        md.includes(
          '# Comment\ncurl -X POST https://example.com/notes -d "Output:\n~~~\nok\n~~~"\n',
        ),
        md,
      );
      assert.ok(
        md.includes(
          "# Heredoc\ncat <<'EOF2' > notes.md\n```\ncode\n```\nEOF2\n",
        ),
        md,
      );
    });

    it('a fence wrapping the whole command is still stripped', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Wrapped
    command: |
      \`\`\`bash
      echo wrapped
      \`\`\`
`);
      assert.ok(
        generateMinimalManual(op, 'staging').includes(
          '# Wrapped\necho wrapped\n',
        ),
      );
    });

    it('rollback entries keep their expect and confirm (step and plan)', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Deploy
    command: kubectl apply -n \${NS} -f app.yaml
    rollback:
      - command: kubectl rollout undo deployment/web-server -n \${NS}
        expect:
          contains: rolled back
        confirm: Dashboard green?
rollback:
  steps:
    - command: echo global
      expect: global-done
`);
      const md = generateMinimalManual(op, 'staging');
      assert.ok(
        md.includes(
          '### rollback\nkubectl rollout undo deployment/web-server -n web-staging\n### expect contains: rolled back\n### confirm Dashboard green?\n',
        ),
        md,
      );
      assert.ok(
        md.endsWith('# rollback\necho global\n### expect global-done\n'),
        md,
      );
    });

    it('confirm shows the bare question, no label or suffix', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Check
    command: echo ok
    confirm:
      prompt: Error rate below 1%?
      result: required
`);
      assert.ok(
        generateMinimalManual(op, 'staging').includes(
          '### confirm Error rate below 1%?\n',
        ),
      );
    });

    it('a multi-line expect value keeps every line, escaped onto one line', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Multi
    command: printf 'line-one\\nline-two\\n'
    expect:
      equals: |
        line-one
        line-two
  - name: Leading newline
    command: echo x
    expect:
      contains: "\\nsecond-line-only"
`);
      const md = generateMinimalManual(op, 'staging');
      assert.ok(md.includes('### expect equals line-one\\nline-two\n'), md);
      assert.ok(md.includes('### expect contains: \\nsecond-line-only\n'), md);
    });

    it('retry is not shown as a check', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Poll
    command: curl -s https://example.com/health
    expect:
      contains: ok
      retry: { max: 3, interval: 5s }
`);
      const md = generateMinimalManual(op, 'staging');
      assert.ok(md.includes('### expect contains: ok\n'), md);
      assert.ok(!md.includes('retry'), md);
    });

    it('script paths resolve variables like the run does', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Env script
    script: scripts/\${ENV_NAME}.sh
`);
      assert.ok(
        generateMinimalManual(op, 'staging').includes(
          'bash scripts/staging.sh',
        ),
      );
    });

    it('no empty "### rollback" when every rollback sub-step is for another env', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Deploy
    command: echo deploy
    rollback:
      - name: prod-only group
        sub_steps:
          - command: echo prod-only-undo
            when: [production]
`);
      assert.strictEqual(
        generateMinimalManual(op, 'staging'),
        '# Deploy\necho deploy\n',
      );
    });

    it('keeps gates: "### if <condition>" and "### approval <approvers>"', async () => {
      const op = await parseYaml(`
name: t
${env}
steps:
  - name: Approval gate
    type: approval
    approval:
      required: true
      approvers: [alice, bob]
  - name: Conditional
    if: \${ENV_NAME} == staging
    command: echo only-if
`);
      const md = generateMinimalManual(op, 'staging');
      assert.ok(md.includes('# Approval gate\n### approval alice, bob\n'), md);
      assert.ok(
        md.includes('# Conditional\n### if staging == staging\necho only-if\n'),
        md,
      );
    });
  });
});
