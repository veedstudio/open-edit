import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { FFMPEG } from '../src/config.ts';
import { createProviderRegistry } from '../src/providers/builtins.ts';
import { ExternalApiProvider } from '../src/providers/external-api.ts';
import { OpenAICompatibleProvider } from '../src/providers/openai-compat.ts';
import { ReplicateProvider } from '../src/providers/replicate.ts';
import { FalProvider } from '../src/providers/fal-provider.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'openedit-external-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const audioPath = join(root, 'sample.wav');
  const outputPath = join(root, 'out.wav');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', audioPath]);
  return { root, audioPath, outputPath, bytes: new Uint8Array(readFileSync(audioPath)) };
}

const words = [{ word: 'hello', start: 0.1, end: 0.6 }];
const json = (value: unknown) => Response.json(value);
const auth = (init?: RequestInit) => new Headers(init?.headers).get('authorization');

test('registry includes cloud adapters, missing keys give setup advice without HTTP', async t => {
  const { root } = fixture(t);
  const registry = createProviderRegistry({}, { root, env: {}, fetch: async () => assert.fail('unexpected HTTP') });
  for (const name of ['replicate', 'openai-compat', 'openrouter', 'external-api', 'fal']) assert.ok(registry.get(name));
  await assert.rejects(registry.resolve({ task: 'tts', input: { text: 'hello', outputPath: 'out.wav' } }, 'openai-compat'), /OPENAI_API_KEY/);
  assert.equal(await registry.get('fal')!.isAvailable('lipsync'), false);
});

test('OpenAI reads project .env, sends verbose word timestamps and maps them to native cues', async t => {
  const { root, audioPath } = fixture(t);
  writeFileSync(join(root, '.env'), 'OPENAI_API_KEY=fixture\n');
  const provider = new OpenAICompatibleProvider({ baseUrl: 'https://speech.example/v2/', models: { transcribe: 'timed' } }, {
    root, env: {}, fetch: async (url, init) => {
      assert.equal(url, 'https://speech.example/v2/audio/transcriptions');
      assert.equal(auth(init), 'Bearer fixture');
      const body = init?.body as FormData;
      assert.equal(body.get('model'), 'timed');
      assert.equal(body.get('timestamp_granularities[]'), 'word');
      assert.equal(body.get('language'), 'en');
      assert.equal((body.get('file') as File).name, 'sample.wav');
      return json({ words });
    },
  });
  const out = await provider.transcribe({ audioPath, language: 'en' });
  assert.deepEqual(out.transcript.chunks[0].words, [{ text: 'hello', timestamp: [0.1, 0.6] }]);
});

test('OpenRouter speech honors model and endpoint overrides, process credentials win', async t => {
  const { root, bytes, outputPath } = fixture(t);
  writeFileSync(join(root, '.env'), 'OPENROUTER_API_KEY=file');
  const p = new OpenAICompatibleProvider({ models: { tts: 'owner/voice' }, endpoints: { tts: '/speak' } }, {
    root, env: { OPENROUTER_API_KEY: 'runtime' }, fetch: async (url, init) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/speak');
      assert.equal(auth(init), 'Bearer runtime');
      assert.deepEqual(JSON.parse(String(init?.body)), { input: 'Hello', voice: 'demo', model: 'owner/voice', response_format: 'wav' });
      return new Response(bytes);
    },
  }, true);
  assert.equal((await p.tts({ text: 'Hello', voiceId: 'demo', outputPath })).durationSec, 1);
});

test('custom JSON adapter maps input fields, takes nested output, never forwards credentials to storage', async t => {
  const { root, audioPath, outputPath, bytes } = fixture(t);
  const p = new ExternalApiProvider({ baseUrl: 'https://audio.example', apiKeyEnv: 'CUSTOM_TOKEN',
    models: { cleanAudio: 'remove-noise' }, endpoints: { cleanAudio: 'clean' },
    params: { cleanAudio: { strength: 2 } }, fields: { cleanAudio: { audio: 'source' } }, resultPaths: { cleanAudio: 'files.0.path' },
  }, { root, env: { CUSTOM_TOKEN: 'key' }, fetch: async (url, init) => {
    assert.equal(init?.redirect, 'error');
    if (url === 'https://assets.example/out.wav') {
      assert.equal(auth(init), null);
      return new Response(bytes);
    }
    assert.equal(url, 'https://audio.example/clean');
    const body = JSON.parse(String(init?.body));
    assert.match(body.source, /^data:audio\/wav;base64,/);
    assert.equal(body.strength, 2);
    assert.equal(body.model, 'remove-noise');
    return json({ files: [{ path: 'https://assets.example/out.wav' }] });
  } });
  const result = await p.cleanAudio({ audioPath, outputPath });
  assert.equal(result.durationSec, 1);
});

test('Replicate polls one prediction and never follows a returned status URL with a token', async t => {
  const { root, audioPath } = fixture(t);
  const calls: string[] = [];
  const provider = new ReplicateProvider({ models: { transcribe: 'owner/model' } }, {
    root, env: { REPLICATE_API_TOKEN: 'test' }, sleep: async () => {},
    fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(auth(init), 'Bearer test');
      if (init?.method === 'POST') return json({ id: 'abc', status: 'processing', urls: { get: 'https://other.example' } });
      return json({ id: 'abc', status: 'succeeded', output: { words } });
    },
  });
  assert.equal((await provider.transcribe({ audioPath })).requestId, 'abc');
  assert.deepEqual(calls, ['https://api.replicate.com/v1/models/owner/model/predictions', 'https://api.replicate.com/v1/predictions/abc']);
});

test('fal uploads once and resumes the same paid request after a download failure', async t => {
  const { root, audioPath, outputPath, bytes } = fixture(t);
  let submits = 0, uploads = 0, downloads = 0;
  const provider = new FalProvider({ models: { cleanAudio: 'demo/clean' } }, {
    root, env: { FAL_KEY: 'fixture' }, fetch: async (url, init) => {
      if (String(url).startsWith('https://rest.fal.ai/')) {
        uploads++;
        return json({ upload_url: 'https://files.example/upload', file_url: 'https://files.example/input' });
      }
      if (url === 'https://files.example/upload') {
        assert.equal(auth(init), null);
        return new Response();
      }
      if (url === 'https://files.example/out') {
        assert.equal(auth(init), null);
        return ++downloads === 1 ? new Response(null, { status: 503 }) : new Response(bytes);
      }
      assert.equal(auth(init), 'Key fixture');
      if (url === 'https://queue.fal.run/demo/clean') {
        assert.deepEqual(JSON.parse(String(init?.body)), { audio_url: 'https://files.example/input' });
        submits++;
        return json({ request_id: 'job1' });
      }
      if (String(url).endsWith('/status')) return json({ status: 'COMPLETED' });
      return json({ audio: { url: 'https://files.example/out' } });
    },
  });
  const input = { audioPath, outputPath, runDir: root };
  await assert.rejects(provider.cleanAudio(input), /503/);
  assert.equal((await provider.cleanAudio(input)).requestId, 'job1');
  assert.deepEqual([uploads, submits, downloads], [1, 1, 2]);
});

test('invalid media, server errors and cancellation preserve old output and never echo the key', async t => {
  const { root, outputPath } = fixture(t);
  writeFileSync(outputPath, 'old');
  let calls = 0;
  const p = new OpenAICompatibleProvider({}, { root, env: { OPENAI_API_KEY: 'private' },
    fetch: async () => ++calls === 1 ? new Response('private', { status: 401 }) : new Response('invalid') });
  const input = { text: 'hi', outputPath };
  await assert.rejects(p.tts(input), e => e instanceof Error && e.message.includes('401') && !e.message.includes('private'));
  await assert.rejects(p.tts(input));
  await assert.rejects(p.tts({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls, 2);
  assert.equal(readFileSync(outputPath, 'utf8'), 'old');
});

test('video generation validates the output and rejects overwriting source files before submission', async t => {
  const { root, audioPath } = fixture(t);
  const outputPath = join(root, 'clip.mp4');
  const source = join(root, 'source.mp4');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', source]);
  let calls = 0;
  const provider = new ExternalApiProvider({
    baseUrl: 'http://localhost:4000', apiKeyEnv: '', models: { generateVideo: 'video', lipsync: 'sync' },
  }, { fetch: async (_, init) => {
    calls++;
    assert.equal(auth(init), null);
    assert.deepEqual(JSON.parse(String(init?.body)), { prompt: 'tree', model: 'video' });
    return new Response(new Uint8Array(readFileSync(source)));
  } });
  await assert.rejects(provider.lipsync({ audioPath, videoPath: source, outputPath: source }), /separate/);
  assert.equal(calls, 0);
  const result = await provider.generateVideo({ prompt: 'tree', outputPath });
  assert.equal(result.durationSec, 1);
  assert.deepEqual(readFileSync(outputPath), readFileSync(source));
  assert.equal(calls, 1);
});
