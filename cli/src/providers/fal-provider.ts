import { providerEnv } from './environment.ts';
import { join } from 'node:path';
import { runsDir } from '../config.ts';
import { await_, completeJob, falKey, submitOnce, type Http } from './fal.ts';
import { fileDigest, uploadFile } from './fal-storage.ts';
import { endpoint, ExternalApiProvider, object, type ExternalOptions, type Fields, type Request, type Reply } from './external-api.ts';

const queue = 'https://queue.fal.run';

export class FalProvider extends ExternalApiProvider {
  constructor(settings: Fields = {}, options: ExternalOptions = {}) {
    const names = object(settings.fields ?? {});
    const fields: Fields = {};
    for (const task of ['transcribe', 'lipsync', 'removeBackground', 'generateVideo', 'cleanAudio', 'talkingHead', 'tts']) {
      fields[task] = { video: 'video_url', image: 'image_url', audio: 'audio_url', voice: 'voice_id',
        refineForegroundEdges: 'refine_foreground_edges', ...object(names[task] ?? {}) };
    }
    super({ ...settings, fields }, options, {
      name: 'fal', baseUrl: queue, apiKeyEnv: 'FAL_KEY',
      models: { lipsync: 'veed/lipsync/v2', removeBackground: 'veed/video-background-removal' },
    });
  }

  protected override key() {
    if (this.keyName !== 'FAL_KEY') return super.key();
    const env = providerEnv(this.options.root, this.options.env);
    return falKey({ ...env, OPEN_EDIT_FAL_KEY_FILE: (this.options.env ?? process.env).OPEN_EDIT_FAL_KEY_FILE });
  }

  override async estimate() {
    return { sendsDataTo: [this.base, 'https://rest.fal.ai'], cost: null, note: 'Billed to your fal account' };
  }

  protected override async send(request: Request, model: string): Promise<Reply> {
    if (!/^[\w-]+\/[\w./-]+$/.test(model) || model.includes('..')) throw new Error('Use a fal model ID such as owner/model');
    const signal = request.input.signal;
    const key = this.key();
    const http: Http = async (url, init) => {
      const dest = endpoint(url.startsWith(queue + '/') ? this.base + url.slice(queue.length) : url);
      const origin = new URL(dest).origin;
      if (new Headers(init.headers).has('authorization') &&
          ![new URL(this.base).origin, 'https://api.fal.ai', 'https://rest.fal.ai'].includes(origin)) {
        throw new Error('Refusing to send the fal key to another host');
      }
      const timeout = AbortSignal.timeout(300_000);
      return this.fetcher(dest, { ...init, body: init.body as BodyInit, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    };
    const fields = async (file: (path: string) => Promise<string>) => {
      const body = await this.fields(request, file);
      if (request.task === 'removeBackground' && model.startsWith('veed/video-background-removal')) {
        if (!body.video_url) throw new Error('Select an image removal model for stills');
        if (request.input.maskOnly && model.endsWith('/fast')) throw new Error('The fast model cannot produce masks');
        delete body.maskOnly;
        if (!model.endsWith('/fast')) body.output_codec = request.input.maskOnly ? 'h264' : 'vp9';
        body.refine_foreground_edges ??= true;
      }
      return body;
    };
    const dir = request.input.runDir ?? join(runsDir(), 'fal-' + request.task);
    const identity = { endpoint: this.base, input: await fields(async path => 'file:' + await fileDigest(path)) };
    const { job, ledgerRecord } = await submitOnce(dir, model, {}, {
      key, http, identity, prepare: () => fields(path => uploadFile(path, { key, http })),
    });
    const { payload } = await await_(job, { key, http, ledgerRecord, sleep: this.options.sleep });
    let data: unknown = payload;
    const videos = payload.video ?? payload.videos;
    if (request.task === 'removeBackground' && Array.isArray(videos) && !object(this.settings.resultPaths ?? {}).removeBackground) {
      data = request.input.maskOnly ? videos.find(v => /alpha/i.test(v.file_name ?? v.url)) : videos[0];
    }
    return { data, requestId: job.requestId, complete: () => completeJob(dir, model, identity) };
  }
}
