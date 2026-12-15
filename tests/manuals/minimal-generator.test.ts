import assert from 'node:assert';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { generateSingleEnvManual } from '../../src/manuals/generator';
import { generateMinimalManual } from '../../src/manuals/minimal-generator';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';

const dir = mkdtempSync(join(tmpdir(), 'sam-minimal-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const ENVIRONMENTS =
  'environments: [{ name: staging, description: s, variables: { NS: web-staging, ENV_NAME: staging, HOST: staging.example.com } }, { name: production, description: p }]';

/** The staging minimal manual of an operation whose `steps:` (and `rollback:`) are `body`. */
async function renderStaging(body: string): Promise<string> {
  const file = join(dir, `op-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, `name: t\nversion: 1.0.0\n${ENVIRONMENTS}\n${body}`);
  return generateMinimalManual(await parseOperation(file), 'staging');
}

/** CommonMark closing fence for `fence`: indented ≤ 3, only its character, as long. */
function isCloser(line: string, fence: string, maxIndent = 3): boolean {
  const body = line.trimStart();
  if (line.length - body.length > maxIndent) return false;
  const t = body.trimEnd();
  return t.length >= fence.length && [...t].every((c) => c === fence[0]);
}

/**
 * The lines of a minimal manual outside its fences that are not a heading, a
 * `###` line or a numbered item: what a reader would take for a command.
 * Fails on a fence that is never closed.
 */
function plainLinesOutsideFences(md: string): string[] {
  const plain: string[] = [];
  let open: string | undefined;
  for (const line of md.split('\n')) {
    if (open) {
      if (isCloser(line, open)) open = undefined;
      continue;
    }
    const opener = /^(`{3,}|~{3,})/.exec(line);
    if (opener) open = opener[1];
    else if (!/^(\s*$|#{1,3} |\d+[.)] )/.test(line)) plain.push(line);
  }
  assert.strictEqual(open, undefined, `unclosed fence in:\n${md}`);
  return plain;
}

/** What every command line becomes in `commandsAsSentinel`. */
const COMMAND_SENTINEL = 'sam-command-line';
const SCRIPT_SENTINEL = 'sam-script.sh';
const SHELL_OPENER = /^(\s*)(`{3,}|~{3,})\s*(?:bash|sh|shell|zsh|ksh)\b/i;

/** `text` with the content of every closed shell-tagged block replaced by the sentinel. */
function shellBlocksAsSentinel(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = SHELL_OPENER.exec(lines[i]);
    if (!m || (m[2][0] === '`' && lines[i].slice(m[0].length).includes('`'))) {
      continue;
    }
    const indent = m[1].length;
    let close = i + 1;
    while (close < lines.length && !isCloser(lines[close], m[2], indent + 3)) {
      close++;
    }
    if (close === lines.length) continue; // unclosed: prose
    for (let k = i + 1; k < close; k++) lines[k] = `${m[1]}${COMMAND_SENTINEL}`;
    i = close;
  }
  return lines.join('\n');
}

/**
 * The operation with every command replaced by a sentinel line: `command`
 * and the content of shell-tagged blocks in instructions and descriptions
 * become `sam-command-line`, `script` becomes `sam-script.sh`, everywhere
 * (steps, sub-steps, variants, rollbacks). The shell blocks keep their tag,
 * so they still go through the generator's shell path.
 */
function commandsAsSentinel<T>(value: T): T {
  if (Array.isArray(value)) return value.map(commandsAsSentinel) as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'command' && typeof v === 'string') out[key] = COMMAND_SENTINEL;
    else if (key === 'script' && typeof v === 'string')
      out[key] = SCRIPT_SENTINEL;
    else if (
      (key === 'instruction' || key === 'description') &&
      typeof v === 'string'
    ) {
      out[key] = shellBlocksAsSentinel(v);
    } else out[key] = commandsAsSentinel(v);
  }
  return out as T;
}

describe('generate manual --minimal (generateMinimalManual)', () => {
  it('renders the example exactly: heading, raw command, expect, rollback', async () => {
    const op = await parseOperation('examples/minimal-manual.yaml');
    assert.strictEqual(
      generateMinimalManual(op, 'staging'),
      [
        '# 1. Check current pods',
        '### note Confirm the pods are running before the restart.',
        'kubectl get pods -n web-staging -l app=web-server',
        '### expect contains: Running',
        '',
        '# 2. Restart deployment',
        'kubectl rollout restart deployment/web-server -n web-staging',
        '### rollback',
        'kubectl rollout undo deployment/web-server -n web-staging',
        '',
        '# 3. Verify the restart',
        '',
        '## 3.1. Wait for the rollout',
        'kubectl rollout status deployment/web-server -n web-staging --timeout=300s',
        '### expect contains: successfully rolled out',
        '',
        '## 3.2. Check ready replicas',
        "kubectl get deployment web-server -n web-staging -o jsonpath='{.status.readyReplicas}'",
        '### expect equals 2',
        '',
      ].join('\n'),
    );
  });

  it('a shell-only runbook has no code fences, tables, front matter, labels or step numbers', async () => {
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
      generateMinimalManual(op, 'production').endsWith(
        [
          '# 4. Announce in the production channel',
          '1. Post this message in the release channel:',
          '```',
          '<!here> web-server restarted in web-production',
          '[Change] [OPS-0000](https://tickets.example.com/browse/OPS-0000)',
          '```',
          '2. Reply in the same thread once the error rate is back to normal.',
          '',
        ].join('\n'),
      ),
      'production-only step shown in production, its message fenced',
    );
  });

  it("heading is the step number and name; the description's first line is a `### note`", async () => {
    const md = await renderStaging(`
steps:
  - name: Named only
    command: echo a
  - name: Has description
    description: |
      First line wins.
      Second line is dropped.
    command: echo b
`);
    assert.ok(md.includes('# 1. Named only\necho a'), md);
    assert.ok(
      md.includes('# 2. Has description\n### note First line wins.\necho b'),
      md,
    );
    assert.ok(!md.includes('Second line'));
  });

  it('multi-line commands stay raw lines; an authored fence is stripped', async () => {
    const md = await renderStaging(`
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
    assert.ok(md.includes('# 1. Multi\nkubectl get pods \\\n  -n web\n'));
    assert.ok(md.includes('# 2. Fenced\necho fenced'));
    assert.ok(!md.includes('```'));
  });

  it('one `### expect` line per check; multi-line checks stay one line', async () => {
    const md = await renderStaging(`
steps:
  - name: Array expect
    command: curl -s https://example.com/health
    expect:
      - contains: ok
      - not_contains: error
`);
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
    const md = await renderStaging(`
steps:
  - name: Resolved
    variables: { PORT: 8080 }
    command: curl http://\${HOST}:\${PORT}/
  - name: Literal
    options: { substitute_vars: false }
    command: echo \${HOST}
`);
    assert.ok(md.includes('curl http://staging.example.com:8080/'), md);
    assert.ok(md.includes('echo ${HOST}'), md);
  });

  it('operation-level rollback steps go under a final `# rollback`', async () => {
    const md = await renderStaging(`
steps:
  - name: Deploy
    command: kubectl apply -f deploy.yaml
rollback:
  steps:
    - command: kubectl rollout undo deployment/web-server
    - command: echo production only
      when: [production]
`);
    assert.ok(
      md.endsWith('# rollback\nkubectl rollout undo deployment/web-server\n'),
      md,
    );
  });

  it('step-level rollback sub-steps and their `when:` are walked', async () => {
    const md = await renderStaging(`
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
    assert.ok(
      md.includes('### rollback\nkubectl rollout undo deployment/web-server'),
      md,
    );
    assert.ok(!md.includes('production only'));
  });

  describe("step numbers (the --env manual's and the run's labels)", () => {
    it('a step `when:` leaves out keeps its number: the others do not shift', async () => {
      const md = await renderStaging(`
steps:
  - name: First
    command: echo one
  - name: Production only
    when: [production]
    command: echo prod
  - name: Third
    command: echo three
    sub_steps:
      - name: Prod sub
        when: [production]
        command: echo prod-sub
      - name: Staging sub
        command: echo staging-sub
        sub_steps:
          - name: Deeper
            command: echo deeper
`);
      assert.strictEqual(
        md,
        [
          '# 1. First',
          'echo one',
          '',
          '# 3. Third',
          'echo three',
          '',
          '## 3.2. Staging sub',
          'echo staging-sub',
          '',
          '## 3.2.1. Deeper',
          'echo deeper',
          '',
        ].join('\n'),
      );
    });

    it('the name resolves its variables; a multi-line name stays one line', async () => {
      const md = await renderStaging(`
steps:
  - name: Deploy to \${NS}
    variables: { PORT: 8080 }
    command: echo deploy
  - name: |
      Check port
      \${PORT}
    variables: { PORT: 9090 }
    command: echo check
`);
      assert.ok(md.includes('# 1. Deploy to web-staging\n'), md);
      assert.ok(md.includes('# 2. Check port 9090\n'), md);
    });

    it('numbers match the `--env` manual for every example and environment', async () => {
      const files = readdirSync('examples').filter((f) => f.endsWith('.yaml'));
      let checked = 0;
      for (const file of files) {
        let op: Operation;
        try {
          op = await parseOperation(join('examples', file));
        } catch {
          continue;
        }
        for (const env of op.environments ?? []) {
          const minimal = [
            ...generateMinimalManual(op, env.name).matchAll(
              /^#{1,2} (\d+(?:\.\d+)*)\. /gm,
            ),
          ].map((m) => m[1]);
          // The --env manual also lists a step `when:` leaves out, as a
          // one-line `(not in <env>)` entry; the minimal manual leaves it
          // out. The steps both print carry the same numbers.
          const single = [
            ...generateSingleEnvManual(op, env.name).matchAll(
              /^#+ Step (\d+(?:\.\d+)*): .*$/gm,
            ),
          ]
            .filter((m) => !m[0].endsWith(`(not in ${env.name})`))
            .map((m) => m[1]);
          assert.deepStrictEqual(minimal, single, `${file} [${env.name}]`);
          checked++;
        }
      }
      assert.ok(checked > 20, `only ${checked} manuals checked`);
    });
  });

  describe('code blocks in description and instruction', () => {
    let md: string;
    before(async () => {
      md = await renderStaging(`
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
`);
    });

    it('a shell-tagged block is commands: no fence marker is written', async () => {
      assert.ok(!md.includes('```'), md);
      assert.ok(!md.includes('~~~'), md);
    });

    it('a description that is only a code block adds no note; its code is kept', async () => {
      assert.ok(
        md.includes('# 1. Desc starts with fence\nkubectl get pods\necho a\n'),
        md,
      );
    });

    it("the description's first prose line is a note; its code is kept as raw lines", async () => {
      assert.ok(
        md.includes(
          '# 2. Desc text then fence\n### note Check the pods first:\nkubectl get pods -n web-staging\necho b\n',
        ),
        md,
      );
      assert.ok(!md.includes('Look for Running.'), 'later prose is dropped');
    });

    it('instruction shell blocks stay plain lines; the prose around them is a `### note` (step and rollback)', async () => {
      assert.ok(
        md.includes(
          '### note Run this on the bastion:\nkubectl rollout restart deployment/web-server -n web-staging\n### note Then wait 2 minutes.\n',
        ),
        md,
      );
      assert.ok(
        md.includes(
          '### rollback\n### note Undo:\nkubectl rollout undo deployment/web-server -n web-staging\n',
        ),
        md,
      );
    });
  });

  describe('paste targets are fenced; plain lines are commands only', () => {
    it('a message payload renders inside a fence, byte-exact, `<!here>` kept', async () => {
      const md = await renderStaging(`
steps:
  - name: announce
    instruction: |
      1. Post this message in the release channel:

      \`\`\`
      <!here>
      [Change] Restart web-server — OPS-0000 \${ENV_NAME}
         indented line, trailing spaces kept   

      last line
      \`\`\`

      2. Reply in the same thread once it is done.
    sub_steps:
      - name: whoami
        description: Verify the session before the first command.
        command: echo "$USER@$(hostname)"
        expect: { contains: ops }
`);
      assert.strictEqual(
        md,
        [
          '# 1. announce',
          '1. Post this message in the release channel:',
          '```',
          '<!here>',
          '[Change] Restart web-server — OPS-0000 staging',
          '   indented line, trailing spaces kept   ',
          '',
          'last line',
          '```',
          '2. Reply in the same thread once it is done.',
          '',
          '## 1.1. whoami',
          '### note Verify the session before the first command.',
          'echo "$USER@$(hostname)"',
          '### expect contains: ops',
          '',
        ].join('\n'),
      );
    });

    it('a payload with a [label](url) link stays literal inside the fence', async () => {
      const md = await renderStaging(`
steps:
  - name: ask
    instruction: |
      Ask the app team:
      \`\`\`markdown
      Please confirm [OPS-0000](https://tickets.example.com/browse/OPS-0000) on \${HOST}.
      \`\`\`
`);
      assert.ok(
        md.includes(
          '### note Ask the app team:\n```markdown\nPlease confirm [OPS-0000](https://tickets.example.com/browse/OPS-0000) on staging.example.com.\n```\n',
        ),
        md,
      );
    });

    it('an embedded search query keeps its info string; a description block that is not shell is fenced too', async () => {
      const md = await renderStaging(`
steps:
  - name: search
    instruction: |
      Paste this query in the log search UI:
      ~~~text
      service:web-server status:error | stats count by host
      ~~~
  - name: ask
    description: |
      Ask the app team to confirm.
      \`\`\`
      Hi team, is \${NS} healthy?
      \`\`\`
    command: echo asked
`);
      assert.ok(
        md.includes(
          '# 1. search\n### note Paste this query in the log search UI:\n~~~text\nservice:web-server status:error | stats count by host\n~~~\n',
        ),
        md,
      );
      assert.ok(
        md.includes(
          '# 2. ask\n### note Ask the app team to confirm.\n```\nHi team, is web-staging healthy?\n```\necho asked\n',
        ),
        md,
      );
    });

    it('shell commands are never pulled into a fence (bash, sh, shell, zsh, ksh; `command:` as written)', async () => {
      const md = await renderStaging(`
steps:
  - name: tagged
    instruction: |
      \`\`\`bash
      echo one
      \`\`\`
      \`\`\`sh
      echo two
      \`\`\`
      \`\`\`Shell
      echo three
      \`\`\`
      \`\`\`zsh title="x"
      echo four
      \`\`\`
      ~~~ksh
      echo five
      ~~~
  - name: command field
    command: |
      cat <<'EOF2' > notes.md
      \`\`\`text
      not a payload
      \`\`\`
      EOF2
`);
      assert.ok(
        md.includes(
          '# 1. tagged\necho one\necho two\necho three\necho four\necho five\n',
        ),
        md,
      );
      assert.ok(
        md.includes(
          "# 2. command field\ncat <<'EOF2' > notes.md\n```text\nnot a payload\n```\nEOF2\n",
        ),
        md,
      );
    });

    it('a payload holding a fence keeps its longer fence; an indented fence is dedented', async () => {
      const md = await renderStaging(`
steps:
  - name: nested
    instruction: |
      1. Post this:
         \`\`\`\`
         Run:
         \`\`\`bash
         echo hi
         \`\`\`
         \`\`\`\`
`);
      assert.ok(
        md.includes(
          '# 1. nested\n1. Post this:\n````\nRun:\n```bash\necho hi\n```\n````\n',
        ),
        md,
      );
    });

    it('a tilde fence is kept as authored: backticks inside it are content', async () => {
      const md = await renderStaging(`
steps:
  - name: tilde
    instruction: |
      ~~~
      a \`\`\`\` b
      ~~~
`);
      assert.ok(md.includes('# 1. tilde\n~~~\na ```` b\n~~~\n'), md);
    });

    it('prose: wrapped lines join, each bullet is its own note, numbered items stay, blank lines drop', async () => {
      const md = await renderStaging(`
steps:
  - name: prose
    instruction: |
      Take a snapshot named for the run start, so re-runs
      keep a stable name.

      - Create a test record
      * Delete it again
      1) Check the dashboard
         for errors.
`);
      assert.ok(
        md.includes(
          [
            '# 1. prose',
            '### note Take a snapshot named for the run start, so re-runs keep a stable name.',
            '### note - Create a test record',
            '### note * Delete it again',
            '1) Check the dashboard for errors.',
            '',
          ].join('\n'),
        ),
        md,
      );
    });

    it('an instruction with no fence is prose, even when it looks like a command', async () => {
      const md = await renderStaging(`
steps:
  - name: Deploy
    command: echo deploy
    rollback:
      - instruction: kubectl rollout undo deployment/web-server -n \${NS}
`);
      assert.ok(
        md.includes(
          '### rollback\n### note kubectl rollout undo deployment/web-server -n web-staging\n',
        ),
        md,
      );
    });

    it('an unclosed fence opener is prose, not a fence', async () => {
      const md = await renderStaging(`
steps:
  - name: unclosed
    instruction: |
      \`\`\`
      echo never-closed
`);
      assert.ok(
        md.includes('# 1. unclosed\n### note ``` echo never-closed\n'),
        md,
      );
    });

    it('substitute_vars: false keeps the payload literal', async () => {
      const md = await renderStaging(`
steps:
  - name: literal
    options: { substitute_vars: false }
    instruction: |
      \`\`\`
      Deploying \${HOST}
      \`\`\`
`);
      assert.ok(md.includes('```\nDeploying ${HOST}\n```\n'), md);
    });

    it('invariant over examples/: every plain line outside a fence is a command', async () => {
      const files = readdirSync('examples').filter((f) => f.endsWith('.yaml'));
      let checked = 0;
      let commandLines = 0;
      for (const file of files) {
        let op: Operation;
        try {
          op = await parseOperation(join('examples', file));
        } catch {
          continue; // a fragment or a deliberately invalid sample
        }
        for (const env of op.environments ?? []) {
          // Every manual's fences are balanced.
          plainLinesOutsideFences(generateMinimalManual(op, env.name));
          const plain = plainLinesOutsideFences(
            generateMinimalManual(commandsAsSentinel(op), env.name),
          );
          const notCommands = plain.filter(
            (l) =>
              l.trim() !== COMMAND_SENTINEL && l !== `bash ${SCRIPT_SENTINEL}`,
          );
          assert.deepStrictEqual(notCommands, [], `${file} [${env.name}]`);
          commandLines += plain.length;
          checked++;
        }
      }
      assert.ok(checked > 20, `only ${checked} manuals checked`);
      assert.ok(commandLines > 100, `only ${commandLines} command lines seen`);
    });

    it('a shell block inside a text block stays payload (a 4-space-indented fence line does not close it)', async () => {
      const md = await renderStaging(`
steps:
  - name: post
    instruction: |
      \`\`\`text
      Reply with this snippet:
          \`\`\`
      \`\`\`bash
      printf 'payload-line\\n'
      \`\`\`
      \`\`\`
`);
      assert.strictEqual(
        md,
        [
          '# 1. post',
          '````text',
          'Reply with this snippet:',
          '    ```',
          '```bash',
          "printf 'payload-line\\n'",
          '````',
          '### note ```',
          '',
        ].join('\n'),
      );
      assert.deepStrictEqual(plainLinesOutsideFences(md), []);
    });

    it('the emitted fence outruns every fence-like line in the payload, so a line-toggling checker cannot end it early', async () => {
      const md = await renderStaging(`
steps:
  - name: deep
    instruction: |
      1. Post this:
        \`\`\`
        quoted:
             \`\`\`
        \`\`\`
`);
      // "     ```" is content in CommonMark (more than 3 columns past the
      // opener), but a checker that trims lines would take it for a closer.
      assert.strictEqual(
        md,
        '# 1. deep\n1. Post this:\n````\nquoted:\n     ```\n````\n',
      );
      assert.deepStrictEqual(plainLinesOutsideFences(md), []);
    });
  });

  describe('bug-hunt regressions', () => {
    it('keeps a command line that starts with a fence marker but is content', async () => {
      const md = await renderStaging(`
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
      assert.ok(
        md.includes(
          '# 1. Comment\ncurl -X POST https://example.com/notes -d "Output:\n~~~\nok\n~~~"\n',
        ),
        md,
      );
      assert.ok(
        md.includes(
          "# 2. Heredoc\ncat <<'EOF2' > notes.md\n```\ncode\n```\nEOF2\n",
        ),
        md,
      );
    });

    it('a fence wrapping the whole command is still stripped', async () => {
      const md = await renderStaging(`
steps:
  - name: Wrapped
    command: |
      \`\`\`bash
      echo wrapped
      \`\`\`
`);
      assert.ok(md.includes('# 1. Wrapped\necho wrapped\n'));
    });

    it('`command:` keeps its wrapping-fence rule: exact ``` or ~~~ closer only', async () => {
      const md = await renderStaging(`
steps:
  - name: longer closer
    command: |
      \`\`\`bash
      echo a
      \`\`\`\`
  - name: backtick in info
    command: |
      \`\`\`bash\`x
      echo b
      \`\`\`
  - name: four backtick wrap
    command: |
      \`\`\`\`bash
      echo c
      \`\`\`\`
`);
      // Pinned to the behaviour before paste targets were fenced.
      assert.ok(md.includes('# 1. longer closer\n```bash\necho a\n````\n'), md);
      assert.ok(md.includes('# 2. backtick in info\necho b\n'), md);
      assert.ok(
        md.includes('# 3. four backtick wrap\n````bash\necho c\n````\n'),
        md,
      );
    });

    it('rollback entries keep their expect and confirm (step and plan)', async () => {
      const md = await renderStaging(`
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
      const md = await renderStaging(`
steps:
  - name: Check
    command: echo ok
    confirm:
      prompt: Error rate below 1%?
      result: required
`);
      assert.ok(md.includes('### confirm Error rate below 1%?\n'));
    });

    it('a multi-line expect value keeps every line, escaped onto one line', async () => {
      const md = await renderStaging(`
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
      assert.ok(md.includes('### expect equals line-one\\nline-two\n'), md);
      assert.ok(md.includes('### expect contains: \\nsecond-line-only\n'), md);
    });

    it('retry is not shown as a check', async () => {
      const md = await renderStaging(`
steps:
  - name: Poll
    command: curl -s https://example.com/health
    expect:
      contains: ok
      retry: { max: 3, interval: 5s }
`);
      assert.ok(md.includes('### expect contains: ok\n'), md);
      assert.ok(!md.includes('retry'), md);
    });

    it('script paths resolve variables like the run does', async () => {
      const md = await renderStaging(`
steps:
  - name: Env script
    script: scripts/\${ENV_NAME}.sh
`);
      assert.ok(md.includes('bash scripts/staging.sh'));
    });

    it('no empty "### rollback" when every rollback sub-step is for another env', async () => {
      const md = await renderStaging(`
steps:
  - name: Deploy
    command: echo deploy
    rollback:
      - name: prod-only group
        sub_steps:
          - command: echo prod-only-undo
            when: [production]
`);
      assert.strictEqual(md, '# 1. Deploy\necho deploy\n');
    });

    it('keeps gates: "### if <condition>" and "### approval <approvers>"', async () => {
      const md = await renderStaging(`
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
      assert.ok(
        md.includes('# 1. Approval gate\n### approval alice, bob\n'),
        md,
      );
      assert.ok(
        md.includes(
          '# 2. Conditional\n### if staging == staging\necho only-if\n',
        ),
        md,
      );
    });
  });
});
