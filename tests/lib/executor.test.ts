import assert from 'node:assert';
import { describe, it } from 'node:test';
import { createExecutor, ExecutorUtils } from '../../src/lib/executor';
import type { Operation } from '../../src/models/operation';

describe('Operation Executor', () => {
  const testOperation: Operation = {
    id: 'test-op-1',
    name: 'Test Operation',
    version: '1.0.0',
    description: 'Test operation for executor',
    environments: [
      {
        name: 'test',
        description: 'Test environment',
        variables: { TEST_VAR: 'test_value' },
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: {
      test: { TEST_VAR: 'test_value' },
    },
    steps: [
      {
        name: 'Automatic Step',
        type: 'automatic',
        description: 'Test automatic step',
        command: 'echo "hello world"',
      },
      {
        name: 'Manual Step',
        type: 'manual',
        description: 'Test manual step',
        instruction: 'Please verify the output',
      },
      {
        name: 'Evidence Step',
        type: 'automatic',
        description: 'Step requiring evidence',
        command: 'ls -la',
        evidence: {
          required: true,
          types: ['screenshot', 'command_output'],
        },
      },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };

  it('should create executor with initial state', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);
    const state = executor.getState();

    assert.strictEqual(state.operation.id, 'test-op-1');
    assert.strictEqual(state.context.environment, 'test');
    assert.strictEqual(state.status, 'pending');
    assert.strictEqual(state.currentStepIndex, 0);
    assert.strictEqual(state.totalSteps, 3);
    assert.strictEqual(state.completedSteps, 0);
    assert.strictEqual(state.failedSteps, 0);
    assert.strictEqual(state.skippedSteps, 0);
  });

  it('should initialize evidence collectors for steps requiring evidence', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);
    const state = executor.getState();

    // First two steps should not have evidence collectors
    assert.strictEqual(state.steps[0].evidenceCollector, undefined);
    assert.strictEqual(state.steps[1].evidenceCollector, undefined);

    // Third step should have evidence collector
    assert.ok(state.steps[2].evidenceCollector);
    assert.deepStrictEqual(
      state.steps[2].evidenceCollector.getState().requirements.types,
      ['screenshot', 'command_output'],
    );
  });

  it('should generate execution summary', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);
    const summary = executor.getSummary();

    assert.strictEqual(summary.operationId, 'test-op-1');
    assert.strictEqual(summary.operationName, 'Test Operation');
    assert.strictEqual(summary.environment, 'test');
    assert.strictEqual(summary.status, 'pending');
    assert.strictEqual(summary.progress, 0);
    assert.strictEqual(summary.totalSteps, 3);
    assert.strictEqual(summary.completedSteps, 0);
    assert.strictEqual(summary.failedSteps, 0);
    assert.strictEqual(summary.skippedSteps, 0);
    assert.strictEqual(summary.currentStep, 'Automatic Step');
  });

  it('should handle execution events', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);
    const events: any[] = [];

    executor.on('operation_started', (event) => {
      events.push(event);
    });

    executor.on('step_started', (event) => {
      events.push(event);
    });

    // Start execution (will be async but we're testing event emission)
    executor.start();

    // Allow some time for events to be emitted
    setTimeout(() => {
      assert.ok(events.length > 0);
      assert.strictEqual(events[0].type, 'operation_started');
    }, 10);
  });

  it('should support pause and resume', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);

    // Start and immediately pause
    executor.start();
    executor.pause();

    assert.strictEqual(executor.getState().status, 'paused');

    // Resume should change status back to running
    executor.resume();
    // Note: In real implementation, resume would continue execution
  });

  it('should support cancellation', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);

    executor.start();
    executor.cancel();

    const state = executor.getState();
    assert.strictEqual(state.status, 'cancelled');
    assert.ok(state.endTime);
  });

  it('an evidence-required step confirmed interactively completes', async () => {
    // The run loop gates evidence itself and stores it on the session; the
    // collector here never sees it. A step the operator completed after [e]
    // was left `waiting` and the run ended `paused` (seen in a real run).
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      {},
      'test-user',
    );
    const executor = createExecutor(testOperation, context);
    executor.startInteractive();
    const result = await executor.executeStepManually(2, 'confirmed');
    assert.strictEqual(result.status, 'completed');
    const state = executor.getState();
    assert.strictEqual(state.steps[2].status, 'completed');
    assert.strictEqual(state.waitingSteps, 0);
  });

  it('should add evidence to steps', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
    );

    const executor = createExecutor(testOperation, context);

    // Try to add evidence to step without evidence collector (should fail)
    const result1 = executor.addEvidence(0, {
      type: 'screenshot',
      content: 'test content',
      options: { filename: 'test.png' },
    });
    assert.strictEqual(result1, false);

    // Add evidence to step with evidence collector (should succeed)
    const result2 = executor.addEvidence(2, {
      type: 'screenshot',
      content: 'test screenshot content',
      options: {
        filename: 'test.png',
        metadata: { format: 'image/png' },
      },
    });
    assert.strictEqual(result2, true);

    // Verify evidence was added
    const evidenceState = executor
      .getState()
      .steps[2].evidenceCollector?.getState();
    assert.strictEqual(evidenceState?.collected.length, 1);
    assert.strictEqual(evidenceState?.collected[0].type, 'screenshot');
  });

  it('should handle dry run mode', () => {
    const context = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
      { dryRun: true },
    );

    const executor = createExecutor(testOperation, context);
    assert.strictEqual(executor.getState().context.dryRun, true);
  });

  it('should handle auto vs manual mode', () => {
    const autoContext = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
      { autoMode: true },
    );

    const manualContext = ExecutorUtils.createContext(
      'test-op-1',
      'test',
      { TEST_VAR: 'test_value' },
      'test-user',
      { autoMode: false },
    );

    const autoExecutor = createExecutor(testOperation, autoContext);
    const manualExecutor = createExecutor(testOperation, manualContext);

    assert.strictEqual(autoExecutor.getState().context.autoMode, true);
    assert.strictEqual(manualExecutor.getState().context.autoMode, false);
  });
});

describe('Waiting step regression tests', () => {
  const makeOperation = (steps: Operation['steps']): Operation => ({
    id: 'regression-op',
    name: 'Regression Operation',
    version: '1.0.0',
    description: '',
    environments: [
      {
        name: 'test',
        description: '',
        variables: {},
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: { test: {} },
    steps,
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  });

  it('manual step without user input does not produce completed status', async () => {
    const op = makeOperation([
      { name: 'Manual Step', type: 'manual', instruction: 'Do it manually' },
    ]);
    const context = ExecutorUtils.createContext(
      'regression-op',
      'test',
      {},
      'user',
    );
    const executor = createExecutor(op, context);

    await executor.execute();

    const state = executor.getState();
    assert.notStrictEqual(
      state.status,
      'completed',
      'operation must not be completed when manual step is pending',
    );
    assert.strictEqual(state.status, 'paused');
    assert.strictEqual(state.waitingSteps, 1);
    assert.strictEqual(state.completedSteps, 0);
  });

  it('approval step without input does not produce completed status', async () => {
    const op = makeOperation([
      { name: 'Approve', type: 'approval', instruction: 'Approve the change' },
    ]);
    const context = ExecutorUtils.createContext(
      'regression-op',
      'test',
      {},
      'user',
    );
    const executor = createExecutor(op, context);

    await executor.execute();

    const state = executor.getState();
    assert.notStrictEqual(state.status, 'completed');
    assert.strictEqual(state.status, 'paused');
    assert.strictEqual(state.waitingSteps, 1);
  });

  it('hybrid run with pending manual step does not complete subsequent steps', async () => {
    const op = makeOperation([
      { name: 'Auto Step', type: 'automatic', command: 'echo hi' },
      { name: 'Manual Gate', type: 'manual', instruction: 'Verify output' },
      { name: 'After Gate', type: 'automatic', command: 'echo done' },
    ]);
    // autoMode: false => automatic steps also require manual confirmation
    const context = ExecutorUtils.createContext(
      'regression-op',
      'test',
      {},
      'user',
      { autoMode: false },
    );
    const executor = createExecutor(op, context);

    await executor.execute();

    const state = executor.getState();
    assert.strictEqual(state.status, 'paused');
    assert.strictEqual(state.waitingSteps, 1);
    // The step after the gate must not have run
    assert.strictEqual(
      state.steps[2].status,
      'pending',
      'step after manual gate must remain pending',
    );
  });

  it('getSummary reflects waitingSteps count', async () => {
    const op = makeOperation([
      { name: 'Manual', type: 'manual', instruction: 'Do something' },
    ]);
    const context = ExecutorUtils.createContext(
      'regression-op',
      'test',
      {},
      'user',
    );
    const executor = createExecutor(op, context);

    await executor.execute();

    const summary = executor.getSummary();
    assert.strictEqual(summary.status, 'paused');
    assert.strictEqual(summary.waitingSteps, 1);
    assert.strictEqual(summary.completedSteps, 0);
  });

  it('operation with only automatic steps in autoMode still completes', async () => {
    const op = makeOperation([
      { name: 'Step 1', type: 'automatic', command: 'echo a' },
      { name: 'Step 2', type: 'automatic', command: 'echo b' },
    ]);
    const context = ExecutorUtils.createContext(
      'regression-op',
      'test',
      {},
      'user',
      { autoMode: true },
    );
    const executor = createExecutor(op, context);

    await executor.execute();

    const state = executor.getState();
    assert.strictEqual(state.status, 'completed');
    assert.strictEqual(state.waitingSteps, 0);
    assert.strictEqual(state.completedSteps, 2);
  });
});

describe('Executor Utils', () => {
  it('should create execution context with defaults', () => {
    const context = ExecutorUtils.createContext(
      'op-1',
      'prod',
      { VAR1: 'value1' },
      'user1',
    );

    assert.strictEqual(context.operationId, 'op-1');
    assert.strictEqual(context.environment, 'prod');
    assert.deepStrictEqual(context.variables, { VAR1: 'value1' });
    assert.strictEqual(context.operator, 'user1');
    assert.strictEqual(context.dryRun, false);
    assert.strictEqual(context.autoMode, true);
    assert.ok(context.sessionId.startsWith('session-'));
  });

  it('should create execution context with custom options', () => {
    const context = ExecutorUtils.createContext(
      'op-1',
      'prod',
      { VAR1: 'value1' },
      'user1',
      {
        dryRun: true,
        autoMode: false,
        sessionId: 'custom-session-123',
      },
    );

    assert.strictEqual(context.dryRun, true);
    assert.strictEqual(context.autoMode, false);
    assert.strictEqual(context.sessionId, 'custom-session-123');
  });

  it('should format duration correctly', () => {
    assert.strictEqual(ExecutorUtils.formatDuration(1000), '1s');
    assert.strictEqual(ExecutorUtils.formatDuration(65000), '1m 5s');
    assert.strictEqual(ExecutorUtils.formatDuration(3665000), '1h 1m 5s');
    assert.strictEqual(ExecutorUtils.formatDuration(500), '0s');
  });

  it('should provide status emojis', () => {
    assert.strictEqual(ExecutorUtils.getStatusEmoji('pending'), '⏳');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('running'), '🔄');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('completed'), '✅');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('failed'), '❌');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('skipped'), '⏭️');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('cancelled'), '🚫');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('waiting'), '⏸️');
    assert.strictEqual(ExecutorUtils.getStatusEmoji('paused'), '⏸️');
  });
});

describe('Bug fixes — review findings', () => {
  const twoStepOperation: Operation = {
    id: 'bug-fix-op',
    name: 'Bug Fix Test Op',
    version: '1.0.0',
    description: 'Two-step op for bug-fix tests',
    environments: [
      {
        name: 'test',
        description: 'Test env',
        variables: {},
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: { test: {} },
    steps: [
      { name: 'Step A', type: 'manual', description: 'First step' },
      { name: 'Step B', type: 'manual', description: 'Second step' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };

  it('finalizeOperation retains cancelled status when cancel() was called first', () => {
    const context = ExecutorUtils.createContext(
      'bug-fix-op',
      'test',
      {},
      'tester',
    );
    const executor = createExecutor(twoStepOperation, context);
    executor.startInteractive();
    executor.cancel();
    executor.finalizeOperation();
    assert.strictEqual(executor.getState().status, 'cancelled');
  });

  it('resumeFromIndex marks prior steps completed and sets currentStepIndex', () => {
    const context = ExecutorUtils.createContext(
      'bug-fix-op',
      'test',
      {},
      'tester',
    );
    const executor = createExecutor(twoStepOperation, context);
    executor.resumeFromIndex(1);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 1);
    assert.strictEqual(state.completedSteps, 1);
    assert.strictEqual(state.steps[0].status, 'completed');
    assert.strictEqual(state.steps[1].status, 'pending');
    assert.strictEqual(state.status, 'running');
  });

  it('resumeFromIndex keeps the recorded status of each earlier step', () => {
    // A step skipped (or left pending by a rollback) before the abort must
    // not come back as completed: `needs` gating reads these statuses.
    const executor = createExecutor(
      {
        ...twoStepOperation,
        steps: [
          { name: 'Step A', type: 'manual' },
          { name: 'Step B', type: 'manual' },
          { name: 'Step C', type: 'manual' },
          { name: 'Step D', type: 'manual' },
        ],
      },
      ExecutorUtils.createContext('bug-fix-op', 'test', {}, 'tester'),
    );
    const recorded: Record<number, 'skipped' | 'failed' | 'pending'> = {
      0: 'skipped',
      1: 'failed',
      2: 'pending',
    };
    executor.resumeFromIndex(3, (i) => recorded[i]);
    const state = executor.getState();
    assert.deepStrictEqual(
      state.steps.map((s) => s.status),
      ['skipped', 'failed', 'pending', 'pending'],
    );
    assert.strictEqual(state.completedSteps, 0);
    assert.strictEqual(state.skippedSteps, 1);
    assert.strictEqual(state.failedSteps, 1);
    assert.strictEqual(state.currentStepIndex, 3);
  });

  it('resumeFromIndex with a pending return keeps the later recorded statuses', () => {
    // Stopped on Step A, run as a prerequisite of Step D: B (skipped) and C
    // (completed) keep their status, A starts over, D is still to come.
    const executor = createExecutor(
      {
        ...twoStepOperation,
        steps: [
          { name: 'Step A', type: 'manual' },
          { name: 'Step B', type: 'manual' },
          { name: 'Step C', type: 'manual' },
          { name: 'Step D', type: 'manual' },
        ],
      },
      ExecutorUtils.createContext('bug-fix-op', 'test', {}, 'tester'),
    );
    const recorded: Record<number, 'skipped' | 'completed' | 'pending'> = {
      0: 'pending',
      1: 'skipped',
      2: 'completed',
    };
    executor.resumeFromIndex(0, (i) => recorded[i], {
      recordedUpTo: 3,
      pending: [0],
    });
    const state = executor.getState();
    assert.deepStrictEqual(
      state.steps.map((s) => s.status),
      ['pending', 'skipped', 'completed', 'pending'],
    );
    assert.strictEqual(state.completedSteps, 1);
    assert.strictEqual(state.skippedSteps, 1);
    assert.strictEqual(state.currentStepIndex, 0);
  });

  it('resumeFromIndex treats an earlier step with no record as completed', () => {
    // `resume --from-step` jumps over steps that never ran: documented as
    // completed, and older logs have no record at all.
    const executor = createExecutor(
      twoStepOperation,
      ExecutorUtils.createContext('bug-fix-op', 'test', {}, 'tester'),
    );
    executor.resumeFromIndex(1, () => undefined);
    assert.strictEqual(executor.getState().steps[0].status, 'completed');
    assert.strictEqual(executor.getState().completedSteps, 1);
  });
});

describe('excludeSteps (steps not for this environment)', () => {
  const op: Operation = {
    id: 'exclude-op',
    name: 'Exclude Op',
    version: '1.0.0',
    description: 'Four steps, one for another environment',
    environments: [],
    variables: {},
    steps: [
      { name: 'Step A', type: 'manual' },
      { name: 'Prod only', type: 'manual' },
      { name: 'Step C', type: 'manual' },
      { name: 'Step D', type: 'manual' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };
  const newExecutor = () => {
    const ex = createExecutor(
      op,
      ExecutorUtils.createContext('exclude-op', 'staging', {}, 'tester'),
    );
    ex.excludeSteps([1]);
    return ex;
  };

  it('leaves them out of the total, and passing one is not a skip', () => {
    const ex = newExecutor();
    assert.strictEqual(ex.getState().totalSteps, 3);
    ex.startInteractive();
    ex.skipStep(1);
    const state = ex.getState();
    assert.strictEqual(state.skippedSteps, 0);
    assert.strictEqual(state.steps[1].status, 'skipped');
    assert.strictEqual(state.currentStepIndex, 2);
  });

  it('an operator skip still counts', () => {
    const ex = newExecutor();
    ex.startInteractive();
    ex.skipStep(0);
    assert.strictEqual(ex.getState().skippedSteps, 1);
  });

  it('goToStep and revisitStep never under-count real skips', () => {
    const ex = newExecutor();
    ex.startInteractive();
    ex.skipStep(0); // operator skip: counted
    ex.skipStep(1); // excluded: not counted
    ex.goToStep(1);
    assert.strictEqual(ex.getState().skippedSteps, 1);
    ex.skipStep(1);
    ex.revisitStep(1);
    assert.strictEqual(ex.getState().skippedSteps, 1);
  });

  it('a [j] jump over one does not count it as skipped', () => {
    const ex = newExecutor();
    ex.startInteractive();
    ex.jumpToStep(3); // over A (counted) and Prod only (excluded) and C
    assert.strictEqual(ex.getState().skippedSteps, 2);
  });

  it('resumeFromIndex does not count them as done or skipped', () => {
    const ex = newExecutor();
    ex.resumeFromIndex(3, (i) => (i === 0 ? 'completed' : undefined));
    const state = ex.getState();
    assert.strictEqual(state.completedSteps, 2); // A recorded, C no record
    assert.strictEqual(state.skippedSteps, 0);
    assert.strictEqual(state.steps[1].status, 'skipped');
  });
});

describe('goToStep (back-to-previous-step navigation)', () => {
  const threeStepOperation: Operation = {
    id: 'goto-op',
    name: 'Go To Step Op',
    version: '1.0.0',
    description: 'Three-step op for goToStep tests',
    environments: [
      {
        name: 'test',
        description: 'Test env',
        variables: {},
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: { test: {} },
    steps: [
      { name: 'Step A', type: 'manual', description: 'First step' },
      { name: 'Step B', type: 'manual', description: 'Second step' },
      { name: 'Step C', type: 'manual', description: 'Third step' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };

  const newExecutor = () =>
    createExecutor(
      threeStepOperation,
      ExecutorUtils.createContext('goto-op', 'test', {}, 'tester'),
    );

  it('rewinds target + later steps to pending and resets currentStepIndex', () => {
    const executor = newExecutor();
    // Advance to the last step: steps 0 and 1 completed.
    executor.resumeFromIndex(2);
    let state = executor.getState();
    assert.strictEqual(state.completedSteps, 2);

    executor.goToStep(0);
    state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 0);
    assert.strictEqual(state.completedSteps, 0);
    assert.strictEqual(state.steps[0].status, 'pending');
    assert.strictEqual(state.steps[1].status, 'pending');
    assert.strictEqual(state.steps[2].status, 'pending');
  });

  it('only rewinds from the target onward, leaving earlier steps intact', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(2); // steps 0,1 completed, at step 2
    executor.goToStep(1);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 1);
    assert.strictEqual(state.completedSteps, 1);
    assert.strictEqual(state.steps[0].status, 'completed');
    assert.strictEqual(state.steps[1].status, 'pending');
    assert.strictEqual(state.steps[2].status, 'pending');
  });

  it('rewinds a skipped step counter too', () => {
    const executor = newExecutor();
    executor.startInteractive();
    executor.skipStep(0);
    assert.strictEqual(executor.getState().skippedSteps, 1);
    executor.goToStep(0);
    const state = executor.getState();
    assert.strictEqual(state.skippedSteps, 0);
    assert.strictEqual(state.steps[0].status, 'pending');
    assert.strictEqual(state.currentStepIndex, 0);
  });

  it('is a no-op for an out-of-range index', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(2);
    executor.goToStep(99);
    executor.goToStep(-1);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 2);
    assert.strictEqual(state.completedSteps, 2);
  });
});

describe('revisitStep / returnToStep (re-run one earlier step, #117)', () => {
  const op: Operation = {
    id: 'revisit-op',
    name: 'Revisit Op',
    version: '1.0.0',
    description: 'Four-step op for revisitStep tests',
    environments: [
      {
        name: 'test',
        description: 'Test env',
        variables: {},
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: { test: {} },
    steps: [
      { name: 'Step A', type: 'manual' },
      { name: 'Step B', type: 'manual' },
      { name: 'Step C', type: 'manual' },
      { name: 'Step D', type: 'manual' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };
  const newExecutor = () =>
    createExecutor(
      op,
      ExecutorUtils.createContext('revisit-op', 'test', {}, 'tester'),
    );

  it('resets only the target; the steps in between stay completed', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(3); // A, B, C completed, at D
    executor.revisitStep(0);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 0);
    assert.strictEqual(state.completedSteps, 2);
    assert.deepStrictEqual(
      state.steps.map((s) => s.status),
      ['pending', 'completed', 'completed', 'pending'],
    );
  });

  it('returnToStep moves the index without touching any status', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(3);
    executor.revisitStep(1);
    executor.returnToStep(3);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 3);
    assert.strictEqual(state.skippedSteps, 0);
    assert.deepStrictEqual(
      state.steps.map((s) => s.status),
      ['completed', 'pending', 'completed', 'pending'],
    );
  });

  it('both are no-ops for an out-of-range index', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(2);
    executor.revisitStep(99);
    executor.returnToStep(-1);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 2);
    assert.strictEqual(state.completedSteps, 2);
  });
});

describe('jumpToStep (forward jump / skip-ahead navigation)', () => {
  const threeStepOperation: Operation = {
    id: 'jump-op',
    name: 'Jump To Step Op',
    version: '1.0.0',
    description: 'Three-step op for jumpToStep tests',
    environments: [
      {
        name: 'test',
        description: 'Test env',
        variables: {},
        restrictions: [],
        approval_required: false,
        validation_required: false,
      },
    ],
    variables: { test: {} },
    steps: [
      { name: 'Step A', type: 'manual', description: 'First step' },
      { name: 'Step B', type: 'manual', description: 'Second step' },
      { name: 'Step C', type: 'manual', description: 'Third step' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };

  const newExecutor = () =>
    createExecutor(
      threeStepOperation,
      ExecutorUtils.createContext('jump-op', 'test', {}, 'tester'),
    );

  it('marks jumped-over pending steps skipped and sets currentStepIndex', () => {
    const executor = newExecutor();
    executor.startInteractive();
    const skipped: string[] = [];
    executor.on('step_skipped', (e) => {
      if (e.message) skipped.push(e.message);
    });

    executor.jumpToStep(2); // from step 0 -> step 2, skip 0 and 1
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 2);
    assert.strictEqual(state.skippedSteps, 2);
    assert.strictEqual(state.steps[0].status, 'skipped');
    assert.strictEqual(state.steps[1].status, 'skipped');
    assert.strictEqual(state.steps[2].status, 'pending');
    assert.strictEqual(skipped.length, 2);
  });

  it('does not re-count already-completed intermediate steps', () => {
    const executor = newExecutor();
    executor.resumeFromIndex(1); // step 0 completed, at step 1
    executor.jumpToStep(2); // skip only step 1
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 2);
    assert.strictEqual(state.completedSteps, 1);
    assert.strictEqual(state.skippedSteps, 1);
    assert.strictEqual(state.steps[0].status, 'completed');
    assert.strictEqual(state.steps[1].status, 'skipped');
    assert.strictEqual(state.steps[2].status, 'pending');
  });

  it('is a no-op for an out-of-range index', () => {
    const executor = newExecutor();
    executor.startInteractive();
    executor.jumpToStep(99);
    executor.jumpToStep(-1);
    const state = executor.getState();
    assert.strictEqual(state.currentStepIndex, 0);
    assert.strictEqual(state.skippedSteps, 0);
    assert.strictEqual(state.steps[0].status, 'pending');
  });
});

describe('counters stay equal to the step statuses (formal/Samaritan/Executor.lean)', () => {
  const op: Operation = {
    id: 'count-op',
    name: 'Count Op',
    version: '1.0.0',
    description: 'Two steps, the second for another environment',
    environments: [],
    variables: {},
    steps: [
      { name: 'Step A', type: 'manual' },
      { name: 'Prod only', type: 'manual' },
    ],
    metadata: {
      created_at: new Date(),
      updated_at: new Date(),
      execution_count: 0,
    },
  };
  const newExecutor = () => {
    const ex = createExecutor(
      op,
      ExecutorUtils.createContext('count-op', 'staging', {}, 'tester'),
    );
    ex.excludeSteps([1]);
    return ex;
  };

  it('skipping a step twice counts it once', () => {
    const ex = newExecutor();
    ex.skipStep(0);
    ex.skipStep(0);
    assert.strictEqual(ex.getState().skippedSteps, 1);
  });

  it('skipping a completed step moves it from completed to skipped', async () => {
    const ex = newExecutor();
    await ex.executeStepManually(0, 'done');
    ex.skipStep(0);
    const s = ex.getState();
    assert.strictEqual(s.completedSteps, 0);
    assert.strictEqual(s.skippedSteps, 1);
  });

  it('completing a step twice counts it once (progress never passes 100 %)', async () => {
    const ex = newExecutor();
    await ex.executeStepManually(0, 'done');
    await ex.executeStepManually(0, 'again');
    const s = ex.getState();
    assert.strictEqual(s.completedSteps, 1);
    assert.ok(s.completedSteps <= s.totalSteps);
  });

  it('completing a step left out for this environment is not counted', async () => {
    const ex = newExecutor();
    await ex.executeStepManually(1, 'done');
    const s = ex.getState();
    assert.strictEqual(s.completedSteps, 0);
    assert.strictEqual(s.totalSteps, 1);
  });
});
