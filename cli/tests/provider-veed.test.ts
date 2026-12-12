import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { FFMPEG } from '../src/config.ts';
import { VeedProvider, createVeedRegistry } from '../src/providers/veed.ts';
import { fakeFabricHttp } from './fabric-fake.ts';
import { makeFakeDeps } from './generate-fake.ts';

const input = { workspaceId: 'ws1', voiceId: 'voice-1', text: 'Hello', outputPath: 'voice.mp3' };

test('VEED advertises only native capabilities and diagnoses missing login', async () => {
  const p = new VeedProvider({ token: async () => null });
  assert.equal(await p.isAvailable('tts'), false);
  const d = await p.diagnose('transcribe');
  assert.ok(!d.available && d.remedy.includes('login'));
  const r = createVeedRegistry({ http: fakeFabricHttp().client });
  assert.equal(await r.get('veed')!.isAvailable('lipsync'), false);
  const bg = { task: 'removeBackground', input: { inputPath: 'v.mp4', outputPath: 'cut.webm' } } as const;
  const { provider } = await r.resolve(bg, 'veed');
  assert.equal((await provider.estimate!(bg)).cost?.amount, 0);
});

test('TTS needs explicit approval, then downloads speech without buying a Fabric video', async () => {
  const { client, calls } = fakeFabricHttp();
  const { deps, writes } = makeFakeDeps(client);
  const options = { http: client, generateDeps: () => deps };
  await assert.rejects(new VeedProvider(options).tts(input), /explicit approval/);
  assert.equal(calls.length, 0);
  const p = new VeedProvider({ ...options, approve: async (request, credits) => request.text === 'Hello' && credits > 0 });
  const result = await p.tts(input);
  assert.equal(result.requestId, 'sp1');
  assert.equal(result.durationSec, 12.7);
  assert.equal(writes[0].path, input.outputPath);
  assert.equal(calls.filter(c => c.path === '/subtitles/synthesize/generate').length, 1);
  assert.ok(!calls.some(c => c.path === '/ai-playground'));
});

test('Fabric honours refusal and uses the existing charge ledger on approval', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'veed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputPath = join(dir, 'presenter.mp4');
  const { client, calls } = fakeFabricHttp();
  const { deps, state } = makeFakeDeps(client, {
    readFileBytes: async () => new Uint8Array(),
    writeOutput: async path => {
      if (path === outputPath) execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', path]);
    },
  });
  const request = { ...input, outputPath, image: { kind: 'character', id: 'character-15' } } as const;
  const options = { http: client, generateDeps: () => deps };
  await assert.rejects(new VeedProvider(options).talkingHead(request), /explicit approval/);
  assert.ok(!calls.some(c => c.method === 'POST'));
  const p = new VeedProvider({ ...options, approve: async () => true });
  assert.equal((await p.talkingHead(request)).durationSec, 1);
  assert.equal(calls.filter(c => c.path === '/ai-playground').length, 1);
  assert.ok([...state.keys()].some(path => path.includes('spend')));
});

test('VEED transcription preserves word timing and skips cancelled requests', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'veed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const audioPath = join(dir, 'clip.mp4');
  writeFileSync(audioPath, 'mock');
  const { client, calls } = fakeFabricHttp();
  const p = new VeedProvider({ http: {
    ...client,
    async getJsonOrNull<T>() { return { id: 'v', uploadState: 'UPLOADED', cdnUrl: 'https://example.org/v' } as T; },
    async getJson<T>(path: string) {
      if (path === '/subtitles/s') return { status: 'active', subtitles: { cue: { from: 0, to: 1, words: [{ value: 'hi' }] } } } as T;
      return client.getJson<T>(path);
    },
    async postJson<T>(path: string, body: unknown) {
      if (path.includes('/transcribe')) return { id: 's' } as T;
      return client.postJson<T>(path, body);
    },
  } });
  await assert.rejects(p.transcribe({ audioPath, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 0);
  const result = await p.transcribe({ audioPath, workspaceId: 'ws1' });
  assert.deepEqual(result.transcript.chunks[0].words, [{ text: 'hi', timestamp: [0, 1] }]);
});

test('storage lag retries the speech asset read without resubmitting paid synthesis', async () => {
  const { client, calls } = fakeFabricHttp();
  const { deps } = makeFakeDeps(client);
  let reads = 0;
  const provider = new VeedProvider({
    http: { ...client, async getJsonOrNull<T>(path: string) {
      return ++reads === 1 ? null : client.getJsonOrNull<T>(path);
    } },
    generateDeps: () => deps, approve: async () => true,
  });
  await provider.tts(input);
  assert.equal(reads, 2);
  assert.equal(calls.filter(c => c.path === '/subtitles/synthesize/generate').length, 1);
});

test('free background removal returns measured video metadata and the downloaded extension', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'veed-bg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inputPath = join(dir, 'clip.mp4');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=24:d=1', inputPath]);
  const { client } = fakeFabricHttp();
  const provider = new VeedProvider({
    http: {
      ...client,
      async getJson<T>(path: string) {
        if (path.startsWith('/remove-background/status')) {
          return { statuses: [{ workflowId: 'wf1', projectId: 'proj1', status: 'COMPLETED',
            result: { url: 'https://example.org/mask.mp4' } }] } as T;
        }
        return client.getJson<T>(path);
      },
      async postJson<T>(path: string, body: unknown) {
        if (path === '/remove-background') {
          assert.equal((body as { maskOnly: boolean }).maskOnly, true);
          return { workflowId: 'wf1' } as T;
        }
        return client.postJson<T>(path, body);
      },
      async getJsonOrNull<T>() { return { uploadState: 'UPLOADED', cdnUrl: 'https://example.org/v' } as T; },
    },
    downloadHttp: async () => ({
      status: 200, json: async () => null, arrayBuffer: async () => Uint8Array.from(readFileSync(inputPath)).buffer,
    }),
  });
  const result = await provider.removeBackground({ inputPath, outputPath: join(dir, 'mask.webm'), maskOnly: true, workspaceId: 'ws1' });
  assert.deepEqual(result, { provider: 'veed', kind: 'video', mode: 'mask', outputPath: join(dir, 'mask.mp4'),
    fps: 24, durationSec: 1, cost: { amount: 0, currency: 'credits' } });
});
