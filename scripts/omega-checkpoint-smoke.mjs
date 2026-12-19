// Keyless API compatibility smoke test, not the production agents or a night run.
// Omega's Cookbook 39 documents AgentWorkflowRunner checkpoint/resume.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow, inputStep, outputStep } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';

const [mode, directory] = process.argv.slice(2);
if (!['crash', 'resume'].includes(mode) || !directory) {
  throw new Error('Usage: node scripts/omega-checkpoint-smoke.mjs crash|resume <run-directory>');
}
const runDir = resolve(directory);
mkdirSync(runDir, { recursive: true });
const checkpointPath = join(runDir, 'checkpoint.json');
const tracePath = join(runDir, 'steps.jsonl');
function record(event, details = {}) {
  appendFileSync(tracePath, JSON.stringify({ timestamp: new Date().toISOString(), event, ...details }) + '\n');
}
function makeModel(id, output) {
  return scriptedModel({ id, turns: [() => {
    record('model.called', { id });
    return { content: output };
  }] });
}
const archaeologist = makeModel('smoke-archaeologist', 'candidate: fixture-only');
const guardian = makeModel('smoke-guardian', 'verification: fixture-only');
const spec = model => ({
  id: model.id,
  name: model.id,
  model: model.id,
  instructions: 'Respond with the scripted preflight fixture.',
  tools: []
});
const agents = [spec(archaeologist), spec(guardian)];
const workflow = defineWorkflow({
  id: 'regression-rewind-smoke',
  name: 'Regression Rewind checkpoint smoke',
  steps: [
    inputStep(),
    agentStep('discover', agents[0], { input: 'Identify a synthetic preflight candidate.' }),
    agentStep('verify', agents[1], { input: 'Check {{nodes.discover.content}}.' }),
    outputStep('final', { inputFrom: 'nodes.verify.content' })
  ]
}).workflow;
const runner = new AgentWorkflowRunner({
  runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(archaeologist).register(guardian) }),
  agents,
  onEvent(event) {
    if (event.kind !== 'workflow.checkpointed') return;
    const { checkpoint } = event;
    writeFileSync(checkpointPath + '.tmp', JSON.stringify(checkpoint));
    renameSync(checkpointPath + '.tmp', checkpointPath);
    record('workflow.checkpointed', {
      phase: checkpoint.phase,
      completed: checkpoint.completedNodeIds,
      next: checkpoint.nextNodeIds
    });
    if (mode === 'crash' && checkpoint.completedNodeIds.includes('discover') && checkpoint.nextNodeIds.includes('verify')) {
      record('smoke.intentional_kill');
      process.kill(process.pid, 'SIGKILL');
    }
  }
});
record('smoke.start', { mode });
const result = mode === 'resume'
  ? await (async () => {
      const checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
      return runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
    })()
  : await runner.run(workflow, { input: { fixture: true } });
record('smoke.completed', { status: result.status, output: result.output });
if (result.status !== 'succeeded') process.exitCode = 1;
