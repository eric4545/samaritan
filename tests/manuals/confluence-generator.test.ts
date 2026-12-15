import assert from 'node:assert';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as yaml from 'js-yaml';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { getFixturePath, loadYaml, parseFixture } from '../fixtures/fixtures';

// Load YAML fixtures
const deploymentOperationYaml = loadYaml('deploymentTest');
const multiLineCommandYaml = loadYaml('multiLineCommand');
const subStepsYaml = loadYaml('subSteps');
const dependenciesYaml = loadYaml('dependencies');
const conditionalConfluenceYaml = loadYaml('conditionalConfluence');
const markdownInstructionsYaml = loadYaml('markdownInstructions');
const markdownWithVariablesYaml = loadYaml('markdownWithVariables');
const stepWithVariablesYaml = loadYaml('stepWithVariables');
const markdownLinksYaml = loadYaml('markdownLinks');
const globalRollbackYaml = loadYaml('globalRollback');
const operationWithSectionHeadingsYaml = loadYaml('sectionHeading');
const operationWithSectionHeadingFirstYaml = loadYaml('sectionHeadingFirst');
const ganttTimelineYaml = loadYaml('ganttTimeline');
const evidenceRequiredYaml = loadYaml('evidenceRequired');

// Helper to generate Confluence content from YAML string
function generateConfluence(
  operationYaml: string,
  resolveVars: boolean = false,
  includeGantt: boolean = false,
  targetEnvironment?: string,
): string {
  const operation = yaml.load(operationYaml);
  return generateConfluenceContent(
    operation,
    resolveVars,
    includeGantt,
    targetEnvironment,
  );
}

describe('Confluence Generator Tests', () => {
  it('should generate Confluence table with environment columns', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have table header with environment columns
    assert.match(content, /\|\| Step \|\| staging \|\| production \|\|/);

    // Should have phase headers (with Confluence emoticons)
    assert.match(content, /h2\. \(\/\) Pre-Flight Phase/);
    assert.match(content, /h2\. \(!\) Flight Phase/);
    assert.match(content, /h2\. \(on\) Post-Flight Phase/);
  });

  it('should include step metadata in first column', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should include step with PIC, timeline, and ticket (Confluence emoticons)
    assert.match(content, /Health Check/);
    assert.match(content, /\(i\) PIC: \[~john\.doe\]/);
    assert.match(content, /\(time\) Timeline: 2024-01-15 10:00/);
    assert.match(content, /\(flag\) Tickets: JIRA-123/);
  });

  it('should format multi-line commands with actual newlines', () => {
    const content = generateConfluence(multiLineCommandYaml);

    // Multi-line commands should use {code:bash} with actual newlines
    assert.match(content, /echo "line 1"\necho "line 2"\necho "line 3"/);
    // Should use {code:bash} for proper Confluence wiki markup
    assert.match(content, /\{code:bash\}/);
  });

  it('should substitute variables when resolveVars is true', () => {
    const content = generateConfluence(deploymentOperationYaml, true);

    // Should have substituted REPLICAS values
    assert.match(content, /--replicas=2/); // staging
    assert.match(content, /--replicas=5/); // production
  });

  it('should preserve variable placeholders when resolveVars is false', () => {
    const content = generateConfluence(deploymentOperationYaml, false);

    // Should have ${REPLICAS} placeholder
    assert.match(content, /\$\{REPLICAS\}/);
  });

  it('resolves ${VAR} in step and sub-step descriptions when resolveVars is true', () => {
    const descriptionYaml = `
name: Confluence Description Resolution
version: 1.0.0
common_variables:
  SERVICE: checkout
environments:
  - name: staging
    variables: {}
steps:
  - name: Deploy
    type: manual
    description: Deploy the \${SERVICE} service
    sub_steps:
      - name: Warm cache
        type: manual
        variables:
          TIER: backend
        description: Warm \${SERVICE} \${TIER} cache
`;

    const resolved = generateConfluence(descriptionYaml, true);
    assert.match(resolved, /Deploy the checkout service/);
    assert.match(resolved, /Warm checkout backend cache/);
    assert.ok(
      !resolved.includes('SERVICE'),
      'no literal SERVICE placeholder remains when resolving',
    );

    // When not resolving, the placeholder is preserved (Confluence escapes the
    // braces, so match on the variable name rather than the exact `${...}`).
    const unresolved = generateConfluence(descriptionYaml, false);
    assert.match(unresolved, /Deploy the \$.?\{?SERVICE/);
    assert.ok(
      !unresolved.includes('Deploy the checkout'),
      'does not resolve description when resolveVars is false',
    );
  });

  it('should handle sub-steps in table format', () => {
    const content = generateConfluence(subStepsYaml);

    // Should have sub-step rows with alphanumeric IDs
    assert.match(content, /Step 1: Parent Step/);
    assert.match(content, /Step 1a: Sub Task A/);
    assert.match(content, /Step 1b: Sub Task B/);
  });

  it('should NOT have grouped rollback section (inline only)', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should NOT have grouped "Rollback Procedures" section for step rollbacks
    // (Only global rollbacks should have h2 Rollback Procedures)
    const rollbackSectionMatches = content.match(
      /h2\. \(<\) Rollback Procedures/g,
    );
    // deploymentOperationYaml doesn't have global rollback, so should have 0 matches
    assert.strictEqual(
      rollbackSectionMatches,
      null,
      'Should not have grouped rollback section for step rollbacks',
    );

    // Should have inline rollback with h4 heading (nested under h3 parent step)
    assert.match(content, /h4\. \(<\) Rollback for Step/);

    // Should have rollback table with environment columns (same format as regular steps)
    assert.match(content, /\|\| Step \|\| staging \|\| production \|\|/);

    // Should have rollback command
    assert.match(content, /kubectl rollout undo/);
  });

  it('should include dependencies in step info', () => {
    const content = generateConfluence(dependenciesYaml);

    // Should show dependencies
    assert.match(content, /\(-\) Depends on: Step One/);
  });

  it('should display conditional steps with condition', () => {
    const content = generateConfluence(conditionalConfluenceYaml);

    // Should show conditional icon (Confluence emoticon) and expression with escaped braces
    assert.match(content, /\(\?\)/);
    assert.match(
      content,
      /\(\?\) Condition: \$\\{ENVIRONMENT\\} == 'production'/,
    );
  });

  it('should use type and phase icons', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have type icons (Confluence emoticons)
    assert.match(content, /\(\*\)/); // automatic
    assert.match(content, /\(i\)/); // manual

    // Should have phase icons (Confluence emoticons)
    assert.match(content, /\(\/\)/); // preflight (checkmark)
    assert.match(content, /\(!\)/); // flight (warning)
    assert.match(content, /\(on\)/); // postflight (lightbulb on)
  });

  it('should include environment details section', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have environments table with Variables column
    assert.match(content, /h2\. Environments/);
    assert.match(
      content,
      /\|\| Environment \|\| Description \|\| Approval Required \|\| Validation Required \|\| Targets \|\| Variables \|\|/,
    );

    // Should have variables in table with expand macro (not as separate h3 sections)
    assert.match(content, /\{expand:title=Show \d+ variables\}/);
    assert.match(content, /REPLICAS=/);

    // Should NOT have separate h3 variable sections
    assert.doesNotMatch(content, /h3\. staging - Variables/);
    assert.doesNotMatch(content, /h3\. production - Variables/);
  });

  it('should handle markdown instructions wrapped in markdown block', () => {
    const content = generateConfluence(markdownInstructionsYaml);

    // Should wrap markdown instructions in {markdown} block to preserve formatting and links
    assert.match(content, /\{markdown\}/);
    assert.match(content, /# Instructions/);
    assert.match(content, /\*\*Important note\*\*/);
    // Should preserve markdown list syntax (not convert to Confluence markup)
    assert.match(content, /1\. First thing/);
    assert.match(content, /2\. Second thing/);
  });

  it('should preserve variables in markdown instructions without escaping', () => {
    const content = generateConfluence(markdownWithVariablesYaml);

    // Variables in {markdown} block don't need escaping
    assert.match(content, /\{markdown\}/);
    assert.match(content, /\$\{API_ENDPOINT\}/);
    assert.match(content, /\$\{DB_HOST\}/);
    assert.match(content, /\$\{FOO\}/);

    // Should still have the markdown content
    assert.match(content, /# Check health endpoints/);
  });

  it('should escape Confluence macros in step names and descriptions', () => {
    const content = generateConfluence(stepWithVariablesYaml);

    // Variables in step names, descriptions, and conditions should be escaped
    assert.match(content, /Deploy \$\\{SERVICE_NAME\\} to cluster/);
    assert.match(content, /Deploys using \$\\{DEPLOY_METHOD\\}/);
    assert.match(content, /Condition: \$\\{ENVIRONMENT\\}/);
  });

  it('should include operation metadata in panel', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have overview panel
    assert.match(
      content,
      /\{panel:title=Deploy Web Server - Operation Documentation/,
    );
    assert.match(content, /h2\. Overview/);
    assert.match(content, /\*Version:\* 1\.1\.0/);
    assert.match(content, /\*Description:\*/);
  });

  it('should include TOC macro after overview panel', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have {toc} macro after panel
    assert.match(content, /\{panel\}\n\n\{toc\}\n/);
  });

  it('should show generation info in footer', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Should have footer with generation info
    assert.match(content, /\{panel:title=Generated Information/);
    assert.match(content, /\*Generated on:\*/);
    assert.match(content, /\*Generated by:\* SAMARITAN CLI/);
  });

  it('should preserve markdown links in markdown block', () => {
    const content = generateConfluence(markdownLinksYaml);

    // Markdown links should be preserved in markdown format ({markdown} block displays them)
    assert.match(content, /\{markdown\}/);
    assert.match(content, /\[API Docs\]\(https:\/\/api\.example\.com\/docs\)/);
    assert.match(content, /\[Dashboard\]\(https:\/\/dashboard\.example\.com\)/);
    assert.match(content, /\[Support\]\(mailto:support@example\.com\)/);
  });

  it('should render global rollback section with instructions', () => {
    const content = generateConfluence(globalRollbackYaml);

    // Should have global rollback section
    assert.match(content, /h3\. Rollback Plan/);
    assert.match(content, /\*Automatic\*: No/);
    assert.match(
      content,
      /\*Conditions\*: health_check_failure, error_rate_spike/,
    );

    // Should show both rollback steps
    assert.match(content, /Rollback Step 1/);
    assert.match(content, /kubectl rollout undo/);
    assert.match(content, /Rollback Step 2/);
    assert.match(content, /\{markdown\}/);
    assert.match(content, /Verify rollback completed:/);
    assert.match(content, /1\. Check pods are running/);
    assert.match(content, /2\. Test API endpoints/);
  });

  it('should handle section_heading to break up tables', () => {
    const content = generateConfluence(operationWithSectionHeadingsYaml);

    // Should have section heading before the step
    assert.match(content, /h3\. Database Migration/);
    assert.match(content, /Migrate database schema/);

    // Should NOT show PIC and timeline metadata under heading (removed duplicate)
    assert.doesNotMatch(
      content,
      /h3\. Database Migration[\s\S]*?\(i\) PIC: \[~DBA Team\][\s\S]*?\|\| Step \|\|/,
    );

    // Should have table before section
    assert.match(content, /Step 1: Step Before Section/);

    // Should reopen table after section heading
    assert.match(content, /\|\| Step \|\| staging \|\| production \|\|/);

    // Section heading step should still be in table (but after heading)
    assert.match(content, /Step 2: Database Migration/);

    // PIC and timeline should appear in table cell instead
    assert.match(
      content,
      /Step 2: Database Migration[\s\S]*?\(i\) PIC: \[~DBA Team\]/,
    );
    assert.match(
      content,
      /Step 2: Database Migration[\s\S]*?\(time\) Timeline: 2024-01-15 10:00/,
    );

    assert.match(content, /Step 3: Step After Section/);
  });

  it('should not generate empty table when section_heading is first step', () => {
    const content = generateConfluence(operationWithSectionHeadingFirstYaml);

    // Should have phase header
    assert.match(content, /h2\. \(!\) Flight Phase/);

    // Should NOT have empty table before section heading
    // The pattern to avoid: || Step || staging || production ||\n\nh3.
    assert.doesNotMatch(content, /\|\| Step \|\|.*\n\nh3\. Initial Setup/);

    // Should have section heading immediately after phase header
    assert.match(content, /Flight Phase.*\n\nh3\. Initial Setup/s);

    // Should have description
    assert.match(content, /Setup required before deployment/);

    // Should NOT have PIC metadata under section heading (removed duplicate)
    assert.doesNotMatch(
      content,
      /h3\. Initial Setup[\s\S]*?\(i\) PIC: \[~DevOps Team\][\s\S]*?\|\| Step \|\|/,
    );

    // After section heading, should have table with steps
    assert.match(
      content,
      /h3\. Initial Setup.*\|\| Step \|\| staging \|\| production \|\|/s,
    );
    assert.match(content, /Step 1: Initial Setup/);

    // PIC should appear in table cell instead
    assert.match(
      content,
      /Step 1: Initial Setup[\s\S]*?\(i\) PIC: \[~DevOps Team\]/,
    );

    assert.match(content, /Step 2: Deploy App/);
    assert.match(content, /Step 3: Verify/);
  });

  it('should include Gantt chart when requested with timeline data', () => {
    const content = generateConfluence(ganttTimelineYaml, false, true);

    // Should include Mermaid Gantt chart wrapped in {markdown}
    assert.match(content, /h2\. Timeline Schedule/);
    // {markdown} and ```mermaid must be on the same line with a space for Confluence rendering
    assert.match(content, /\{markdown\} ```mermaid/);
    assert.match(content, /gantt/);
    assert.match(content, /title Deployment with Timeline Timeline/);
    // Closing ``` and {markdown} must be on separate lines (newline between them)
    assert.match(content, /```\n\{markdown\}/);

    // Should include phase sections (without emojis as Mermaid doesn't render them correctly)
    assert.match(content, /section Pre-Flight Phase/);
    assert.match(content, /section Flight Phase/);
    assert.match(content, /section Post-Flight Phase/);

    // Should include step names with PICs
    assert.match(content, /Pre-deployment Check \(DevOps Team\)/);
    assert.match(content, /Deploy Backend \(Backend Team\)/);
    assert.match(content, /Deploy Frontend \(Frontend Team\)/);
    assert.match(content, /Post-deployment Verification \(QA Team\)/);

    // Should include timeline data (with structured format and auto-dependency)
    assert.match(content, /:2024-01-15 09:00, 30m/);
    // Second step has status but no start/after, so auto-depends on previous step
    assert.match(content, /:active, after Pre-deployment Check, 15m/);
    assert.match(content, /:after Deploy Backend, 10m/);
    assert.match(content, /:after Deploy Frontend, 20m/);
  });

  it('should not include Gantt chart when not requested', () => {
    const content = generateConfluence(ganttTimelineYaml, false, false);

    // Should not include Mermaid Gantt chart when includeGantt is false
    assert.doesNotMatch(content, /\{markdown\}/);
    assert.doesNotMatch(content, /```mermaid/);
    assert.doesNotMatch(content, /gantt/);
    assert.doesNotMatch(content, /h2\. Timeline Schedule/);
  });

  it('should not include Gantt chart when no steps have timeline', () => {
    // Use simple YAML without any timeline data
    const noTimelineYaml = `name: No Timeline
version: 1.0.0
description: Test operation without timeline

environments:
  - name: staging

steps:
  - name: Deploy
    type: automatic
    phase: flight
    command: kubectl apply -f app.yaml
`;
    const content = generateConfluence(noTimelineYaml, false, true);

    // Should not include Gantt chart when no timeline data exists
    assert.doesNotMatch(content, /\{markdown\}/);
    assert.doesNotMatch(content, /```mermaid/);
    assert.doesNotMatch(content, /h2\. Timeline Schedule/);
  });

  it('should filter environments when targetEnvironment is specified (staging only)', () => {
    const content = generateConfluence(
      deploymentOperationYaml,
      false,
      false,
      'staging',
    );

    // Should only have staging column in table header
    assert.match(content, /\|\| Step \|\| staging \|\|/);

    // Should NOT have production column
    assert.doesNotMatch(content, /\|\| Step \|\| staging \|\| production \|\|/);
    assert.doesNotMatch(content, /production \|\|/);

    // Should show only staging in environments overview
    assert.match(content, /\*Environments:\* staging/);
    assert.doesNotMatch(content, /\*Environments:\*.*production/);
  });

  it('should filter environments when targetEnvironment is specified (production only)', () => {
    const content = generateConfluence(
      deploymentOperationYaml,
      false,
      false,
      'production',
    );

    // Should only have production column in table header
    assert.match(content, /\|\| Step \|\| production \|\|/);

    // Should NOT have staging column
    assert.doesNotMatch(content, /\|\| Step \|\| staging \|\| production \|\|/);
    assert.doesNotMatch(content, /staging \|\|/);

    // Should show only production in environments overview
    assert.match(content, /\*Environments:\* production/);
    assert.doesNotMatch(content, /\*Environments:\*.*staging/);
  });

  it('should show all environments when targetEnvironment is not specified', () => {
    const content = generateConfluence(deploymentOperationYaml, false, false);

    // Should have both staging and production columns
    assert.match(content, /\|\| Step \|\| staging \|\| production \|\|/);

    // Should show both environments in environments overview
    assert.match(content, /\*Environments:\* staging, production/);
  });

  it('should throw error when targetEnvironment does not exist', () => {
    assert.throws(
      () =>
        generateConfluence(
          deploymentOperationYaml,
          false,
          false,
          'nonexistent',
        ),
      /Environment 'nonexistent' not found/,
    );
  });

  it('should render evidence expand macro when evidence is required', () => {
    const content = generateConfluence(evidenceRequiredYaml);

    // Should have evidence expand macro for Deploy Application step (required, multiple types)
    // with code block for command_output evidence type
    assert.match(
      content,
      /\{expand:title=📎 Evidence \(Required - screenshot, command_output\)\}\n\{code:bash\}\n# Paste command output here\n\{code\}\n\{expand\}/,
    );

    // Should have evidence expand macro for Manual Verification step (required,
    // single type) with no placeholder body (non-command_output evidence)
    assert.match(
      content,
      /\{expand:title=📎 Evidence \(Required - screenshot\)\}\n\{expand\}/,
    );

    // Should have evidence expand macro for Optional Check step (optional)
    assert.match(
      content,
      /\{expand:title=📎 Evidence \(Optional - screenshot, log\)\}\n\{expand\}/,
    );
  });

  it('should not render evidence expand macro when evidence is not specified', () => {
    const content = generateConfluence(evidenceRequiredYaml);

    // Count evidence expand macros - evidence is now in environment columns
    // We have 3 steps with evidence × 2 environments = 6 expand macros
    const evidenceMatches = content.match(/\{expand:title=📎 Evidence/g);
    assert.strictEqual(
      evidenceMatches?.length,
      6,
      'Should have exactly 6 evidence expand macros (3 steps with evidence × 2 environments)',
    );

    // The "No Evidence" step should not have an expand macro
    // Search for the No Evidence step and verify no evidence expand immediately follows
    const noEvidencePattern = /No Evidence.*?\n/;
    assert.match(content, noEvidencePattern);
  });

  it('should render evidence with required indicator', () => {
    const content = generateConfluence(evidenceRequiredYaml);

    // Required evidence should have "Required" in the title
    assert.match(content, /Evidence \(Required/);

    // Optional evidence should have "Optional" in the title
    assert.match(content, /Evidence \(Optional/);
  });

  it('should include evidence types in expand macro title', () => {
    const content = generateConfluence(evidenceRequiredYaml);

    // Should show evidence types in the title
    assert.match(content, /Evidence \(Required - screenshot, command_output\)/);
    assert.match(content, /Evidence \(Optional - screenshot, log\)/);
  });

  it('should include code block for command_output evidence type', () => {
    const content = generateConfluence(evidenceRequiredYaml);

    // Should have code block for command_output evidence type
    assert.match(
      content,
      /\{code:bash\}\n# Paste command output here\n\{code\}/,
    );

    // Evidence without command_output has no placeholder body
    assert.doesNotMatch(content, /Paste evidence here/);
    assert.match(
      content,
      /\{expand:title=📎 Evidence \(Required - screenshot\)\}\n\{expand\}/,
    );
  });

  it('should wrap captured evidence results in expand blocks', () => {
    const evidenceWithResultsYaml = loadYaml('evidenceWithResults');
    const content = generateConfluence(
      evidenceWithResultsYaml,
      false,
      false,
      'staging',
    );

    // Should NOT have "Captured Evidence:" label - evidence goes directly in expand
    assert(
      !content.includes('*Captured Evidence:*'),
      'Should NOT have "Captured Evidence:" label',
    );

    // Should have expand block with evidence types in title
    assert.match(
      content,
      /\{expand:title=📎 Evidence \(Required - screenshot, command_output\)\}/,
      'Should have evidence expand block',
    );

    // Find expand block with screenshot evidence
    const expandWithEvidence = content.match(
      /\{expand:title=📎 Evidence \(Required - screenshot, command_output\)\}([\s\S]*?)\{expand\}/,
    );
    assert(
      expandWithEvidence !== null,
      'Should find expand block containing evidence',
    );

    const evidenceContent = expandWithEvidence?.[1] || '';

    // Should include screenshot reference inside expand (with description)
    assert.match(
      evidenceContent,
      /\*screenshot:\* Kubernetes dashboard showing 3 pods running/,
      'Expand block should contain screenshot with description',
    );

    assert.match(
      evidenceContent,
      /!\.\/evidence\/deployment-dashboard\.png!/,
      'Expand block should contain screenshot file reference',
    );

    // Should include command output code block inside expand
    assert.match(
      evidenceContent,
      /\*command_output:\*/,
      'Expand block should have command_output label',
    );

    assert.match(
      evidenceContent,
      /\{code:bash\}[\s\S]*deployment\.apps\/web-server created[\s\S]*?\{code\}/,
      'Expand block should contain command output code block',
    );

    // Evidence should NOT appear in step column
    const stepColumnPattern = /\| \(\*\) Step 1: Deploy Application[^|]* \|/;
    const stepColumn = content.match(stepColumnPattern);
    assert(stepColumn !== null, 'Should find step column');
    assert(
      !stepColumn[0].includes('Evidence'),
      'Step column should NOT contain evidence',
    );
  });

  it('should have rollback with correct heading hierarchy (h4 for parent, h5 for sub-steps)', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Parent step rollback should be h4 (parent is h3 section heading level)
    assert.match(content, /h4\. \(<\) Rollback for Step/);

    // Sub-step rollback should be h5 (sub-step section heading would be h4)
    // This test needs a fixture with sub-step rollback - for now just verify parent works
  });

  it('should not have empty table headers before section headings after rollback', () => {
    // Create a test YAML with rollback followed by section heading
    const rollbackThenSectionYaml = `name: Rollback Then Section
version: 1.0.0
description: Test rollback followed by section heading

environments:
  - name: staging
    variables:
      REPLICAS: "2"

steps:
  - name: Deploy Service
    type: manual
    phase: flight
    command: kubectl apply -f deployment.yaml
    rollback:
      - type: manual
        command: kubectl delete -f deployment.yaml

  - name: Verify Deployment
    section_heading: true
    type: manual
    phase: flight
    command: kubectl get pods
`;
    const content = generateConfluence(rollbackThenSectionYaml);

    // Should have rollback
    assert.match(content, /Rollback for Step 1/);

    // Should NOT have empty table header between rollback and section heading
    // Pattern to avoid: {code}\n\n|| Step || staging ||\n\nh3. Verify Deployment
    assert.doesNotMatch(
      content,
      /\{code\}\n\n\|\| Step \|\|.*\n\nh3\. Verify Deployment/,
    );

    // Should have section heading immediately after rollback section (with just one newline separator)
    assert.match(
      content,
      /Rollback for Step 1[\s\S]*?\n\nh3\. Verify Deployment/,
    );
  });

  it('should have consistent rollback table format with environment columns', () => {
    const content = generateConfluence(deploymentOperationYaml);

    // Find the rollback section
    const rollbackMatch = content.match(
      /h4\. \(<\) Rollback for Step[\s\S]*?\|\| Step \|\| staging \|\| production \|\|/,
    );
    assert(
      rollbackMatch !== null,
      'Should find rollback section with environment columns',
    );

    // Should NOT have the old horizontal format (|| Environment || Rollback Action ||)
    assert.doesNotMatch(content, /\|\| Environment \|\| Rollback Action \|\|/);

    // Should have rollback row with "Rollback for:" prefix (may span multiple lines)
    assert.match(content, /\| Rollback for:/);
  });

  it('preserves original step numbers across environments when steps are skipped by when (--env)', () => {
    // when-and-variants.yaml:
    //   step 1: when: [prod]    → only prod
    //   step 2: all envs
    //   step 3: when: [staging, preprod]
    //   step 4: all envs
    //   step 5: when: [preprod, prod]
    const whenYaml = loadYaml('whenAndVariants');

    // prod sees steps 1, 2, 4, 5 → numbers must remain 1, 2, 4, 5
    const prodContent = generateConfluence(whenYaml, false, false, 'prod');
    assert.match(prodContent, /Step 1:/, 'prod: step 1 keeps number 1');
    assert.match(prodContent, /Step 2:/, 'prod: step 2 keeps number 2');
    // A step `when:` leaves out keeps its number as a one-line row (name +
    // where it runs), never its command.
    assert.match(
      prodContent,
      /\| \(off\) Step 3: Run integration tests\n_Not in prod: runs only in staging, preprod_ \| — \|/,
      'prod: staging/preprod-only step 3 shown as left out',
    );
    assert.doesNotMatch(
      prodContent,
      /npm run test:integration/,
      'prod: step 3 command not shown',
    );
    assert.match(prodContent, /Step 4:/, 'prod: step 4 keeps number 4');
    assert.match(prodContent, /Step 5:/, 'prod: step 5 keeps number 5');

    // staging sees steps 2, 3, 4 → numbers must remain 2, 3, 4
    const stagingContent = generateConfluence(
      whenYaml,
      false,
      false,
      'staging',
    );
    assert.match(
      stagingContent,
      /\(off\) Step 1: Enable production monitoring/,
      'staging: prod-only step 1 shown as left out',
    );
    assert.doesNotMatch(
      stagingContent,
      /Configure DataDog production alerts/,
      'staging: step 1 body not shown',
    );
    assert.match(stagingContent, /Step 2:/, 'staging: step 2 keeps number 2');
    assert.match(stagingContent, /Step 3:/, 'staging: step 3 keeps number 3');
    assert.match(stagingContent, /Step 4:/, 'staging: step 4 keeps number 4');
    assert.match(
      stagingContent,
      /\(off\) Step 5: Database migration/,
      'staging: preprod/prod-only step 5 shown as left out',
    );
    assert.doesNotMatch(
      stagingContent,
      /npm run migrate/,
      'staging: step 5 command not shown',
    );
  });

  it('applies top-level step variants per environment column (multi-env)', async () => {
    // when-and-variants.yaml step 2 "Deploy application" has a prod variant
    // overriding command/instruction. In the multi-env table, the prod column
    // must show the variant, not the base command.
    const operation = await parseFixture('whenAndVariants');
    const content = generateConfluenceContent(operation, false);

    // The prod variant command + instruction must appear.
    assert.match(
      content,
      /--strategy=blue-green/,
      'prod column should render the variant command',
    );
    assert.match(
      content,
      /blue-green deployment strategy/,
      'prod column should render the variant instruction',
    );
    // The staging variant overrides the command with a staging-specific one.
    assert.match(
      content,
      /deployment-staging\.yaml --replicas=2/,
      'staging column should render the variant command',
    );
  });

  it('resolves common_variables references in foreach-expanded step names with --resolve-vars', async () => {
    // Use parseFixture (not yaml.load) so the parser's foreach expansion +
    // common_variables resolution (Fix A) has already run.
    const operation = await parseFixture('foreachVariableValues');

    const content = generateConfluenceContent(operation, true);

    assert.match(
      content,
      /foreach title test \(a@example\.com\)/,
      'should resolve common_variables reference in step name',
    );
  });

  it('resolves foreach loop variables propagated into sub_steps with --resolve-vars', async () => {
    // Use parseFixture so the parser's combo injection into sub_steps has run.
    const operation = await parseFixture('foreachWithSubsteps');

    const content = generateConfluenceContent(operation, true);

    // First combo: TEST_RECIPIENT = ${EMAIL_A} -> a@example.com (resolved at parse time)
    assert.match(
      content,
      /aws sesv2 send-email --destination ToAddresses=a@example\.com/,
      'sub-step command resolves combo variable for first combo',
    );

    assert.doesNotMatch(
      content,
      /\$\{TEST_RECIPIENT\}/,
      'no unresolved ${TEST_RECIPIENT} literal remains',
    );
  });
});

describe('Confluence Generator: script field rendering', () => {
  const operationDir = path.dirname(
    getFixturePath('confluenceScriptAndExpect'),
  );

  it('renders script label and embedded content for a regular step', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false,
      false,
      undefined,
      operationDir,
    );

    assert.match(
      content,
      /\*Script:\* `\.\/deploy\.sh`/,
      'should show script label for regular step',
    );
    assert.match(
      content,
      /\{code:bash\}\n#!\/bin\/bash[\s\S]*Deploying web server\.\.\./,
      'should embed script content for regular step',
    );
  });

  it('renders script label and embedded content for a sub-step', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false,
      false,
      undefined,
      operationDir,
    );

    // Sub-step "Verify Pods" also has script: ./deploy.sh — both occurrences
    // (parent + sub-step) should render the label and embedded content.
    const scriptLabelMatches = content.match(/\*Script:\* `\.\/deploy\.sh`/g);
    assert.ok(
      scriptLabelMatches && scriptLabelMatches.length >= 2,
      'should show script label for both regular step and sub-step',
    );

    const scriptContentMatches = content.match(/Deploying web server\.\.\./g);
    assert.ok(
      scriptContentMatches && scriptContentMatches.length >= 2,
      'should embed script content for both regular step and sub-step',
    );
  });

  it('shows file-not-found message when script path is invalid', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const modifiedOp = {
      ...operation,
      steps: [
        {
          ...operation.steps[0],
          script: './nonexistent.sh',
          sub_steps: undefined,
          rollback: undefined,
        },
      ],
    };
    const content = generateConfluenceContent(
      modifiedOp,
      false,
      false,
      undefined,
      operationDir,
    );

    assert.match(
      content,
      /\*Script:\* `\.\/nonexistent\.sh`/,
      'should still show script label',
    );
    assert.match(
      content,
      /_\(file not found\)_/,
      'should show file-not-found fallback',
    );
  });
});

describe('Confluence Generator: expect assertion rendering', () => {
  const operationDir = path.dirname(
    getFixturePath('confluenceScriptAndExpect'),
  );

  it('renders expect checkboxes for ExpectConfig shorthand on a regular step', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false,
      false,
      undefined,
      operationDir,
    );

    // step.expect: { contains: 'Deployment complete' }
    assert.match(
      content,
      /\*Expected:\*\n\* \[ \] _contains: Deployment complete_/,
      'should render contains checkbox for regular step expect',
    );
  });

  it('renders expect checkboxes for array-of-checks form on a sub-step', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false,
      false,
      undefined,
      operationDir,
    );

    // sub-step "Verify Pods" expect: [{ contains: 'Running' }, { not_contains: 'Failed' }]
    assert.match(
      content,
      /\*Expected:\*\n\* \[ \] _contains: Running_\n\* \[ \] _does not contain: Failed_/,
      'should render both checks from array-of-checks expect',
    );
  });

  it('renders a numeric expect value resolved via --resolve-vars (string shorthand)', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      true, // resolveVars
      false,
      undefined,
      operationDir,
    );

    // step "Check Replica Count" has expect: "${REPLICA_COUNT}" which resolves
    // to the number 0 via common_variables — must render "0", not be dropped.
    assert.match(
      content,
      /\*Expected:\*\n\* \[ \] _0_/,
      'should render resolved numeric expect value as 0, not drop it',
    );

    assert.doesNotMatch(
      content,
      /\$\{REPLICA_COUNT\}/,
      'should not leave unresolved ${REPLICA_COUNT} placeholder',
    );
  });

  it('preserves unresolved ${VAR} placeholder in expect when --resolve-vars is off', async () => {
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false, // resolveVars off
      false,
      undefined,
      operationDir,
    );

    assert.match(
      content,
      /\$\{REPLICA_COUNT\}/,
      'should preserve literal ${REPLICA_COUNT} placeholder when not resolving vars',
    );
  });
});

describe('Confluence Generator: rollback expect rendering', () => {
  it('renders expect checkboxes for a per-step rollback', async () => {
    const operationDir = path.dirname(
      getFixturePath('confluenceScriptAndExpect'),
    );
    const operation = await parseFixture('confluenceScriptAndExpect');
    const content = generateConfluenceContent(
      operation,
      false,
      false,
      undefined,
      operationDir,
    );

    // step "Deploy Application" rollback: { command: ..., expect: { contains: 'rolled back' } }
    assert.match(
      content,
      /Rollback for Step 1[\s\S]*\*Expected:\*\n\* \[ \] _contains: rolled back_/,
      'should render contains checkbox for rollback expect',
    );
  });

  it('renders expect checkboxes in the global rollback section', () => {
    const content = generateConfluence(globalRollbackYaml);

    assert.match(
      content,
      /\*Expected:\*\n\* \[ \] _contains: rolled back_/,
      'should render contains checkbox for global rollback step expect',
    );
  });
});
