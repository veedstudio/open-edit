import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findWorkspace } from '../src/config.ts';
import { loadProviderConfig } from '../src/providers/config.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import type { AIProvider, ProviderEstimate } from '../src/providers/types.ts';

function setup(t: TestContext, project?: unknown, user?: unknown, env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), 'providers-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'project');
  mkdirSync(root);
  if (user) writeFileSync(join(home, 'openedit.config.json'), JSON.stringify(user));
  if (project) writeFileSync(join(root, 'openedit.config.json'), JSON.stringify(project));
  const load = () => loadProviderConfig({ root, home, env });
  const registry = () => new ProviderRegistry(load());
  return { root, load, registry };
}

const request = { task: 'tts', input: { text: 'Hello', outputPath: 'speech.wav' } } as const;
const speech = { task: 'transcribe', input: { audioPath: 'speech.wav' } } as const;
const free = { sendsDataTo: [], cost: { amount: 0, currency: 'USD' } };
const fallback = { enabled: true, order: ['missing', 'offline', 'offline', 'local-python'] };

function mock(name: string, estimate: ProviderEstimate = free): AIProvider {
  return {
    name, capabilities: ['tts', 'transcribe'],
    async isAvailable() { return true; },
    async estimate() { return estimate; },
    async tts(input) { return { provider: this.name, audioPath: input.outputPath, durationSec: 1 }; },
    async transcribe() { throw new Error('unexpected execution'); },
  };
}

test('home, project, global environment, task environment and explicit selection have increasing priority', async t => {
  const env: NodeJS.ProcessEnv = {};
  const { root, load, registry } = setup(t, {
    providers: { tts: 'project' }, fallback, fal: { baseUrl: 'example' },
  }, {
    providers: { tts: 'user', cleanAudio: 'user' },
    fallback: { ...fallback, allowCloudUpload: true }, fal: { apiKeyEnv: 'PRIVATE' },
  }, env);
  assert.equal(findWorkspace(join(root, 'child')), root);
  assert.deepEqual(load().providers, { tts: 'project', cleanAudio: 'user' });
  assert.equal(load().fallback.allowCloudUpload, false);
  assert.deepEqual(load().settings.get('fal'), { baseUrl: 'example' });
  env.OPENEDIT_PROVIDER = 'global';
  env.OPENEDIT_PROVIDER_CLEAN_AUDIO = 'audio';
  assert.equal(load().providers.tts, 'global');
  assert.equal(load().providers.cleanAudio, 'audio');
  const r = registry();
  r.register(mock('cli'));
  assert.equal((await r.resolve(request, 'cli')).provider.name, 'cli');
});

test('invalid configuration fails with its location and no echo of the JSON body', t => {
  const { root, load } = setup(t);
  const path = join(root, 'openedit.config.json');
  for (const bad of ['{"secret":"hidden"', 'null', '{"version":2}', '{"providers":{"typo":"x"}}',
    '{"providers":{"tts":""}}', '{"fallback":{"enabled":true}}', '{"fallback":{"allowPaidFallback":"false"}}']) {
    writeFileSync(path, bad);
    assert.throws(load, e => e instanceof Error && e.message.includes(path) && !e.message.includes('hidden'));
  }
});

test('registration rejects duplicate names and missing handlers', t => {
  const r = setup(t).registry();
  const provider = mock('voice');
  r.register(provider);
  assert.equal(r.get('voice'), provider);
  assert.deepEqual(r.list(), [provider]);
  assert.throws(() => r.register(provider), /Duplicate/);
  assert.throws(() => r.register({ ...mock('other'), tts: undefined }), /implement tts/);
});

test('unconfigured task tries ordered alternatives once each, without running inference', async t => {
  const r = setup(t, { fallback }).registry();
  const probes: string[] = [];
  r.register({ ...mock('offline'), async isAvailable(task) { probes.push(String(task)); return false; } });
  r.register(mock('local-python'));
  const result = await r.resolve(request);
  assert.equal(result.fallback, true);
  assert.equal(result.skipped.length, 2);
  assert.deepEqual(probes, ['tts']);
  assert.equal((await result.provider.tts(request.input)).provider, 'local-python');
});

test('a pinned choice and disabled fallback both surface setup instructions', async t => {
  for (const enabled of [true, false]) {
    const r = setup(t, { providers: { tts: 'offline' }, fallback: { ...fallback, enabled } }).registry();
    r.register({ ...mock('offline'), async isAvailable() { return false; },
      async diagnose() { return { available: false, reason: 'missing package', remedy: 'uv pip install kokoro' }; } });
    r.register(mock('local-python'));
    await assert.rejects(r.resolve(request, enabled ? 'offline' : undefined), /uv pip install kokoro/);
  }
});

test('cloud transfer and billing require separate fallback permissions, including for unknown prices', async t => {
  for (const allowCloudUpload of [false, true]) {
    for (const allowPaidFallback of [false, true]) {
      const r = setup(t, { providers: { tts: 'unsupported' }, fallback: {
        enabled: true, order: ['cloud'], allowCloudUpload, allowPaidFallback,
      } }).registry();
      r.register({ ...mock('unsupported'), capabilities: ['transcribe'] });
      r.register(mock('cloud', { sendsDataTo: ['storage', 'inference'], cost: null }));
      if (allowCloudUpload && allowPaidFallback) {
        assert.equal((await r.resolve(request)).provider.name, 'cloud');
      } else {
        await assert.rejects(r.resolve(request), allowCloudUpload ? /allowPaidFallback/ : /allowCloudUpload/);
      }
    }
  }
});

test('unknown transfer and positive cost cannot silently qualify as local free work', async t => {
  const r = setup(t, { fallback }).registry();
  r.register({ ...mock('offline'), estimate: undefined });
  r.register(mock('local-python', { sendsDataTo: [], cost: { amount: 1, currency: 'USD' } }));
  await assert.rejects(r.resolve(request), /allowCloudUpload[\s\S]*allowPaidFallback/);
});

test('recorded WhisperX tier is retained, custom stays manual, cold start requires a choice', async t => {
  const { root, registry } = setup(t);
  const r = registry();
  r.register(mock('local-python'));
  r.register(mock('veed'));
  await assert.rejects(r.resolve(speech), /OPENEDIT_PROVIDER_TRANSCRIBE/);
  const path = join(root, '.open-edit-prefs.json');
  writeFileSync(path, JSON.stringify({ transcription: { provider: 'whisperx', model: 'medium' } }));
  const selected = await r.resolve(speech);
  assert.equal(selected.provider.name, 'local-python');
  assert.equal(selected.recordedModel, 'medium');
  writeFileSync(path, JSON.stringify({ transcription: { provider: 'custom' } }));
  await assert.rejects(r.resolve(speech), /openedit whisper/);
  writeFileSync(path, '{');
  await assert.rejects(r.resolve(speech), /Repair/);
  assert.equal((await r.resolve(speech, 'veed')).provider.name, 'veed');
});

test('cancellation during availability checks stops before fallback', async t => {
  const controller = new AbortController();
  const r = setup(t, { fallback }).registry();
  r.register({ ...mock('offline'), async isAvailable() { controller.abort(); return false; } });
  r.register(mock('local-python'));
  await assert.rejects(r.resolve({ ...request, input: { ...request.input, signal: controller.signal } }), { name: 'AbortError' });
});

test('the existing background removal and lipsync routes are selected without a config', async t => {
  const r = setup(t).registry();
  r.register({
    name: 'veed', capabilities: ['removeBackground'], async isAvailable() { return true; },
    async removeBackground() { throw new Error('unexpected execution'); },
  });
  r.register({
    name: 'fal', capabilities: ['lipsync'], async isAvailable() { return true; },
    async lipsync() { throw new Error('unexpected execution'); },
  });
  const background = await r.resolve({ task: 'removeBackground', input: { inputPath: 'clip.mp4', outputPath: 'out.webm' } });
  const lipsync = await r.resolve({ task: 'lipsync', input: { videoPath: 'clip.mp4', audioPath: 'voice.wav', outputPath: 'out.mp4' } });
  assert.equal(background.provider.name, 'veed');
  assert.equal(lipsync.provider.name, 'fal');
});

test('an available primary wins without probing alternatives, even if its job later fails', async t => {
  const r = setup(t, { providers: { tts: 'voice' }, fallback }).registry();
  let probes = 0;
  r.register({ ...mock('voice'), async tts() { throw new Error('job status unknown'); } });
  r.register({ ...mock('offline'), async isAvailable() { probes++; return true; } });
  const selection = await r.resolve(request);
  assert.equal(selection.fallback, false);
  await assert.rejects(selection.provider.tts(request.input), /job status unknown/);
  assert.equal(probes, 0);
});
