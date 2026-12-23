import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';

/**
 * Centralized fixture path mapping
 *
 * Benefits:
 * - Type-safe fixture references with autocomplete
 * - Single source of truth for fixture locations
 * - Easy to reuse examples/*.yaml files
 * - No hardcoded paths scattered across tests
 */
export const FIXTURES = {
  // ===== Valid Operations =====
  // Reuse existing examples where possible
  deployment: 'examples/deployment.yaml',
  progressiveRollout: 'examples/progressive-rollout.yaml',
  multiRegion: 'examples/multi-region-deployment.yaml',
  complexDeployment: 'examples/complex-deployment.yaml',
  nestedDeployment: 'examples/nested-deployment.yaml',
  deploymentWithGroups: 'examples/deployment-with-groups.yaml',

  // Test-specific valid fixtures
  minimal: 'tests/fixtures/operations/valid/minimal.yaml',
  enhanced: 'tests/fixtures/operations/valid/enhanced.yaml',
  enhancedStepFields:
    'tests/fixtures/operations/valid/enhanced-step-fields.yaml',
  enhancedPreflight: 'tests/fixtures/operations/valid/enhanced-preflight.yaml',
  deploymentTest: 'tests/fixtures/operations/valid/deployment-test.yaml',
  withOverview: 'tests/fixtures/operations/valid/with-overview.yaml',

  // ===== Invalid Operations =====
  invalid: 'tests/fixtures/operations/invalid/missing-fields.yaml',
  missingTemplate: 'tests/fixtures/operations/invalid/missing-template.yaml',
  missingTemplateVars:
    'tests/fixtures/operations/invalid/missing-template-vars.yaml',
  deprecatedEvidenceFields:
    'tests/fixtures/operations/invalid/deprecated-evidence-fields.yaml',
  evidenceTypo: 'tests/fixtures/operations/invalid/evidence-typo.yaml',
  expectShapeMismatch:
    'tests/fixtures/operations/invalid/expect-shape-mismatch.yaml',

  // ===== Feature-Specific Tests =====
  // Foreach & Matrix
  foreachLoop: 'tests/fixtures/operations/features/foreach-loop.yaml',
  rollbackSessionInherit:
    'tests/fixtures/operations/features/rollback-session-inherit.yaml',
  substepSessionInherit:
    'tests/fixtures/operations/features/substep-session-inherit.yaml',
  matrixForeach: 'tests/fixtures/operations/features/matrix-foreach.yaml',
  matrixWithFilters:
    'tests/fixtures/operations/features/matrix-with-filters.yaml',
  foreachVariableValues:
    'tests/fixtures/operations/features/foreach-variable-values.yaml',
  matrixVariableValues:
    'tests/fixtures/operations/features/matrix-variable-values.yaml',
  foreachWithSubsteps:
    'tests/fixtures/operations/features/foreach-with-substeps.yaml',
  topLevelVariables:
    'tests/fixtures/operations/features/top-level-variables.yaml',

  // Wholesale environment import (uses:)
  envUsesImport: 'tests/fixtures/operations/features/env-uses-import.yaml',
  envUsesManifest: 'tests/fixtures/operations/features/env-uses-manifest.yaml',
  envUsesMissing: 'tests/fixtures/operations/features/env-uses-missing.yaml',
  envUsesMalformed:
    'tests/fixtures/operations/features/env-uses-malformed.yaml',

  // Conditional steps
  conditional: 'tests/fixtures/operations/features/conditional.yaml',
  stepConditions: 'tests/fixtures/operations/features/step-conditions.yaml',

  // Variable resolution
  variableInCodeBlock:
    'tests/fixtures/operations/valid/variable-in-code-block.yaml',

  // Section headings
  sectionHeading: 'tests/fixtures/operations/features/section-heading.yaml',
  sectionHeadingFirst:
    'tests/fixtures/operations/features/section-heading-first.yaml',

  // Structured timeline objects (start/duration/after)
  structuredTimeline:
    'tests/fixtures/operations/features/structured-timeline.yaml',

  // options.substitute_vars: false keeps ${VAR} literal even with --resolve-vars
  substituteVarsOff:
    'tests/fixtures/operations/features/substitute-vars-off.yaml',

  // Nested sub-steps
  nestedSubSteps2Levels:
    'tests/fixtures/operations/features/nested-substeps-2-levels.yaml',
  nestedSubSteps3Levels:
    'tests/fixtures/operations/features/nested-substeps-3-levels.yaml',
  nestedSubSteps4Levels:
    'tests/fixtures/operations/features/nested-substeps-4-levels.yaml',
  nestedSubStepsWithSections:
    'tests/fixtures/operations/features/nested-substeps-with-sections.yaml',
  manySubSteps: 'tests/fixtures/operations/features/many-substeps.yaml',

  // Evidence with results
  evidenceWithResults:
    'tests/fixtures/operations/features/evidence-with-results.yaml',
  evidenceWithFileResults:
    'tests/fixtures/operations/features/evidence-with-file-results.yaml',
  // link / text evidence: results in every format + recorded during a run
  evidenceKinds: 'tests/fixtures/operations/features/evidence-kinds.yaml',
  reviewerAndEnvEvidence:
    'tests/fixtures/operations/features/reviewer-and-env-evidence.yaml',

  // Step dependencies (needs)
  stepNeeds: 'tests/fixtures/operations/features/step-needs.yaml',
  needsCycle: 'tests/fixtures/operations/invalid/needs-cycle.yaml',
  needsForwardRef: 'tests/fixtures/operations/invalid/needs-forward-ref.yaml',
  needsPrerequisite:
    'tests/fixtures/operations/features/needs-prerequisite.yaml',
  needsPrerequisiteChain:
    'tests/fixtures/operations/features/needs-prerequisite-chain.yaml',
  needsFragment: 'tests/fixtures/operations/features/needs-fragment.yaml',
  ganttSubstepPhase:
    'tests/fixtures/operations/features/gantt-substep-phase.yaml',
  needsSubstep: 'tests/fixtures/operations/features/needs-substep.yaml',
  runManifestSubstep:
    'tests/fixtures/operations/features/run-manifest-substep.yaml',
  substepInheritedVariables:
    'tests/fixtures/operations/features/substep-inherited-variables.yaml',
  rollbackPerEnv: 'tests/fixtures/operations/features/rollback-per-env.yaml',
  parentWithWork: 'tests/fixtures/operations/features/parent-with-work.yaml',
  needsSection: 'tests/fixtures/operations/features/needs-section.yaml',
  rollbackEntryVariables:
    'tests/fixtures/operations/features/rollback-entry-variables.yaml',

  // Run manifest: operation with explicit step ids
  withStepIds: 'tests/fixtures/operations/features/with-step-ids.yaml',

  // Rollback steps carrying evidence (both step-level and operation-level)
  rollbackWithEvidence:
    'tests/fixtures/operations/features/rollback-with-evidence.yaml',

  // Rollback for sub-steps
  substepRollback: 'tests/fixtures/operations/features/substep-rollback.yaml',

  // Parent step with both sub_steps and rollback
  parentStepWithSubstepsAndRollback:
    'tests/fixtures/operations/features/parent-step-with-substeps-and-rollback.yaml',

  // Nested sub-step with rollback
  nestedSubstepWithRollback:
    'tests/fixtures/operations/features/nested-substep-with-rollback.yaml',

  // Operation-level rollback plan whose steps nest sub_steps
  globalRollbackSubsteps:
    'tests/fixtures/operations/features/global-rollback-substeps.yaml',

  // `when:` on rollback entries at every level (nested sub-steps included)
  rollbackNestedWhen:
    'tests/fixtures/operations/features/rollback-nested-when.yaml',

  // Step-level rollback (Step.rollback) whose rollback step nests sub_steps
  stepRollbackSubsteps:
    'tests/fixtures/operations/features/step-rollback-substeps.yaml',

  // Global rollback that aggregates per-step rollbacks (aggregate_step_rollbacks)
  aggregatedGlobalRollback:
    'tests/fixtures/operations/features/aggregated-global-rollback.yaml',

  // aggregate_step_rollbacks with step names whose slugs collide
  rollbackAnchorCollision:
    'tests/fixtures/operations/features/rollback-anchor-collision.yaml',

  // Rollback steps with foreach/matrix (step-level + operation-level + nested)
  rollbackForeach: 'tests/fixtures/operations/features/rollback-foreach.yaml',

  // Rollback steps composed from a reusable file via uses:/with: (both sites)
  rollbackWithUses:
    'tests/fixtures/operations/features/rollback-with-uses.yaml',

  // Shell ${X:?}/${X:-…} parameter-expansion guards inside a uses:-imported
  // file — shell constructs, not required template variables
  usesWithShellGuards:
    'tests/fixtures/operations/features/uses-with-shell-guards.yaml',

  // Script file import
  withScript: 'tests/fixtures/operations/features/with-script.yaml',
  confluenceScriptAndExpect:
    'tests/fixtures/operations/features/confluence-script-and-expect.yaml',

  // Cross-format render parity (all StepContent fields)
  allContentFields:
    'tests/fixtures/operations/features/all-content-fields.yaml',

  // When and Variants
  whenAndVariants: 'tests/fixtures/operations/features/when-and-variants.yaml',

  // Preflight instruction and pre-fenced command
  preflightInstruction:
    'tests/fixtures/operations/features/preflight-instruction.yaml',

  // Sidecar run mode
  sidecar: 'tests/fixtures/operations/features/sidecar.yaml',

  // ${VAR} rendering in run mode
  varRendering: 'tests/fixtures/operations/features/var-rendering.yaml',

  // Sessions / execution engine
  withSessions: 'tests/fixtures/operations/features/with-sessions.yaml',
  twoSessions: 'tests/fixtures/operations/features/e2e-two-sessions.yaml',
  tmuxSessionName:
    'tests/fixtures/operations/features/e2e-tmux-session-name.yaml',
  withCaptureExpect:
    'tests/fixtures/operations/features/with-capture-expect.yaml',
  withArrayExpect: 'tests/fixtures/operations/features/with-array-expect.yaml',
  withRetryExpect: 'tests/fixtures/operations/features/with-retry-expect.yaml',
  withNumericExpect:
    'tests/fixtures/operations/features/with-numeric-expect.yaml',
  withNumericContains:
    'tests/fixtures/operations/features/with-numeric-contains.yaml',

  // ===== Confluence Generator Tests =====
  multiLineCommand:
    'tests/fixtures/operations/confluence/multi-line-command.yaml',
  subSteps: 'tests/fixtures/operations/confluence/sub-steps.yaml',
  dependencies: 'tests/fixtures/operations/confluence/dependencies.yaml',
  conditionalConfluence:
    'tests/fixtures/operations/confluence/conditional.yaml',
  markdownInstructions:
    'tests/fixtures/operations/confluence/markdown-instructions.yaml',
  markdownWithVariables:
    'tests/fixtures/operations/confluence/markdown-with-variables.yaml',
  stepWithVariables:
    'tests/fixtures/operations/confluence/step-with-variables.yaml',
  markdownLinks: 'tests/fixtures/operations/confluence/markdown-links.yaml',
  globalRollback: 'tests/fixtures/operations/confluence/global-rollback.yaml',
  ganttTimeline: 'tests/fixtures/operations/confluence/gantt-timeline.yaml',
  evidenceRequired:
    'tests/fixtures/operations/confluence/evidence-required.yaml',

  // Multi-operator / PIC focus mode
  multiOperator: 'tests/fixtures/operations/features/multi-operator.yaml',

  // When-gate environment filtering in run/sidecar mode
  whenEnvFilter: 'tests/fixtures/operations/features/when-env-filter.yaml',

  // Steps when: leaves out keep their number in every manual (one-line entry)
  whenScopeGaps: 'tests/fixtures/operations/features/when-scope-gaps.yaml',

  // when: filtering with aggregate_step_rollbacks (regression for rollback leak)
  rollbackWhenAggregate:
    'tests/fixtures/operations/features/rollback-when-aggregate.yaml',

  // Regression: explicit rollback.steps with when: gating (non-empty plan steps)
  rollbackWhenAggregateGlobal:
    'tests/fixtures/operations/features/rollback-when-aggregate-global.yaml',

  // Correct pattern: per-env foreach/matrix rollback steps each gated with when:
  // Documents the limitation that a mixed foreach.matrix (spanning environments)
  // has no per-entry when: — split into separate steps with when: instead.
  rollbackMatrixEnvScope:
    'tests/fixtures/operations/features/rollback-matrix-env-scope.yaml',
  // A variable value referencing another variable, in every layer (group,
  // env, step, with:, template defaults, foreach): must resolve identically
  // in manuals and the run.
  variableChains: 'tests/fixtures/operations/features/variable-chains.yaml',
  lintCommandRules:
    'tests/fixtures/operations/features/lint-command-rules.yaml',
  lintSuppression: 'tests/fixtures/operations/features/lint-suppression.yaml',
  lintVariants: 'tests/fixtures/operations/features/lint-variants.yaml',
  lintVagueDecision:
    'tests/fixtures/operations/features/lint-vague-decision.yaml',
  lintTerminology: 'tests/fixtures/operations/features/lint-terminology.yaml',
} as const;

/**
 * Load YAML content from a fixture file
 *
 * @param key - Fixture key from FIXTURES mapping
 * @returns Raw YAML file content as string
 *
 * @example
 * const yamlContent = loadYaml('minimal');
 * // Returns: "name: Minimal Test\nversion: 1.0.0\n..."
 */
export function loadYaml(key: keyof typeof FIXTURES): string {
  const fixturePath = FIXTURES[key];
  const absolutePath = join(process.cwd(), fixturePath);

  try {
    return readFileSync(absolutePath, 'utf-8');
  } catch (error) {
    throw new Error(
      `Failed to load fixture "${key}" from ${fixturePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Parse a fixture file into an Operation object
 *
 * @param key - Fixture key from FIXTURES mapping
 * @returns Parsed Operation object
 *
 * @example
 * const operation = await parseFixture('deployment');
 * assert.strictEqual(operation.name, 'Deploy Web Server');
 */
export async function parseFixture(
  key: keyof typeof FIXTURES,
): Promise<Operation> {
  const fixturePath = FIXTURES[key];
  const absolutePath = join(process.cwd(), fixturePath);

  try {
    return await parseOperation(absolutePath);
  } catch (error) {
    throw new Error(
      `Failed to parse fixture "${key}" from ${fixturePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Get absolute path to a fixture file
 * Useful for CLI tests that need to pass file paths
 *
 * @param key - Fixture key from FIXTURES mapping
 * @returns Absolute file path to the fixture
 *
 * @example
 * const path = getFixturePath('deployment');
 * execSync(`npx tsx src/cli/index.ts validate ${path}`);
 */
export function getFixturePath(key: keyof typeof FIXTURES): string {
  return join(process.cwd(), FIXTURES[key]);
}
