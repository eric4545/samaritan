import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { getFixturePath } from '../fixtures/fixtures';

describe('Generate Command', () => {
  const scheduleOutputPath = '/tmp/samaritan-test-schedule.md';
  const confluenceOutputPath = '/tmp/samaritan-test-confluence.confluence';

  after(() => {
    // Cleanup test files
    if (existsSync(scheduleOutputPath)) {
      unlinkSync(scheduleOutputPath);
    }
    if (existsSync(confluenceOutputPath)) {
      unlinkSync(confluenceOutputPath);
    }
  });

  describe('Schedule Generation', () => {
    it('should generate schedule with timeline data (await fix regression test)', () => {
      // Regression test for missing await bug
      // Bug: parseOperation was not awaited, causing "Cannot read properties of undefined (reading 'forEach')"
      const fixtureFile = getFixturePath('ganttTimeline');

      // Execute schedule generation command
      const result = execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'schedule',
          fixtureFile,
          '--output',
          scheduleOutputPath,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
        },
      );

      // Verify success message
      assert.ok(
        result.includes('Generating schedule for'),
        'Should show generating message',
      );
      assert.ok(
        result.includes('Schedule generated'),
        'Should show success message',
      );

      // Verify output file exists
      assert.ok(existsSync(scheduleOutputPath), 'Schedule file should exist');

      // Verify file content
      const content = readFileSync(scheduleOutputPath, 'utf-8');

      // Check for schedule header
      assert.ok(
        content.includes('# Schedule for:'),
        'Should have schedule header',
      );

      // Check for timeline steps (from gantt-timeline.yaml fixture)
      assert.ok(
        content.includes('Pre-deployment Check'),
        'Should include first step',
      );
      assert.ok(
        content.includes('Deploy Backend'),
        'Should include second step',
      );

      // Check for timeline data
      assert.ok(
        content.includes('2024-01-15 09:00'),
        'Should include start time',
      );
      assert.ok(content.includes('30m'), 'Should include duration');

      // Check for table structure
      assert.ok(
        content.includes('| Step Name | Phase | Start Time | Duration | PIC |'),
        'Should have table header',
      );
    });

    it('should handle operations without timeline data gracefully', () => {
      // Test with operation that has no timeline data
      const fixtureFile = getFixturePath('minimal');

      // Execute schedule generation command
      const result = execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'schedule',
          fixtureFile,
          '--output',
          scheduleOutputPath,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
        },
      );

      // Verify success message
      assert.ok(result.includes('Schedule generated'), 'Should succeed');

      // Verify output file content
      const content = readFileSync(scheduleOutputPath, 'utf-8');
      assert.ok(
        content.includes('No steps with timeline information found'),
        'Should indicate no timeline data',
      );
    });
  });

  describe('Rollback Positioning', () => {
    it('should render rollbacks only at the end, not inline (rollback positioning regression test)', () => {
      // Regression test for inline rollback rendering bug
      // Bug: Rollbacks were rendered both inline (after each step) AND at the end
      // Expected: Rollbacks should only appear in the aggregate section at the end
      const fixtureFile = getFixturePath('globalRollback');

      // Execute confluence generation command
      const result = execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          fixtureFile,
          '--format',
          'confluence',
          '--output',
          confluenceOutputPath,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
        },
      );

      // Verify success
      assert.ok(
        result.includes('Confluence manual generated'),
        'Should generate successfully',
      );

      // Read generated content
      const content = readFileSync(confluenceOutputPath, 'utf-8');

      // Find all rollback headings
      const h2RollbackMatches = content.match(/h2\. \(<\) Rollback/g) || [];
      const h3RollbackMatches =
        content.match(/h3\. \(<\) Rollback for Step/g) || [];

      // Verify: Should have ONE h2 rollback section (aggregate at end)
      assert.strictEqual(
        h2RollbackMatches.length,
        1,
        'Should have exactly one h2 Rollback Procedures section (at the end)',
      );

      // Verify: Should have NO h3 inline rollback sections
      assert.strictEqual(
        h3RollbackMatches.length,
        0,
        'Should NOT have inline h3 rollback sections (they should be at the end only)',
      );

      // Verify: Rollback section is near the end (before footer)
      const rollbackSectionIndex = content.indexOf(
        'h2. (<) Rollback Procedures',
      );
      const footerIndex = content.indexOf('panel:title=Generated Information');

      assert.ok(rollbackSectionIndex > 0, 'Should have rollback section');
      assert.ok(
        footerIndex > rollbackSectionIndex,
        'Rollback section should be before footer',
      );

      // Verify: No inline rollback tables between steps
      const stepTableStart = content.indexOf('|| Step ||');
      const rollbackTableStart = content.indexOf(
        '|| Step || staging || production ||',
        stepTableStart + 10,
      );

      // The rollback table should only appear in the rollback section, not inline
      if (rollbackTableStart > 0) {
        assert.ok(
          rollbackTableStart > rollbackSectionIndex,
          'Rollback table should only appear in the rollback section at the end',
        );
      }
    });

    it('should include global rollback plan in the aggregate section', () => {
      const fixtureFile = getFixturePath('globalRollback');

      execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          fixtureFile,
          '--format',
          'confluence',
          '--output',
          confluenceOutputPath,
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf-8',
        },
      );

      const content = readFileSync(confluenceOutputPath, 'utf-8');

      // Verify rollback section exists
      const rollbackSectionStart = content.indexOf(
        'h2. (<) Rollback Procedures',
      );
      assert.ok(
        rollbackSectionStart > 0,
        'Should have rollback procedures section',
      );

      const rollbackSection = content.substring(rollbackSectionStart);

      // Check for rollback plan
      assert.ok(
        rollbackSection.includes('Rollback Plan'),
        'Should have Rollback Plan section',
      );

      // Verify it has rollback conditions
      assert.ok(
        rollbackSection.includes('health_check_failure'),
        'Should include rollback conditions',
      );

      // Verify it's in a table format
      assert.ok(
        rollbackSection.includes('|| Step ||'),
        'Should have rollback table header',
      );
    });
  });

  describe('All-Environments Generation (--all-envs)', () => {
    // deployment.yaml defines two environments: preprod, production
    const deploymentFixture = getFixturePath('deployment');
    const tmpDirs: string[] = [];

    const makeDir = (): string => {
      const dir = mkdtempSync(join(tmpdir(), 'samaritan-allenv-'));
      tmpDirs.push(dir);
      return dir;
    };

    after(() => {
      for (const dir of tmpDirs) {
        if (existsSync(dir)) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('should generate one markdown manual per environment', () => {
      const outDir = makeDir();
      const result = execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          deploymentFixture,
          '--all-envs',
          '--output-dir',
          outDir,
        ],
        { cwd: process.cwd(), encoding: 'utf-8' },
      );

      assert.ok(
        result.includes('Generated 2 manual(s)'),
        'Should report two generated manuals',
      );

      const preprodFile = join(outDir, 'deployment_preprod.md');
      const prodFile = join(outDir, 'deployment_production.md');
      assert.ok(existsSync(preprodFile), 'preprod manual should exist');
      assert.ok(existsSync(prodFile), 'production manual should exist');

      // Single-env heading format titles the doc with the environment name
      const preprodContent = readFileSync(preprodFile, 'utf-8');
      assert.ok(
        /preprod/i.test(preprodContent),
        'preprod manual should reference its environment',
      );
    });

    it('should use --prefix as the base filename', () => {
      const outDir = makeDir();
      execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          deploymentFixture,
          '--all-envs',
          '--prefix',
          'release',
          '--output-dir',
          outDir,
        ],
        { cwd: process.cwd(), encoding: 'utf-8' },
      );

      assert.ok(
        existsSync(join(outDir, 'release_preprod.md')),
        'release_preprod.md should exist',
      );
      assert.ok(
        existsSync(join(outDir, 'release_production.md')),
        'release_production.md should exist',
      );
      // Base name fully replaced (no operation stem)
      assert.ok(
        !existsSync(join(outDir, 'deployment_preprod.md')),
        'operation-stem name should not be used when --prefix is set',
      );
    });

    it('should honor the output format extension (adf -> .json)', () => {
      const outDir = makeDir();
      execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          deploymentFixture,
          '--all-envs',
          '-f',
          'adf',
          '--output-dir',
          outDir,
        ],
        { cwd: process.cwd(), encoding: 'utf-8' },
      );

      assert.ok(
        existsSync(join(outDir, 'deployment_preprod.json')),
        'preprod ADF manual should exist',
      );
      assert.ok(
        existsSync(join(outDir, 'deployment_production.json')),
        'production ADF manual should exist',
      );
    });

    it('should fall back to the parser default environment when none declared', () => {
      // The parser injects a single `default` environment when an operation
      // omits `environments:`, so --all-envs still produces one file.
      const outDir = makeDir();
      const opFile = join(outDir, 'no-envs.yaml');
      writeFileSync(
        opFile,
        [
          'name: No Envs',
          'version: 1.0.0',
          'steps:',
          '  - name: Test Step',
          '    type: automatic',
          '    command: echo "test"',
          '',
        ].join('\n'),
      );

      execFileSync(
        'npx',
        [
          'tsx',
          'src/cli/index.ts',
          'generate',
          'manual',
          opFile,
          '--all-envs',
          '--output-dir',
          outDir,
        ],
        { cwd: process.cwd(), encoding: 'utf-8' },
      );

      assert.ok(
        existsSync(join(outDir, 'no-envs_default.md')),
        'default-env manual should exist',
      );
    });
  });

  describe('Minimal Markdown (--minimal)', () => {
    const dirs: string[] = [];
    after(() => {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    });
    const makeDir = (): string => {
      const d = mkdtempSync(join(tmpdir(), 'samaritan-minimal-'));
      dirs.push(d);
      return d;
    };
    const generate = (args: string[]) =>
      spawnSync(
        'npx',
        ['tsx', 'src/cli/index.ts', 'generate', 'manual', ...args],
        { cwd: process.cwd(), encoding: 'utf-8' },
      );

    it('writes plain Markdown for --env with variables resolved', () => {
      const out = join(makeDir(), 'min.md');
      const r = generate([
        'examples/minimal-manual.yaml',
        '--env',
        'production',
        '--minimal',
        '-o',
        out,
      ]);
      assert.strictEqual(r.status, 0, r.stderr);
      const md = readFileSync(out, 'utf-8');
      assert.ok(
        md.startsWith(
          '# Confirm the pods are running before the restart.\nkubectl get pods -n web-production -l app=web-server\n### expect contains: Running\n',
        ),
        md,
      );
      assert.ok(md.includes('### expect equals 5'), md);
      assert.ok(!md.includes('```'), 'no code fences');
      assert.ok(!md.startsWith('---'), 'no front matter');
    });

    it('writes one minimal file per environment with --all-envs', () => {
      const outDir = makeDir();
      const r = generate([
        'examples/minimal-manual.yaml',
        '--all-envs',
        '--minimal',
        '--output-dir',
        outDir,
      ]);
      assert.strictEqual(r.status, 0, r.stderr);
      const staging = readFileSync(
        join(outDir, 'minimal-manual_staging.md'),
        'utf-8',
      );
      const production = readFileSync(
        join(outDir, 'minimal-manual_production.md'),
        'utf-8',
      );
      assert.ok(staging.includes('-n web-staging'));
      assert.ok(!staging.includes('Announce'));
      assert.ok(production.includes('# Announce in the production channel'));
    });

    it('implies --env when the operation has a single environment', () => {
      const dir = makeDir();
      const opFile = join(dir, 'single.yaml');
      writeFileSync(
        opFile,
        'name: Single\nversion: 1.0.0\nsteps:\n  - name: Say hi\n    command: echo hi\n',
      );
      const out = join(dir, 'single.md');
      const r = generate([opFile, '--minimal', '-o', out]);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(readFileSync(out, 'utf-8'), '# Say hi\necho hi\n');
    });

    it('refuses an unknown --env instead of writing unresolved commands', () => {
      const r = generate([
        'examples/minimal-manual.yaml',
        '--env',
        'prodution',
        '--minimal',
        '-o',
        join(makeDir(), 'x.md'),
      ]);
      assert.notStrictEqual(r.status, 0);
      assert.ok(
        r.stderr.includes(
          "unknown environment 'prodution' (known: staging, production)",
        ),
        r.stderr,
      );
    });

    it('defaults to a -minimal.md path so it never overwrites the --env manual', () => {
      const dir = makeDir();
      const r = spawnSync(
        'npx',
        [
          'tsx',
          join(process.cwd(), 'src/cli/index.ts'),
          'generate',
          'manual',
          join(process.cwd(), 'examples/minimal-manual.yaml'),
          '--env',
          'staging',
          '--minimal',
        ],
        { cwd: dir, encoding: 'utf-8' },
      );
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(
        existsSync(join(dir, 'manuals/minimal-manual-staging-minimal.md')),
        r.stdout,
      );
    });

    it('refuses several environments without --env, and non-Markdown or --gantt', () => {
      for (const [extra, message] of [
        [[], '--minimal renders one environment'],
        [['--env', 'staging', '-f', 'adf'], 'cannot be combined with -f adf'],
        [['--env', 'staging', '--gantt'], 'cannot be combined with --gantt'],
      ] as const) {
        const r = generate([
          'examples/minimal-manual.yaml',
          '--minimal',
          '-o',
          join(makeDir(), 'x.md'),
          ...extra,
        ]);
        assert.notStrictEqual(r.status, 0, `${extra.join(' ')} should fail`);
        assert.ok(r.stderr.includes(message), r.stderr);
      }
    });
  });
});
