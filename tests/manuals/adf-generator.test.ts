import assert from 'node:assert';
import { describe, it } from 'node:test';
import * as yaml from 'js-yaml';
import {
  generateADF,
  generateADFString,
} from '../../src/manuals/adf-generator';
import type { Operation } from '../../src/models/operation';
import { loadYaml } from '../fixtures/fixtures';
import {
  deploymentOperation,
  operationWithSubSteps,
} from '../fixtures/operations';

describe('ADF Generator', () => {
  // Use shared fixture as the primary test operation
  const mockOperation = deploymentOperation;

  it('should generate valid ADF structure', () => {
    const adf = generateADF(mockOperation);

    // Check basic structure
    assert.strictEqual(typeof adf, 'object', 'ADF should be an object');
    assert.ok('type' in adf, 'ADF should have a type property');
    assert.strictEqual((adf as any).type, 'doc', 'ADF type should be doc');
    assert.ok('content' in adf, 'ADF should have content');
    assert.ok(
      Array.isArray((adf as any).content),
      'Content should be an array',
    );
  });

  it('should include operation title and description', () => {
    const adf = generateADF(mockOperation);
    const content = (adf as any).content;

    // Find title heading
    const titleHeading = content.find(
      (node: any) => node.type === 'heading' && node.attrs?.level === 1,
    );
    assert.ok(titleHeading, 'Should have a level 1 heading for title');

    // Check if title contains operation name and version
    const titleText = titleHeading.content[0].text;
    assert.ok(
      titleText.includes('Deploy Web Server'),
      'Title should include operation name',
    );
    assert.ok(titleText.includes('v1.1.0'), 'Title should include version');
  });

  it('should include environments table', () => {
    const adf = generateADF(mockOperation);
    const content = (adf as any).content;

    // Find table nodes
    const tables = content.filter((node: any) => node.type === 'table');
    assert.ok(tables.length > 0, 'Should have at least one table');

    // Check if environments table exists (should be first table)
    const envTable = tables[0];
    assert.ok(envTable, 'Should have environments table');

    // Verify table has header row and data rows
    assert.ok(
      envTable.content && envTable.content.length > 0,
      'Table should have rows',
    );
  });

  it('should include steps grouped by phase', () => {
    const adf = generateADF(mockOperation);
    const content = (adf as any).content;

    // Find headings for phases
    const headings = content.filter(
      (node: any) => node.type === 'heading' && node.attrs?.level === 2,
    );

    const phaseHeadings = headings.filter((h: any) => {
      const text = h.content?.[0]?.text || '';
      return (
        text.includes('Pre-Flight') ||
        text.includes('Flight Phase') ||
        text.includes('Post-Flight')
      );
    });

    assert.ok(phaseHeadings.length > 0, 'Should have phase headings');

    // Check for pre-flight phase (we have 1 preflight step)
    const preflightHeading = phaseHeadings.find((h: any) =>
      h.content?.[0]?.text?.includes('Pre-Flight'),
    );
    assert.ok(preflightHeading, 'Should have pre-flight phase heading');

    // Check for flight phase (we have 2 flight steps)
    const flightHeading = phaseHeadings.find((h: any) =>
      h.content?.[0]?.text?.includes('Flight Phase'),
    );
    assert.ok(flightHeading, 'Should have flight phase heading');

    // Check for post-flight phase (we have 1 postflight step)
    const postflightHeading = phaseHeadings.find((h: any) =>
      h.content?.[0]?.text?.includes('Post-Flight'),
    );
    assert.ok(postflightHeading, 'Should have post-flight phase heading');
  });

  it('should include rollback procedures for steps with rollback', () => {
    const adf = generateADF(mockOperation);
    const content = (adf as any).content;

    // Find rollback section heading
    const rollbackHeading = content.find(
      (node: any) =>
        node.type === 'heading' &&
        node.attrs?.level === 2 &&
        node.content?.[0]?.text?.includes('Rollback'),
    );

    assert.ok(rollbackHeading, 'Should have rollback procedures section');
  });

  it('should generate valid JSON string', () => {
    const adfString = generateADFString(mockOperation);

    assert.strictEqual(typeof adfString, 'string', 'Should return a string');
    assert.doesNotThrow(() => {
      JSON.parse(adfString);
    }, 'Should be valid JSON');

    const parsed = JSON.parse(adfString);
    assert.strictEqual(parsed.type, 'doc', 'Parsed JSON should be a doc');
  });

  it('should filter by target environment', () => {
    const adf = generateADF(mockOperation, undefined, 'staging');
    const content = (adf as any).content;

    // Find environments table
    const tables = content.filter((node: any) => node.type === 'table');
    const envTable = tables[0];

    // Should only have header row + 1 data row (for staging)
    assert.strictEqual(
      envTable.content.length,
      2,
      'Should have header + 1 environment row',
    );
  });

  it('should throw error for invalid environment', () => {
    assert.throws(
      () => {
        generateADF(mockOperation, undefined, 'invalid-env');
      },
      /Environment 'invalid-env' not found/,
      'Should throw error for invalid environment',
    );
  });

  it('should resolve variables when resolveVariables is true', () => {
    const adfString = generateADFString(
      mockOperation,
      undefined,
      undefined,
      true,
    );
    const _adf = JSON.parse(adfString);

    // Check that variables are resolved (not containing ${REPLICAS})
    const hasUnresolvedVar = adfString.includes('${REPLICAS}');
    const hasResolvedVar =
      adfString.includes('--replicas=2') || adfString.includes('--replicas=5');

    assert.ok(
      !hasUnresolvedVar || hasResolvedVar,
      `Should have resolved REPLICAS variable. Has unresolved: ${hasUnresolvedVar}, Has resolved: ${hasResolvedVar}`,
    );
  });

  it('resolves ${VAR} in step and sub-step descriptions when resolveVariables is true', () => {
    const op: Operation = {
      id: 'adf-desc-resolve',
      name: 'ADF Description Resolution',
      version: '1.0.0',
      common_variables: { SERVICE: 'checkout' },
      environments: [
        {
          name: 'staging',
          description: 'Staging',
          variables: {},
          restrictions: [],
          approval_required: false,
          validation_required: false,
        },
      ],
      steps: [
        {
          name: 'Deploy',
          type: 'manual',
          description: 'Deploy the ${SERVICE} service',
          sub_steps: [
            {
              name: 'Warm cache',
              type: 'manual',
              variables: { TIER: 'backend' },
              description: 'Warm ${SERVICE} ${TIER} cache',
            },
          ],
        },
      ],
      metadata: {
        created_at: new Date(),
        updated_at: new Date(),
        execution_count: 0,
      },
    };

    const resolved = generateADFString(op, undefined, undefined, true);
    assert.ok(
      resolved.includes('Deploy the checkout service'),
      'resolves common var in step description',
    );
    assert.ok(
      resolved.includes('Warm checkout backend cache'),
      'resolves common + step var in sub-step description',
    );
    assert.ok(
      !resolved.includes('${SERVICE}'),
      'no literal ${SERVICE} placeholder remains',
    );

    const unresolved = generateADFString(op, undefined, undefined, false);
    assert.ok(
      unresolved.includes('Deploy the ${SERVICE} service'),
      'keeps placeholder when resolveVariables is false',
    );
  });

  it('merges base + environment-variant variables when resolving (shared mergeStepVariant)', () => {
    // Base var REGION and variant-only var TIER must BOTH resolve — the variant
    // layers on top of the base instead of replacing its variables wholesale.
    const op: Operation = {
      id: 'adf-variant-merge',
      name: 'ADF Variant Merge',
      version: '1.0.0',
      environments: [
        {
          name: 'production',
          description: 'Production',
          variables: {},
          restrictions: [],
          approval_required: false,
          validation_required: false,
        },
      ],
      steps: [
        {
          name: 'Deploy',
          type: 'manual',
          variables: { REGION: 'eu-west' },
          variants: { production: { variables: { TIER: 'gold' } } },
          command: 'deploy --region=${REGION} --tier=${TIER}',
        },
      ],
      metadata: {
        created_at: new Date(),
        updated_at: new Date(),
        execution_count: 0,
      },
    };

    const resolved = generateADFString(op, undefined, 'production', true);
    assert.ok(resolved.includes('eu-west'), 'base variable REGION resolves');
    assert.ok(resolved.includes('gold'), 'variant variable TIER resolves');
    assert.ok(
      !resolved.includes('${REGION}'),
      'base variable is not dropped by the variant merge',
    );
  });

  it('should include step metadata (PIC, timeline, ticket)', () => {
    const adfString = generateADFString(mockOperation);

    // Check for PIC
    assert.ok(adfString.includes('john.doe'), 'Should include PIC');

    // Check for timeline
    assert.ok(
      adfString.includes('2024-01-15 10:00'),
      'Should include timeline',
    );

    // Check for ticket
    assert.ok(
      adfString.includes('JIRA-123'),
      'Should include ticket reference',
    );
  });

  it('should handle operations with dependencies', () => {
    const opWithDeps: Operation = {
      ...mockOperation,
      needs: ['setup-infrastructure', 'configure-network'],
    };

    const adf = generateADF(opWithDeps);
    const content = (adf as any).content;

    // Find dependencies heading
    const depsHeading = content.find(
      (node: any) =>
        node.type === 'heading' &&
        node.content?.[0]?.text?.includes('Dependencies'),
    );

    assert.ok(depsHeading, 'Should have dependencies section');

    // Check for bullet list with dependencies
    const bulletLists = content.filter(
      (node: any) => node.type === 'bulletList',
    );
    assert.ok(bulletLists.length > 0, 'Should have bullet lists');
  });

  it('should include metadata panel when metadata is provided', () => {
    const metadata = {
      source_file: '/ops/deployment.yaml',
      operation_id: 'test-deployment',
      operation_version: '1.0.0',
      target_environment: 'staging',
      generated_at: '2024-01-15T10:00:00Z',
      git_sha: 'abc123def456',
      git_branch: 'main',
      git_short_sha: 'abc123d',
      git_author: 'test-author',
      git_date: '2024-01-15',
      git_message: 'test commit',
      git_dirty: false,
      generator_version: '1.0.0',
    };

    const adf = generateADF(mockOperation, metadata);
    const content = (adf as any).content;

    // Find info panel
    const panels = content.filter((node: any) => node.type === 'panel');
    assert.ok(panels.length > 0, 'Should have at least one panel');

    // Check if metadata is in the panel
    const adfString = JSON.stringify(adf);
    assert.ok(adfString.includes('abc123def456'), 'Should include git hash');
    assert.ok(adfString.includes('staging'), 'Should include environment');
  });

  it('should handle sub-steps correctly', () => {
    // Use shared fixture with sub-steps
    const adfString = generateADFString(operationWithSubSteps);

    // Check for substep identifiers (1a, 1b)
    assert.ok(adfString.includes('Sub Step 1'), 'Should include substep 1');
    assert.ok(adfString.includes('Sub Step 2'), 'Should include substep 2');
  });

  it('should render overview section with flexible metadata fields', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('withOverview');

    const adf = generateADF(operation);
    const content = (adf as any).content;

    // Find Overview heading
    const overviewHeading = content.find(
      (node: any) =>
        node.type === 'heading' &&
        node.attrs?.level === 2 &&
        node.content?.[0]?.text === 'Overview',
    );

    assert.ok(overviewHeading, 'Should have Overview section heading');

    // Find overview table (should be right after the heading)
    const overviewHeadingIndex = content.indexOf(overviewHeading);
    const overviewTable = content[overviewHeadingIndex + 1];

    assert.strictEqual(
      overviewTable?.type,
      'table',
      'Should have overview table after heading',
    );

    // Verify table has 2 columns (Item | Specification)
    const headerRow = overviewTable.content[0];
    assert.strictEqual(
      headerRow.content.length,
      2,
      'Overview table should have 2 columns',
    );

    // Verify overview data is present
    const adfString = generateADFString(operation);
    assert.ok(
      adfString.includes('Release Date'),
      'Should include Release Date',
    );
    assert.ok(
      adfString.includes('23 Jul 2025'),
      'Should include Release Date value',
    );
    assert.ok(
      adfString.includes('Release Notes'),
      'Should include Release Notes',
    );
    assert.ok(
      adfString.includes('DEPLOY-1042'),
      'Should include Release Ticket value',
    );
    assert.ok(
      adfString.includes('Manual Status'),
      'Should include Manual Status',
    );
    assert.ok(adfString.includes('APPROVED'), 'Should include APPROVED status');
  });

  it('renders expect checks as a checkbox list in ADF output', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('withArrayExpect');

    const adfString = generateADFString(operation);

    assert.ok(
      adfString.includes('- [ ] contains: Running'),
      'should render the first check as a checkbox list item',
    );
    assert.ok(
      adfString.includes('- [ ] does not contain: Error'),
      'should render the second check as a checkbox list item',
    );
  });

  it('resolves common_variables references in foreach-expanded step names with --resolve-vars', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('foreachVariableValues');

    const adfString = generateADFString(operation, undefined, undefined, true);

    assert.ok(
      adfString.includes('foreach title test (a@example.com)'),
      'should resolve common_variables reference in step name',
    );
  });

  it('substitutes variables in expect rendering when --resolve-vars is set', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('confluenceScriptAndExpect');

    const resolvedAdf = generateADFString(
      operation,
      undefined,
      'staging',
      true,
    );
    assert.ok(
      resolvedAdf.includes('- [ ] 0'),
      'should resolve ${REPLICA_COUNT} to its numeric value 0 in expect',
    );
    assert.ok(
      !resolvedAdf.includes('${REPLICA_COUNT}'),
      'should not leave unresolved ${REPLICA_COUNT} placeholder when resolving vars',
    );

    const unresolvedAdf = generateADFString(
      operation,
      undefined,
      'staging',
      false,
    );
    assert.ok(
      unresolvedAdf.includes('${REPLICA_COUNT}'),
      'should preserve literal ${REPLICA_COUNT} placeholder when not resolving vars',
    );
  });

  it('renders expect checks for sub-steps in ADF output', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('confluenceScriptAndExpect');

    const adfString = generateADFString(operation, undefined, 'staging');

    assert.ok(
      adfString.includes('- [ ] contains: Running'),
      'should render sub-step contains check as a checkbox list item',
    );
    assert.ok(
      adfString.includes('- [ ] does not contain: Failed'),
      'should render sub-step not_contains check as a checkbox list item',
    );
  });

  it('preserves original step numbers across environments when steps are skipped by when (--env)', async () => {
    // when-and-variants.yaml:
    //   step 1: when: [prod]    → only prod
    //   step 2: all envs
    //   step 3: when: [staging, preprod]
    //   step 4: all envs
    //   step 5: when: [preprod, prod]
    const whenYaml = loadYaml('whenAndVariants');
    const operation = yaml.load(whenYaml) as Operation;

    // prod sees steps 1, 2, 4, 5 → numbers must remain 1, 2, 4, 5
    const prodAdf = generateADFString(operation, undefined, 'prod');
    assert.ok(prodAdf.includes('Step 1:'), 'prod: step 1 keeps number 1');
    assert.ok(prodAdf.includes('Step 2:'), 'prod: step 2 keeps number 2');
    // A step `when:` leaves out keeps its number as a one-line row (name +
    // where it runs), never its command.
    assert.ok(
      prodAdf.includes('⏭ Step 3: Run integration tests'),
      'prod: staging/preprod-only step 3 shown as left out',
    );
    assert.ok(
      prodAdf.includes('Not in prod: runs only in staging, preprod'),
      'prod: says where step 3 runs',
    );
    assert.ok(
      !prodAdf.includes('npm run test:integration'),
      'prod: step 3 command not shown',
    );
    assert.ok(prodAdf.includes('Step 4:'), 'prod: step 4 keeps number 4');
    assert.ok(prodAdf.includes('Step 5:'), 'prod: step 5 keeps number 5');

    // staging sees steps 2, 3, 4 → numbers must remain 2, 3, 4
    const stagingAdf = generateADFString(operation, undefined, 'staging');
    assert.ok(
      stagingAdf.includes('⏭ Step 1: Enable production monitoring'),
      'staging: prod-only step 1 shown as left out',
    );
    assert.ok(
      !stagingAdf.includes('Configure DataDog production alerts'),
      'staging: step 1 body not shown',
    );
    assert.ok(stagingAdf.includes('Step 2:'), 'staging: step 2 keeps number 2');
    assert.ok(stagingAdf.includes('Step 3:'), 'staging: step 3 keeps number 3');
    assert.ok(stagingAdf.includes('Step 4:'), 'staging: step 4 keeps number 4');
    assert.ok(
      stagingAdf.includes('⏭ Step 5: Database migration'),
      'staging: preprod/prod-only step 5 shown as left out',
    );
    assert.ok(
      !stagingAdf.includes('npm run migrate'),
      'staging: step 5 command not shown',
    );
  });

  it('renders an operator evidence-capture prompt when no results exist', async () => {
    const { parseFixture } = await import('../fixtures/fixtures');
    const operation = await parseFixture('evidenceRequired');

    const adfString = generateADFString(operation, undefined, 'staging');

    assert.ok(
      adfString.includes('# Paste command output here'),
      'command_output evidence prompts the operator to paste output',
    );
    assert.ok(
      !adfString.includes('Paste evidence here'),
      'non-command_output evidence renders no generic placeholder',
    );
  });

  it('embeds file-based command_output evidence content (not just the path)', async () => {
    const path = await import('node:path');
    const { parseFixture, getFixturePath } = await import(
      '../fixtures/fixtures'
    );
    const operation = await parseFixture('evidenceWithFileResults');
    const operationDir = path.dirname(
      getFixturePath('evidenceWithFileResults'),
    );

    const adfString = generateADFString(
      operation,
      undefined,
      'staging',
      false,
      operationDir,
    );

    assert.ok(
      adfString.includes('deployment.apps/web-server created'),
      'reads and embeds the command_output file content into ADF',
    );
    assert.ok(
      !adfString.includes('File: ./evidence/staging-deploy.log'),
      'does not fall back to a bare "File:" path for readable command_output files',
    );
  });
});
