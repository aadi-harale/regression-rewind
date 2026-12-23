import { performance } from 'node:perf_hooks';
import { createOmegaProviderRegistry } from '../src/omega-providers.mjs';

const omegaModel = process.env.OMEGA_MODEL ?? '';
const env = { ...process.env };
delete env.OLLAMA_API_KEY;
const { registry, modelId } = createOmegaProviderRegistry({ omegaModel, env });
const provider = registry.get(modelId);
const startedAt = new Date().toISOString();
const start = performance.now();
const response = await provider.generate({
  agent: { id: 'live-omega-smoke', name: 'Live Omega smoke', model: omegaModel, instructions: 'Reply with a brief confirmation that this is a live local model call.' },
  messages: [{ role: 'user', content: 'Reply with exactly: OLLAMA_LIVE_OK' }],
  tools: [],
  modalities: ['text']
});
const elapsedMs = Math.round(performance.now() - start);
console.log(JSON.stringify({
  status: 'succeeded',
  startedAt,
  completedAt: new Date().toISOString(),
  model: omegaModel,
  providerId: modelId,
  authentication: 'none (OLLAMA_API_KEY not passed)',
  elapsedMs,
  response: response.content
}, null, 2));
