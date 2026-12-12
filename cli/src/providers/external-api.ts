import { providerEnv } from './environment.ts';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { alphaInput, probeFps, streamDurationOf } from '../probe.ts';
import { readTranscriptJson } from '../transcript/read-transcript.ts';
import { contentTypeOf } from './fal-storage.ts';
import type { AIProvider, AITask, CleanAudioInput, GenerateVideoInput, LipSyncInput, ProviderDiagnosis,
  ProviderEstimate, RemoveBgInput, RemoveBgOutput, TalkingHeadInput, TaskRequest, TranscribeInput, TTSInput } from './types.ts';

const tasks = ['transcribe', 'tts', 'cleanAudio', 'removeBackground', 'lipsync', 'generateVideo', 'talkingHead'] as const;
export type ExternalTask = typeof tasks[number];
export type Request = Extract<TaskRequest, { task: ExternalTask }>;
export type Fields = Record<string, unknown>;
export interface ExternalOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export interface Reply {
  data: unknown;
  requestId?: string;
  complete?: () => void;
}

export function object(value: unknown): Fields {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a JSON object');
  return value as Fields;
}

export function endpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Configure a valid provider baseUrl'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error('Provider URLs must use HTTPS or loopback HTTP without embedded credentials');
  }
  return url.href;
}

async function inline(path: string) {
  return 'data:' + contentTypeOf(path) + ';base64,' + (await readFile(path)).toString('base64');
}

/** A JSON POST adapter. Protocol-specific providers replace send and share the output checks. */
export class ExternalApiProvider implements AIProvider {
  readonly capabilities: readonly ExternalTask[];
  readonly name: string;
  protected readonly models: Fields;
  protected readonly base: string;
  protected readonly keyName: string;
  protected readonly fetcher: typeof fetch;

  constructor(protected readonly settings: Fields = {}, protected readonly options: ExternalOptions = {},
    defaults = { name: 'external-api', baseUrl: '', apiKeyEnv: 'EXTERNAL_API_KEY', models: {} as Fields }) {
    this.name = defaults.name;
    this.base = String(settings.baseUrl ?? defaults.baseUrl).replace(/\/+$/, '');
    this.keyName = String(settings.apiKeyEnv ?? defaults.apiKeyEnv);
    this.models = { ...defaults.models, ...object(settings.models ?? {}) };
    this.capabilities = tasks.filter(task => typeof this.models[task] === 'string' && String(this.models[task]).trim());
    this.fetcher = options.fetch ?? fetch;
  }

  protected key(): string {
    if (!this.keyName) return '';
    if (!/^[A-Z_][A-Z0-9_]*(KEY|TOKEN|SECRET)$/.test(this.keyName)) throw new Error('Invalid apiKeyEnv. Name an API key or token variable.');
    const key = providerEnv(this.options.root, this.options.env)[this.keyName]?.trim();
    if (!key) throw new Error('Set ' + this.keyName + ' in the environment or project .env');
    return key;
  }

  async diagnose(task?: AITask): Promise<ProviderDiagnosis> {
    if (!this.capabilities.some(t => !task || t === task)) {
      return { available: false, reason: 'No model selected', remedy: 'Configure ' + this.name + '.models.' + (task ?? '<task>') };
    }
    try {
      endpoint(this.base);
      this.key();
      return { available: true };
    } catch (e) {
      return { available: false, reason: 'Check ' + this.name + ' settings', remedy: (e as Error).message };
    }
  }

  async isAvailable(task?: AITask) { return (await this.diagnose(task)).available; }

  async estimate(): Promise<ProviderEstimate> {
    return { sendsDataTo: [new URL(endpoint(this.base)).origin], cost: null, note: 'External API pricing applies' };
  }

  protected path(task: ExternalTask, fallback: string) {
    const path = object(this.settings.endpoints ?? {})[task] ?? fallback;
    if (typeof path !== 'string') throw new Error('Expected a relative endpoint for ' + task);
    return this.base + '/' + path.replace(/^\/+/, '');
  }

  protected async http(url: string, init: RequestInit, authenticated = true): Promise<Response> {
    const dest = endpoint(url);
    const headers = new Headers(init.headers);
    if (authenticated) {
      if (new URL(dest).origin !== new URL(endpoint(this.base)).origin) throw new Error('Refusing cross-origin authentication');
      const key = this.key();
      if (key) headers.set('Authorization', 'Bearer ' + key);
    }
    const timeout = AbortSignal.timeout(120_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const res = await this.fetcher(dest, { ...init, signal, headers, redirect: 'error' });
    if (!res.ok) throw new Error(this.name + ' HTTP ' + res.status + (res.status === 401 ? '. Check ' + this.keyName : ''));
    return res;
  }

  protected async fields(request: Request, file = inline): Promise<Fields> {
    const { task, input } = request;
    const fields = { ...object(object(this.settings.params ?? {})[task] ?? {}) };
    const names = object(object(this.settings.fields ?? {})[task] ?? {});
    const add = (key: string, value: unknown) => {
      if (value !== undefined) fields[String(names[key] ?? key)] = value;
    };
    if ('text' in input) add('text', input.text);
    if ('voiceId' in input) add('voice', input.voiceId);
    if ('language' in input) add('language', input.language);
    if ('prompt' in input) add('prompt', input.prompt);
    if ('durationSec' in input) add('duration', input.durationSec);
    if ('image' in input && input.image) {
      const image = input.image;
      if (image.kind === 'character') throw new Error('Supply an image file or URL for this provider');
      add('image', image.kind === 'file' ? await file(image.path) : endpoint(image.url));
    }
    if ('audioPath' in input && input.audioPath) add('audio', await file(input.audioPath));
    if ('videoPath' in input) add('video', await file(input.videoPath));
    if ('inputPath' in input) {
      add(/\.(png|jpe?g|webp)$/i.test(input.inputPath) ? 'image' : 'video', await file(input.inputPath));
      add('maskOnly', input.maskOnly);
      add('refineForegroundEdges', input.refineForegroundEdges);
    }
    return fields;
  }

  protected async send(request: Request, model: string): Promise<Reply> {
    const res = await this.http(this.path(request.task, request.task), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.input.signal,
      body: JSON.stringify({ ...await this.fields(request), model }),
    });
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer());
    return { data, requestId: res.headers.get('x-request-id') ?? undefined };
  }

  private async execute(request: Request) {
    const { task, input } = request;
    input.signal?.throwIfAborted();
    const status = await this.diagnose(task);
    if (!status.available) throw new Error(status.remedy);
    const model = input.model ?? String(this.models[task]);
    const path = object(this.settings.resultPaths ?? {})[task];
    if (path !== undefined && (typeof path !== 'string' || path.split('.').some(part => !part))) {
      throw new Error('Configure resultPaths.' + task + ' as a dotted JSON path');
    }
    const reply = await this.send(request, model);
    let data = reply.data;
    if (typeof path === 'string') {
      for (const part of path.split('.')) {
        if (!data || typeof data !== 'object' || !Object.hasOwn(data, part)) throw new Error('Missing result path ' + path);
        data = (data as Fields)[part];
      }
    }
    return { ...reply, data, meta: { provider: this.name, model, requestId: reply.requestId, cost: null } };
  }

  async transcribe(input: TranscribeInput) {
    const { data, meta, complete } = await this.execute({ task: 'transcribe', input });
    const mapped = readTranscriptJson(data, this.name);
    complete?.();
    return { ...meta, ...mapped };
  }

  private async media(request: Exclude<Request, { task: 'transcribe' }>, kind: 'audio' | 'video' | 'image') {
    const output = resolve(request.input.outputPath);
    const input = request.input;
    const sources = [
      'inputPath' in input && input.inputPath,
      'audioPath' in input && input.audioPath,
      'videoPath' in input && input.videoPath,
      'image' in input && input.image?.kind === 'file' && input.image.path,
    ];
    if (sources.some(path => path && resolve(path) === output)) throw new Error('Choose an output separate from the input');
    const dir = dirname(output);
    await mkdir(dir, { recursive: true });
    const folder = await mkdtemp(join(dir, '.openedit-'));
    const temp = join(folder, basename(output));
    try {
      const { data, meta, complete } = await this.execute(request);
      let file = Array.isArray(data) ? data[0] : data;
      if (!(file instanceof Uint8Array)) {
        if (typeof file === 'object' && file) {
          const body = object(file);
          file = body.url ?? body.output ?? body[kind];
          if (file && typeof file === 'object') file = object(file).url;
        }
        if (typeof file !== 'string') throw new Error('Expected media bytes or a URL. Configure resultPaths.' + request.task);
        if (file.startsWith('data:')) file = Buffer.from(file.split(';base64,')[1] ?? '', 'base64');
        else file = new Uint8Array(await (await this.http(file, { signal: request.input.signal }, false)).arrayBuffer());
      }
      await writeFile(temp, file as Uint8Array);
      const durationSec = kind === 'image' ? 0 : streamDurationOf(temp, kind === 'audio' ? 'a:0' : 'v:0');
      const fps = kind === 'video' ? probeFps(temp) : 0;
      if (request.task === 'removeBackground' && !request.input.maskOnly && !alphaInput(temp)) {
        throw new Error('Background removal returned media without alpha');
      }
      request.input.signal?.throwIfAborted();
      await rename(temp, output);
      complete?.();
      return { meta, durationSec, fps };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  async tts(input: TTSInput) {
    const { meta, durationSec } = await this.media({ task: 'tts', input }, 'audio');
    return { ...meta, audioPath: input.outputPath, durationSec };
  }

  async cleanAudio(input: CleanAudioInput) {
    const { meta, durationSec } = await this.media({ task: 'cleanAudio', input }, 'audio');
    return { ...meta, audioPath: input.outputPath, durationSec };
  }

  async removeBackground(input: RemoveBgInput): Promise<RemoveBgOutput> {
    const image = /\.(png|jpe?g|webp)$/i.test(input.inputPath);
    const { meta, durationSec, fps } = await this.media({ task: 'removeBackground', input }, image ? 'image' : 'video');
    const mode = input.maskOnly ? 'mask' as const : 'alpha' as const;
    const common = { ...meta, outputPath: input.outputPath, mode };
    return image ? { ...common, kind: 'image' } : { ...common, kind: 'video', durationSec, fps };
  }

  private async video(request: Extract<Request, { task: 'generateVideo' | 'lipsync' | 'talkingHead' }>) {
    const { meta, durationSec } = await this.media(request, 'video');
    return { ...meta, videoPath: request.input.outputPath, durationSec };
  }

  lipsync(input: LipSyncInput) { return this.video({ task: 'lipsync', input }); }
  generateVideo(input: GenerateVideoInput) { return this.video({ task: 'generateVideo', input }); }
  talkingHead(input: TalkingHeadInput) { return this.video({ task: 'talkingHead', input }); }
}
