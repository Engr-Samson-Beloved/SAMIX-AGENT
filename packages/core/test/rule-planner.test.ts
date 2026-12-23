import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureLaunchedAppsFocused,
  RuleBasedPlanner,
  ToolRegistry,
  type PlanRequest,
  type PlannedStep,
} from '../dist/index.js';

function request(instruction: string, availableTools: string[]): PlanRequest {
  return {
    task: {
      id: 'task_open_app',
      instruction,
      source: 'text',
      mode: 'controlled',
      status: 'planning',
      steps: [],
      createdAt: new Date().toISOString(),
    },
    mode: 'controlled',
    availableTools,
    history: [],
    referents: {},
    signal: new AbortController().signal,
  };
}

test('opening an app includes foreground-window verification when available', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  const result = await planner.plan(request('Open Calculator', ['app.launch', 'window.focus']));

  assert.equal(result.kind, 'steps');
  assert.deepEqual(result.steps, [
    { tool: 'app.launch', input: { name: 'Calculator' }, description: 'Open Calculator' },
    {
      tool: 'window.focus',
      input: { app: 'Calculator' },
      description: 'Bring Calculator to the front and verify its window',
    },
  ]);
});

test('an explicit open request is placed before the planned window lookup', () => {
  const lookup: PlannedStep = {
    tool: 'window.list',
    input: { app: 'Calculator' },
    description: 'Find the Calculator window',
  };

  assert.deepEqual(
    ensureLaunchedAppsFocused(
      [lookup],
      ['app.launch', 'window.focus', 'window.list'],
      'Open Calculator and make a calculation',
    ),
    [
      {
        tool: 'app.launch',
        input: { name: 'Calculator' },
        description: 'Open Calculator before inspecting its window',
      },
      {
        tool: 'window.focus',
        input: { app: 'Calculator' },
        description: 'Bring Calculator to the front and verify its window',
      },
      lookup,
    ],
  );
});

test('opening an app remains launch-only when window focus is unavailable', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  const result = await planner.plan(request('Open Calculator', ['app.launch']));

  assert.equal(result.kind, 'steps');
  assert.deepEqual(
    result.steps.map((step) => step.tool),
    ['app.launch'],
  );
});

test('a vague Calculator math request opens Calculator and asks for the expression', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());
  const result = await planner.plan(
    request('Open Calculator and make some simple math calculations', [
      'app.launch',
      'window.focus',
    ]),
  );

  assert.equal(result.kind, 'steps');
  assert.deepEqual(
    result.steps.map((step) => step.tool),
    ['app.launch', 'window.focus'],
  );
});

test('an active-window question uses a local read tool', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  const result = await planner.plan(request('What window is active?', ['screen.getActiveWindow']));

  assert.equal(result.kind, 'steps');
  assert.deepEqual(result.steps, [
    {
      tool: 'screen.getActiveWindow',
      input: {},
      description: 'Read the window currently in front on your desktop',
    },
  ]);
});

test('desktop screenshot requests do not fall back to an unverified keyboard shortcut', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  const result = await planner.plan(
    request('Take a screenshot of my current screen', ['desktop.pressKey', 'browser.screenshot']),
  );

  assert.equal(result.kind, 'reply');
  assert.match(result.kind === 'reply' ? result.message : '', /cannot capture your desktop yet/i);
  assert.match(result.kind === 'reply' ? result.message : '', /inspect or verify/i);
});

test('the orchestrator inserts verified app focus into any plan that launches an app', () => {
  const launch: PlannedStep = {
    tool: 'app.launch',
    input: { name: 'Calculator' },
    description: 'Open Calculator',
  };
  const snapshot: PlannedStep = {
    tool: 'desktop.snapshot',
    input: {},
    description: 'Read the Calculator controls',
  };

  assert.deepEqual(ensureLaunchedAppsFocused([launch, snapshot], ['app.launch', 'window.focus']), [
    launch,
    {
      tool: 'window.focus',
      input: { app: 'Calculator' },
      description: 'Bring Calculator to the front and verify its window',
    },
    snapshot,
  ]);
});

test('the orchestrator does not duplicate matching focus already in a plan', () => {
  const plan: PlannedStep[] = [
    { tool: 'app.launch', input: { name: 'Calculator' }, description: 'Open Calculator' },
    { tool: 'window.focus', input: { app: 'calculator' }, description: 'Focus Calculator' },
  ];

  assert.deepEqual(ensureLaunchedAppsFocused(plan, ['app.launch', 'window.focus']), plan);
});

test('the orchestrator does not add unavailable desktop capabilities', () => {
  const plan: PlannedStep[] = [
    { tool: 'app.launch', input: { name: 'Calculator' }, description: 'Open Calculator' },
  ];

  assert.deepEqual(ensureLaunchedAppsFocused(plan, ['app.launch']), plan);
});

test('polite app requests use local planning without reaching the LLM', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  for (const instruction of [
    'Could you please open Calculator for me?',
    'Please launch Calculator.',
    'Would you please start Calculator?',
  ]) {
    const result = await planner.plan(request(instruction, ['app.launch', 'window.focus']));

    assert.equal(result.kind, 'steps', instruction);
    assert.equal(result.steps[0]?.tool, 'app.launch', instruction);
    assert.deepEqual(result.steps[0]?.input, { name: 'Calculator' }, instruction);
    assert.equal(result.steps[1]?.tool, 'window.focus', instruction);
  }
});

test('chained and conditional app instructions stay on the reasoning path', async () => {
  const planner = new RuleBasedPlanner(new ToolRegistry());

  for (const instruction of [
    'Open Calculator and enter 2 + 2',
    'Open Calculator after Chrome finishes loading',
  ]) {
    const result = await planner.tryPlan(request(instruction, ['app.launch', 'window.focus']));
    assert.equal(result, undefined, instruction);
  }
});
