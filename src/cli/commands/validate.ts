import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Command } from 'commander';
import { BUILTIN_VARIABLE_NAMES } from '../../lib/builtin-variables';
import { checkOperationConditions } from '../../lib/condition-check';
import {
  findDiscardedVerifyKeysInFile,
  formatDiscardedVerifyFinding,
} from '../../lib/deprecated-verify';
import { lintEvidenceResults } from '../../lib/evidence-lint';
import {
  formatExpectMatchFinding,
  formatExpectShellVarFinding,
  lintExpectMatches,
  lintExpectShellVars,
} from '../../lib/expect-lint';
import {
  defaultLintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../lib/lint/config';
import { LintRuleError, lintOperation } from '../../lib/lint/engine';
import { LINT_REGISTRY } from '../../lib/lint/rules';
import { formatRegexFinding, lintOperationRegex } from '../../lib/regex-lint';
import { hasRollbackContent } from '../../lib/rollback';
import { lintRunConfig } from '../../lib/run-config-lint';
import {
  formatFinding,
  isShellcheckAvailable,
  lintOperationCommands,
} from '../../lib/shell-lint';
import { operationNeedsIssues } from '../../lib/step-deps';
import {
  capturedVariableNames,
  describeFlatStep,
  duplicateStepIds,
  type FlatStepTree,
  flattenStepTree,
  formatDuplicateStepId,
  rollbackEntries,
  walkOperationSteps,
} from '../../lib/step-walk';
import { resolveVariableChains } from '../../lib/variable-resolver';
import type { Operation, Step } from '../../models/operation';
import { parseOperation } from '../../operations/parser';
import { inheritedVariableNames } from '../../operations/variable-inheritance';
import {
  formatValidationError,
  type ValidationError,
} from '../../validation/schema-validator';

/**
 * `7` or `7 (3 top-level)`: every step of the tree, as the run banner and
 * `generate docs` count them, plus the top level when sub-steps add to it.
 */
function stepCountLine(steps: Step[]): string {
  const all = flattenStepTree(steps).steps.length;
  return all === steps.length ? `${all}` : `${all} (${steps.length} top-level)`;
}

interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  operation?: Operation;
  lintSkipped?: boolean;
}

interface ValidationOptions {
  strict?: boolean;
  env?: string;
  verbose?: boolean;
  lint?: boolean;
  group?: string;
  /** Internal: suppress the per-parse progress lines (group projections). */
  quiet?: boolean;
}

export class OperationValidator {
  async validateFile(
    filePath: string,
    options: ValidationOptions = {},
  ): Promise<ValidationResult> {
    const result: ValidationResult = {
      valid: true,
      errors: [],
      warnings: [],
    };

    try {
      // Check file exists
      if (!existsSync(filePath)) {
        result.errors.push(`File not found: ${filePath}`);
        result.valid = false;
        return result;
      }

      // Parse operation
      const operation = await parseOperation(filePath, {
        group: options.group,
      });
      result.operation = operation;

      // Basic validation (already done by parser)
      if (!options.quiet) {
        console.log('✅ YAML syntax valid');
        console.log('✅ Operation schema valid');
      }

      // Deprecated `verify:` keys the parser discards. Scanned from the raw YAML —
      // by this point `operation` no longer carries `verify`, so the loss is
      // invisible from the parsed model.
      for (const finding of findDiscardedVerifyKeysInFile(filePath)) {
        result.warnings.push(formatDiscardedVerifyFinding(finding));
      }

      for (const warning of lintEvidenceResults(
        operation,
        dirname(resolve(filePath)),
      )) {
        result.warnings.push(warning);
      }

      // Additional validations. Per-step checks walk every step of the
      // tree, labelled like the manual (`2.1`): a check that looks at
      // top-level steps only lets a sub-step through unchecked
      // (tests/parity/step-position-parity.test.ts).
      const flat = flattenStepTree(operation.steps);
      this.validateOperationStructure(operation, flat, result, options);
      this.validateEnvironments(operation, result, options);
      this.validateSteps(operation, flat, result, options);
      const runConfig = lintRunConfig(operation);
      result.errors.push(...runConfig.errors);
      result.warnings.push(...runConfig.warnings);
      this.validateVariables(operation, flat, result);
      this.validateExpectRegex(operation, result, options);
      this.validateExpectShellVars(operation, result);
      this.validateConditions(operation, filePath, result);
      this.validateCommandLint(operation, filePath, result);

      if (options.strict) {
        this.strictValidation(operation, flat, result);
      }

      if (options.env) {
        this.validateForEnvironment(operation, options.env, result);
      }

      if (options.lint) {
        this.lintCommands(operation, filePath, result, options);
      }
    } catch (error: any) {
      // The message lists the errors too (for generate/run); keep only its
      // headline here, since every error is printed below.
      result.errors.push(
        `Parsing error: ${String(error.message).split('\n')[0]}`,
      );
      if (error.errors && Array.isArray(error.errors)) {
        error.errors.forEach((validationError: ValidationError) => {
          result.errors.push(`  ${formatValidationError(validationError)}`);
        });
      }
      result.valid = false;
    }

    result.valid = result.errors.length === 0;
    return result;
  }

  /**
   * Validate an operation; when it declares `groups:` and none was selected,
   * validate every group's projection instead of the unfiltered file. The
   * unfiltered step list is not a runbook: its variable checks would flag
   * every group variable as undefined, and it would miss what only shows once
   * the other groups' steps are gone (a `needs` on a step the group lacks).
   * A finding shared by every group is reported once; the rest are prefixed
   * `[group <name>]`.
   */
  async validateFileAndGroups(
    filePath: string,
    options: ValidationOptions = {},
  ): Promise<ValidationResult> {
    const result = await this.validateFile(filePath, options);
    const groups = result.operation?.groups ?? [];
    if (options.group || groups.length === 0) return result;

    const perGroup: { name: string; result: ValidationResult }[] = [];
    for (const group of groups) {
      perGroup.push({
        name: group.name,
        result: await this.validateFile(filePath, {
          ...options,
          group: group.name,
          quiet: true,
        }),
      });
    }
    for (const key of ['errors', 'warnings'] as const) {
      const merged: string[] = [];
      for (const { name, result: groupResult } of perGroup) {
        for (const finding of groupResult[key]) {
          const shared = perGroup.every((g) => g.result[key].includes(finding));
          const line = shared ? finding : `[group ${name}] ${finding}`;
          if (!merged.includes(line)) merged.push(line);
        }
      }
      result[key] = merged;
    }
    result.lintSkipped = perGroup.some((g) => g.result.lintSkipped);
    console.log(
      `✅ Checked ${groups.length} group(s): ${groups.map((g) => g.name).join(', ')}`,
    );
    result.valid = result.errors.length === 0;
    return result;
  }

  private validateOperationStructure(
    operation: Operation,
    flat: FlatStepTree,
    result: ValidationResult,
    options: ValidationOptions,
  ): void {
    // Version validation
    if (!operation.version.match(/^\d+\.\d+\.\d+$/)) {
      result.warnings.push(
        'Version should follow semantic versioning (e.g., 1.0.0)',
      );
    }

    // Required fields
    if (!operation.description || operation.description.trim().length === 0) {
      result.warnings.push('Operation description is empty or missing');
    }

    if (!operation.author && options.strict) {
      result.warnings.push(
        'Operation author not specified (recommended for traceability)',
      );
    }

    if (!operation.category && options.strict) {
      result.warnings.push(
        'Operation category not specified (recommended for organization)',
      );
    }

    // Emergency operations validation
    if (operation.emergency) {
      if (
        !operation.category?.includes('emergency') &&
        !operation.category?.includes('incident')
      ) {
        result.warnings.push(
          'Emergency operations should have category "emergency" or "incident"',
        );
      }

      // Every step of the tree: a sub-step's or a rollback's
      // approval counts the same.
      if (
        [...flat.steps, ...rollbackEntries(operation).map((r) => r.entry)].some(
          (step) => step.approval?.required,
        )
      ) {
        result.warnings.push(
          'Emergency operations typically should not require approvals',
        );
      }
    }
  }

  private validateEnvironments(
    operation: Operation,
    result: ValidationResult,
    options: ValidationOptions,
  ): void {
    if (operation.environments.length === 0) {
      result.errors.push('At least one environment must be defined');
      return;
    }

    const envNames = new Set<string>();
    for (const env of operation.environments) {
      // Check for duplicate environment names
      if (envNames.has(env.name)) {
        result.errors.push(`Duplicate environment name: ${env.name}`);
      }
      envNames.add(env.name);

      // Validate environment structure
      if (!env.description || env.description.trim().length === 0) {
        result.warnings.push(`Environment ${env.name} is missing description`);
      }

      // Production environment checks
      if (env.name.toLowerCase().includes('prod')) {
        if (!env.approval_required && options.strict) {
          result.warnings.push(
            `Production environment ${env.name} should require approval`,
          );
        }

        if (!env.validation_required && options.strict) {
          result.warnings.push(
            `Production environment ${env.name} should require validation`,
          );
        }
      }
    }
  }

  private validateSteps(
    operation: Operation,
    flat: FlatStepTree,
    result: ValidationResult,
    _options: ValidationOptions,
  ): void {
    // steps-scope: an empty top level is an empty operation
    if (operation.steps.length === 0) {
      result.errors.push('At least one step must be defined');
      return;
    }

    // Step IDs must be unique: `needs`, `--from-step` and the session record
    // all address a step by its ID. One error per repeated ID, naming every
    // step that carries it.
    for (const dup of duplicateStepIds(operation.steps)) {
      result.errors.push(formatDuplicateStepId(dup));
    }

    // Dependency (`needs`) validation via the shared graph module, forward
    // flow, per environment and every rollback list:
    //  - unknown / self / forward ref, cycle, a dependency `when:` leaves
    //    out of an environment, a rollback entry needing a forward step
    //                                     → errors (can never be satisfied)
    //  - ambiguous-ref                    → warning
    // Sub-steps are checked like top-level steps (their `needs` run).
    for (const issue of operationNeedsIssues(operation)) {
      if (issue.kind === 'ambiguous-ref' || issue.inVariant) {
        result.warnings.push(issue.message);
      } else {
        result.errors.push(issue.message);
      }
    }

    for (const { entry, where } of rollbackEntries(operation)) {
      if (entry.evidence?.required && !entry.evidence.types?.length) {
        result.warnings.push(
          `${where}: evidence required but no evidence types specified`,
        );
      }
    }

    flat.steps.forEach((step, k) => {
      const where = describeFlatStep(flat, k);

      // Note: Basic step type validation (command/instruction requirements) is now handled by JSON schema

      // Evidence validation
      if (
        step.evidence?.required &&
        (!step.evidence.types || step.evidence.types.length === 0)
      ) {
        result.warnings.push(
          `${where}: evidence required but no evidence types specified`,
        );
      }

      // Timeout validation
      if (step.timeout && step.timeout < 0) {
        result.errors.push(`${where}: timeout cannot be negative`);
      }

      // Estimated duration validation
      if (step.estimated_duration && step.estimated_duration < 0) {
        result.errors.push(`${where}: estimated_duration cannot be negative`);
      }

      // `phase` groups the top-level steps; a sub-step runs in its
      // top-level step's phase. Say so instead of ignoring it.
      if (step.phase && flat.labels[k].includes('.')) {
        result.warnings.push(
          `${where}: 'phase' is read on top-level steps only; a sub-step runs in the phase of its top-level step. Remove it, or set it on the top-level step`,
        );
      }

      // Rollback validation — warn on an entry that gives the operator
      // nothing to do. A grouping entry (sub-steps), a script, an expect or
      // an approval gate is something to do.
      (step.rollback ?? []).forEach((rb, r) => {
        if (!hasRollbackContent(rb)) {
          result.warnings.push(
            `${where}: rollback entry ${r + 1} has no command, script, instruction or sub-steps`,
          );
        }
      });
    });
  }

  private validateVariables(
    operation: Operation,
    flat: FlatStepTree,
    result: ValidationResult,
  ): void {
    // Plain ${variable} references only — shell parameter expansions
    // (${X:?}, ${X:-default}, …) are shell constructs, not operation vars.
    const referencedNames = (text: string): string[] =>
      [...text.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]);
    const isBuiltin = (name: string): boolean =>
      ['DATE', 'TIME', 'USER', 'environment'].includes(name) ||
      (BUILTIN_VARIABLE_NAMES as readonly string[]).includes(name);
    // A step's or sub-step's `capture:` defines its names at run time, so
    // they need no environment definition.
    const capturedNames = capturedVariableNames(walkOperationSteps(operation));

    // Collect variable references from steps, sub-steps included. A step's
    // own `variables:` are defined for that step, so they are not reported
    // as missing.
    const allSteps = flat.steps;
    const undefinedIn = (
      step: Pick<Step, 'command' | 'instruction' | 'env'>,
      own: Record<string, any>,
    ): string[] =>
      [step.command, step.instruction, JSON.stringify(step.env || {})]
        .flatMap((text) => referencedNames(text ?? ''))
        .filter((name) => !Object.hasOwn(own, name));
    const usedVariables = new Set<string>();
    for (const step of allSteps) {
      for (const name of undefinedIn(step, step.variables ?? {})) {
        usedVariables.add(name);
      }
    }
    // Rollback entries too: an undefined name there is found out while
    // undoing a failure. An entry also sees the variables of its step.
    const rollbacks = rollbackEntries(operation);

    for (const envName of Object.keys(operation.variables)) {
      const envVars = operation.variables[envName];
      const envVariables = new Set(Object.keys(envVars));

      for (const usedVar of usedVariables) {
        // Skip built-in variables (legacy names + run-time built-ins, which are
        // resolved late and never need an environment definition)
        if (isBuiltin(usedVar) || capturedNames.has(usedVar)) continue;

        if (!envVariables.has(usedVar)) {
          result.warnings.push(
            `Variable '${usedVar}' used in steps but not defined in environment '${envName}'`,
          );
        }
      }

      const reported = new Set(usedVariables);
      for (const { entry, where, ownerVariables, env } of rollbacks) {
        if (env !== undefined && env !== envName) continue;
        const own = { ...ownerVariables, ...entry.variables };
        for (const name of undefinedIn(entry, own)) {
          if (
            reported.has(name) ||
            isBuiltin(name) ||
            capturedNames.has(name) ||
            envVariables.has(name)
          )
            continue;
          reported.add(name);
          result.warnings.push(
            `Variable '${name}' used in ${where} but not defined in environment '${envName}'`,
          );
        }
      }

      // A value may reference another variable (`HOST: cache.${NAMESPACE}…`).
      // Follow every chain the way manuals and the run do; a name still
      // unresolved at the end is a typo or a missing variable, and would
      // reach the pasted command as a literal `${NAME}`.
      // Each scope: [label, variables in scope, keys to report on].
      const scopes: Array<[string, Record<string, any>, string[]]> = [
        ['', envVars, Object.keys(envVars)],
      ];
      const declaring = [
        ...allSteps.map((step) => ({
          step,
          where: `step "${step.name}"`,
          outer: {},
        })),
        ...rollbacks
          .filter(({ env }) => env === undefined || env === envName)
          .map(({ entry, where, ownerVariables }) => ({
            step: entry,
            where,
            outer: ownerVariables,
          })),
      ];
      for (const { step, where, outer } of declaring) {
        // A sub-step's variables include its parent's (parse time); report
        // each one where it is written, not again on every sub-step.
        const inherited = inheritedVariableNames(step);
        const own = Object.keys(step.variables ?? {}).filter(
          (k) => !inherited.has(k),
        );
        if (own.length) {
          scopes.push([
            ` (${where})`,
            { ...envVars, ...outer, ...step.variables },
            own,
          ]);
        }
      }
      for (const [where, vars, keys] of scopes) {
        const resolved = resolveVariableChains(vars);
        for (const key of keys) {
          const value = resolved[key];
          if (typeof value !== 'string') continue;
          for (const name of referencedNames(value)) {
            if (Object.hasOwn(vars, name) || isBuiltin(name)) continue;
            result.warnings.push(
              `Variable '${key}'${where} references '\${${name}}', which is not defined in environment '${envName}' — add it to variables: or pass --var ${name}=<value> when running`,
            );
          }
        }
      }
    }

    // Warn when a user-defined variable shadows a built-in run-time variable.
    // User vars win (built-ins are defaults), so this is intentional-but-notable.
    const builtinSet = new Set<string>(BUILTIN_VARIABLE_NAMES);
    const shadowed = new Set<string>();
    const checkShadow = (vars: Record<string, any> | undefined) => {
      for (const key of Object.keys(vars ?? {})) {
        if (builtinSet.has(key)) shadowed.add(key);
      }
    };
    checkShadow(operation.common_variables);
    for (const envName of Object.keys(operation.variables)) {
      checkShadow(operation.variables[envName]);
    }
    for (const step of [...allSteps, ...rollbacks.map((r) => r.entry)]) {
      checkShadow(step.variables);
    }
    for (const name of shadowed) {
      result.warnings.push(
        `Variable '${name}' shadows a built-in run-time variable; your value will be used instead of the built-in`,
      );
    }
  }

  private strictValidation(
    operation: Operation,
    flat: FlatStepTree,
    result: ValidationResult,
  ): void {
    // Strict mode additional checks
    if (!operation.rollback) {
      result.warnings.push(
        'No rollback plan defined (recommended for production operations)',
      );
    }

    // Sub-steps count: a group step usually carries no evidence itself.
    if (!flat.steps.some((s) => s.evidence?.required)) {
      result.warnings.push(
        'No steps require evidence collection (recommended for audit trails)',
      );
    }

    // Check for hardcoded values that should be variables
    for (const { step, where } of [
      ...flat.steps.map((step) => ({ step, where: `Step ${step.name}` })),
      ...rollbackEntries(operation).map(({ entry, where }) => ({
        step: entry,
        where,
      })),
    ]) {
      if (
        step.command?.includes('prod') ||
        step.instruction?.includes('prod')
      ) {
        result.warnings.push(
          `${where}: possible hardcoded environment reference, consider using variables`,
        );
      }
    }
  }

  private validateForEnvironment(
    operation: Operation,
    envName: string,
    result: ValidationResult,
  ): void {
    const environment = operation.environments.find(
      (env) => env.name === envName,
    );
    if (!environment) {
      result.errors.push(`Environment '${envName}' not found in operation`);
      return;
    }

    // Check if all required variables are defined for this environment
    const envVariables = operation.variables[envName] || {};

    if (Object.keys(envVariables).length === 0) {
      result.warnings.push(`No variables defined for environment '${envName}'`);
    }
  }

  private validateExpectRegex(
    operation: Operation,
    result: ValidationResult,
    options: ValidationOptions,
  ): void {
    // Regex compilation is built-in and free (unlike shellcheck), so this runs
    // unconditionally. Invalid patterns are always errors (the check can never
    // pass); catastrophic-looking patterns are warnings (errors under --strict).
    for (const finding of lintOperationRegex(operation)) {
      const message = `regex-lint: ${formatRegexFinding(finding)}`;
      if (finding.level === 'error' || options.strict) {
        result.errors.push(message);
      } else {
        result.warnings.push(message);
      }
    }
  }

  private validateExpectShellVars(
    operation: Operation,
    result: ValidationResult,
  ): void {
    // `expect: { contains: $USER }` checks for the literal text "$USER": only
    // operation variables resolve in expect, never the shell's environment.
    for (const finding of lintExpectShellVars(operation)) {
      result.warnings.push(
        `expect-lint: ${formatExpectShellVarFinding(finding)}`,
      );
    }
    // A substring check that the echoed command line can satisfy, or a bare
    // number that also matches 12/20: both pass without the real output.
    for (const finding of lintExpectMatches(operation)) {
      result.warnings.push(`expect-lint: ${formatExpectMatchFinding(finding)}`);
    }
  }

  /** `if:` conditions: syntax, step refs, variables (src/lib/condition-check.ts). */
  private validateConditions(
    operation: Operation,
    filePath: string,
    result: ValidationResult,
  ): void {
    for (const issue of checkOperationConditions(
      operation,
      resolve(filePath),
    )) {
      (issue.severity === 'error' ? result.errors : result.warnings).push(
        issue.message,
      );
    }
  }

  private validateCommandLint(
    operation: Operation,
    filePath: string,
    result: ValidationResult,
  ): void {
    // Named command rules (`samaritan lint`) report here as warnings only:
    // they never change `valid` or the exit code. Rules the team config turns
    // `off` stay off; a broken config is reported and the defaults are used.
    let config = defaultLintConfig();
    try {
      config = loadLintConfig(filePath, LINT_REGISTRY);
    } catch (error) {
      if (!(error instanceof LintConfigError)) throw error;
      result.warnings.push(`lint config ignored: ${error.message}`);
    }
    let findings: ReturnType<typeof lintOperation>;
    try {
      findings = lintOperation(operation, {
        operationFile: filePath,
        config,
        scope: 'validate',
      });
    } catch (error) {
      // A crashing lint rule must never fail validate: say so and go on.
      if (!(error instanceof LintRuleError)) throw error;
      result.warnings.push(`lint skipped: ${error.message}`);
      return;
    }
    for (const finding of findings) {
      const at =
        finding.location && finding.location.file === filePath
          ? ` (${finding.location.line}:${finding.location.column})`
          : '';
      const envs = finding.environments
        ? ` [${finding.environments.join(', ')}]`
        : '';
      result.warnings.push(
        `lint [${finding.ruleId}]${envs}${at}: ${finding.message}`,
      );
    }
  }

  private lintCommands(
    operation: Operation,
    filePath: string,
    result: ValidationResult,
    options: ValidationOptions,
  ): void {
    if (!isShellcheckAvailable()) {
      // shellcheck is optional — record that we skipped so the CLI can print a
      // notice, but never fail validation just because it isn't installed.
      result.lintSkipped = true;
      return;
    }

    const findings = lintOperationCommands(operation, filePath);
    // Under --strict, lint findings are errors (fail the build); otherwise they
    // are warnings (informational, non-fatal).
    const sink = options.strict ? result.errors : result.warnings;
    for (const finding of findings) {
      sink.push(`shell-lint: ${formatFinding(finding)}`);
    }
  }
}

const validateCommand = new Command('validate')
  .description('Validate operation definitions')
  .argument('<file>', 'Path to operation YAML file')
  .option('--strict', 'Enable strict validation with best practices')
  .option('-e, --env <environment>', 'Validate for specific environment')
  .option(
    '-g, --group <group>',
    'Validate one group only (default: the whole file, then every group)',
  )
  .option('-v, --verbose', 'Verbose output')
  .option(
    '--lint',
    'Lint step commands/scripts with shellcheck (skipped if not installed)',
  )
  .action(async (file: string, options: ValidationOptions) => {
    const validator = new OperationValidator();

    console.log(`🔍 Validating operation: ${file}\n`);

    try {
      const result = await validator.validateFileAndGroups(file, options);

      if (options.verbose && result.operation) {
        console.log(
          `📋 Operation: ${result.operation.name} v${result.operation.version}`,
        );
        console.log(`📝 Description: ${result.operation.description}`);
        console.log(
          `🏗️  Environments: ${result.operation.environments.map((e) => e.name).join(', ')}`,
        );
        console.log(`🔧 Steps: ${stepCountLine(result.operation.steps)}`);
        console.log('');
      }

      if (result.lintSkipped) {
        console.log(
          'ℹ️  shell-lint skipped: shellcheck not found on PATH (install it to enable command linting)\n',
        );
      }

      // Display warnings
      if (result.warnings.length > 0) {
        console.log('⚠️  Warnings:');
        for (const warning of result.warnings) {
          console.log(`   ${warning}`);
        }
        console.log('');
      }

      // Display errors
      if (result.errors.length > 0) {
        console.log('❌ Errors:');
        for (const error of result.errors) {
          console.log(`   ${error}`);
        }
        console.log('');
      }

      // Final result
      if (result.valid) {
        console.log('✅ Operation validation passed!');
        if (result.warnings.length > 0) {
          console.log(`   ${result.warnings.length} warning(s) found`);
        }
        process.exit(0);
      } else {
        console.log('❌ Operation validation failed!');
        console.log(`   ${result.errors.length} error(s) found`);
        process.exit(1);
      }
    } catch (error: any) {
      console.error(`❌ Validation failed: ${error.message}`);
      process.exit(1);
    }
  });

export { validateCommand };
