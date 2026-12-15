import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

// `run --var KEY=VALUE` was parsed by Commander into `options.var` while the
// runner read `options.variables`: every `--var` was dropped, and the run
// warned "Unresolved variable(s) … pass --var" for the very value passed.

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

describe('run --var', () => {
  it('resolves ${VAR} in the shown command', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sam-run-var-'));
    try {
      const op = join(dir, 'var.yaml');
      writeFileSync(
        op,
        `name: Var
version: 1.0.0
description: run --var
environments:
  - name: staging
    description: Staging
steps:
  - name: Greet
    type: manual
    command: echo \${GREETING} from web-server
`,
      );
      const result = spawnSync(
        'bash',
        [
          '-c',
          `(sleep 1; printf 'q\\n') | timeout 30 '${CLI}' '${INDEX}' run '${op}' --env staging --var GREETING=hello`,
        ],
        { encoding: 'utf8', timeout: 40_000 },
      );
      const out = (result.stdout ?? '') + (result.stderr ?? '');
      assert.match(out, /echo hello from web-server/);
      assert.ok(!out.includes('Unresolved variable'), out);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
