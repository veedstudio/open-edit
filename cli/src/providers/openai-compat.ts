import { basename, extname } from 'node:path';
import { openAsBlob } from 'node:fs';
import { contentTypeOf } from './fal-storage.ts';
import { ExternalApiProvider, object, type ExternalOptions, type Fields, type Request, type Reply } from './external-api.ts';

export class OpenAICompatibleProvider extends ExternalApiProvider {
  constructor(settings: Fields = {}, options: ExternalOptions = {}, router = false) {
    super(settings, options, router ? {
      name: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', models: {},
    } : {
      name: 'openai-compat', apiKeyEnv: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1',
      models: { tts: 'gpt-4o-mini-tts', transcribe: 'whisper-1' },
    });
  }

  protected override async send(request: Request, model: string): Promise<Reply> {
    const params = object(object(this.settings.params ?? {})[request.task] ?? {});
    if (request.task === 'transcribe') {
      const { audioPath, signal, language } = request.input;
      const body = new FormData();
      for (const [key, value] of Object.entries(params)) body.set(key, String(value));
      body.set('file', await openAsBlob(audioPath, { type: contentTypeOf(audioPath) }), basename(audioPath));
      body.set('model', model);
      body.set('response_format', 'verbose_json');
      body.set('timestamp_granularities[]', 'word');
      if (language) body.set('language', language);
      const res = await this.http(this.path('transcribe', 'audio/transcriptions'), { method: 'POST', signal, body });
      return { data: await res.json(), requestId: res.headers.get('x-request-id') ?? undefined };
    }
    if (request.task !== 'tts') return super.send(request, model);
    const { text, voiceId, outputPath, signal } = request.input;
    const format = extname(outputPath).slice(1).toLowerCase() || 'mp3';
    if (!['mp3', 'wav', 'opus', 'aac', 'flac'].includes(format)) throw new Error('Choose .mp3, .wav, .opus, .aac or .flac for speech');
    const res = await this.http(this.path('tts', 'audio/speech'), {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, model, input: text, voice: voiceId ?? params.voice ?? 'alloy', response_format: format }),
    });
    return { data: new Uint8Array(await res.arrayBuffer()), requestId: res.headers.get('x-request-id') ?? undefined };
  }
}
