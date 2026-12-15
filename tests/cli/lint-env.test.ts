import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const EXAMPLE = 'examples/lint/env-scoped';

function cli(...args: string[]) {
  return spawnSync(
    join('node_modules', '.bin', 'tsx'),
    ['src/cli/index.ts', 'lint', ...args],
    { encoding: 'utf8', timeout: 60_000 },
  );
}

/** The example, with dev deploying the shared release zip (wrong there). */
function brokenCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'samaritan-lint-env-'));
  copyFileSync(
    join(EXAMPLE, 'samaritan.config.yaml'),
    join(dir, 'samaritan.config.yaml'),
  );
  const op = readFileSync(join(EXAMPLE, 'deploy-package.yaml'), 'utf8').replace(
    'tickets/${TICKET}/web-server',
    'releases/shared/web-server',
  );
  const file = join(dir, 'deploy-package.yaml');
  writeFileSync(file, op);
  return file;
}

describe('lint --env', () => {
  it('without --env the finding names the environment', () => {
    const r = cli(brokenCopy());
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(
      r.stdout,
      /step\/restricted {2}\[dev\] .*not the shared release/,
    );
  });

  it('lints one environment with its own overrides, untagged', () => {
    const file = brokenCopy();
    const dev = cli(file, '--env', 'dev');
    assert.equal(dev.status, 1, dev.stdout + dev.stderr);
    assert.match(dev.stdout, /step\/restricted {2}step "Send the package/);
    const prod = cli(file, '--env', 'production');
    assert.equal(prod.status, 0, prod.stdout + prod.stderr);
  });

  it('an environment the operation does not declare is a fatal error (exit 2)', () => {
    const r = cli(join(EXAMPLE, 'deploy-package.yaml'), '--env', 'qa');
    assert.equal(r.status, 2);
    assert.match(
      r.stdout,
      /--env qa: no such environment \(dev, staging, production\)/,
    );
  });
});

describe('lint --print-config', () => {
  it('prints one block per group of environments, ESLint-style rules', () => {
    const r = cli('--print-config', join(EXAMPLE, 'deploy-package.yaml'));
    assert.equal(r.status, 0, r.stderr);
    const blocks = r.stdout.split('\n---\n');
    assert.equal(blocks.length, 3, r.stdout);
    assert.match(
      blocks[0],
      /# config: examples\/lint\/env-scoped\/samaritan\.config\.yaml/,
    );
    assert.match(blocks[1], /^# environments: dev\n/);
    assert.match(blocks[1], /matches: s3:\/\/\[\^ \]\*\/releases\/shared\//);
    assert.match(blocks[2], /^# environments: staging, production\n/);
    assert.match(blocks[2], /aws\/region-required: error/);
  });

  it('--env prints that environment only; --format json gives the blocks', () => {
    const r = cli(
      '--print-config',
      join(EXAMPLE, 'deploy-package.yaml'),
      '--env',
      'production',
      '--format',
      'json',
    );
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.blocks.map((b: { environments: string[] }) => b.environments),
      [['production']],
    );
    assert.equal(out.blocks[0].config.rules['aws/region-required'], 'error');
  });

  it('a config without environment overrides is one block for all', () => {
    const r = cli('--print-config', 'examples/lint/release.yaml');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.split('\n---\n').length, 2);
    assert.match(r.stdout, /# environments: all/);
  });

  it('a missing file exits 2', () => {
    const r = cli('--print-config', 'examples/lint/no-such-file.yaml');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^error: /);
  });
});
