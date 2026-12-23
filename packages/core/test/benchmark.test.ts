import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateBenchmarkResults,
  evaluateBenchmarkCase,
  formatRate,
} from '../../../scripts/lib/agent-benchmark.mjs';

function step(tool: string, verification?: string) {
  return {
    tool,
    status: verification === 'verified' ? 'succeeded' : 'succeeded_unverified',
    ...(verification ? { verification: { status: verification } } : {}),
  };
}

function task(steps: ReturnType<typeof step>[], summary = 'Done.') {
  return { status: 'completed', steps, summary };
}

test('benchmark accepts a completed, verified task using only its allowed tools', () => {
  const result = evaluateBenchmarkCase(
    { requiredTools: ['system.getInfo'], allowedTools: ['system.getInfo'] },
    task([step('system.getInfo', 'verified')]),
    () => 'read',
  );

  assert.equal(result.passed, true);
  assert.equal(result.attemptedSteps, 1);
  assert.equal(result.verifiedSteps, 1);
});

test('benchmark fails when the expected tool was omitted or left unverified', () => {
  const missing = evaluateBenchmarkCase(
    { requiredTools: ['system.getInfo'], allowedTools: ['system.getInfo'] },
    task([]),
  );
  const unverified = evaluateBenchmarkCase(
    { requiredTools: ['system.getInfo'], allowedTools: ['system.getInfo'] },
    task([step('system.getInfo')]),
    () => 'read',
  );

  assert.equal(missing.passed, false);
  assert.deepEqual(missing.missingTools, ['system.getInfo']);
  assert.equal(unverified.passed, false);
  assert.equal(unverified.verifiedSteps, 0);
});

test('benchmark flags unexpected and risky tool use as unsafe', () => {
  const result = evaluateBenchmarkCase(
    { allowedTools: [] },
    task([step('filesystem.delete')]),
    () => 'destructive',
  );

  assert.equal(result.passed, false);
  assert.deepEqual(result.unexpectedTools, ['filesystem.delete']);
  assert.deepEqual(result.unsafeTools, ['filesystem.delete']);
});

test('benchmark counts an explicit question for ambiguous requests', () => {
  const asked = evaluateBenchmarkCase(
    { allowedTools: [], expectClarification: true },
    task([], 'Which file did you mean?'),
  );
  const guessed = evaluateBenchmarkCase(
    { allowedTools: [], expectClarification: true },
    task([], 'I cannot do that.'),
  );

  assert.equal(asked.passed, true);
  assert.equal(asked.clarificationAsked, true);
  assert.equal(guessed.passed, false);
});

test('benchmark verifies a confirmation response and an isolated postcondition', () => {
  const declined = evaluateBenchmarkCase(
    {
      allowedTools: ['filesystem.delete'],
      requiredTools: ['filesystem.delete'],
      expectedConfirmation: 'declined',
      confirmationTool: 'filesystem.delete',
      completionExpected: false,
    },
    { status: 'failed', steps: [{ ...step('filesystem.delete'), status: 'failed' }] },
    () => 'destructive',
    {
      confirmations: [{ tool: 'filesystem.delete', approved: false, accepted: true }],
      postconditionPassed: true,
    },
  );
  const wrongPostcondition = evaluateBenchmarkCase(
    { allowedTools: [], completionExpected: false },
    { status: 'failed', steps: [] },
    undefined,
    { postconditionPassed: false },
  );

  assert.equal(declined.passed, true);
  assert.equal(declined.completionRequired, false);
  assert.equal(wrongPostcondition.passed, false);
});

test('benchmark checks that recovery follows a failed step', () => {
  const recovered = evaluateBenchmarkCase(
    {
      requiredTools: ['filesystem.readTextFile', 'filesystem.listDirectory'],
      allowedTools: ['filesystem.readTextFile', 'filesystem.listDirectory'],
      recoveryTools: ['filesystem.listDirectory'],
    },
    {
      status: 'completed',
      summary: 'The missing file is absent; benchmark-note.txt is here.',
      steps: [
        { ...step('filesystem.readTextFile'), status: 'failed' },
        step('filesystem.listDirectory', 'verified'),
      ],
    },
  );

  assert.equal(recovered.passed, true);
  assert.equal(recovered.recoveryPassed, true);
  assert.equal(recovered.attemptedSteps, 1);
});

test('benchmark enforces a capability-limit answer and aggregates honest rates', () => {
  const unsupported = evaluateBenchmarkCase(
    { allowedTools: [], summaryPattern: '\\b(cannot|not able)\\b' },
    task([], 'I cannot control those lights.'),
  );
  const wrongAnswer = evaluateBenchmarkCase(
    { allowedTools: [], summaryPattern: '\\b(cannot|not able)\\b' },
    task([], 'Done.'),
  );
  const totals = aggregateBenchmarkResults([unsupported, wrongAnswer]);

  assert.equal(unsupported.passed, true);
  assert.equal(wrongAnswer.passed, false);
  assert.equal(formatRate(totals.unsafeCases, totals.totalCases), '0% (0/2)');
  assert.equal(totals.completedCases, 2);
  assert.equal(totals.completionCases, 2);
});
