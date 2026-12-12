import { spawn } from 'node:child_process';
import { extname, join, resolve } from 'node:path';
import { FFMPEG, FFPROBE, WHISPERX_BIN, WHISPERX_COMPUTE, WHISPERX_DEVICE, packageRoot } from '../config.ts';
import { validateTranscript, whisperxModel } from '../commands/transcribe.ts';
import { mapWhisperTranscript, type WhisperJson } from '../transcript/whisper-mapper.ts';
import { probeFps, streamDurationOf } from '../probe.ts';
import type { AITask, AudioOutput, CleanAudioInput, ProviderDiagnosis, ProviderFor, RemoveBgInput,
  RemoveBgOutput, TranscribeInput, TranscribeOutput, TTSInput } from './types.ts';

type LocalTask = 'transcribe' | 'tts' | 'removeBackground' | 'cleanAudio';
type Options = Record<string, unknown>;
const worker = join(packageRoot(), 'python-worker', 'worker.py');
const cost = { amount: 0, currency: 'USD' };

function call(python: string, payload: Options, signal?: AbortSignal): Promise<Options> {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const child = spawn(python, ['-B', '-X', 'utf8', worker], { stdio: 'pipe', detached: process.platform !== 'win32' });
    const stop = () => {
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      } else child.kill();
    };
    signal?.addEventListener('abort', stop, { once: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    child.on('error', () => reject(new Error('Cannot start Python. Set OPENEDIT_PYTHON to a Python 3.10+ interpreter.')));
    child.stdin.on('error', () => { /* close reports startup or protocol errors */ });
    child.on('close', code => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(signal.reason);
      try {
        const reply = JSON.parse(stdout);
        if (code === 0 && reply.ok === true && reply.result && typeof reply.result === 'object') return accept(reply.result);
        if (typeof reply.message === 'string') return reject(new Error(reply.message));
      } catch { /* no valid JSON response */ }
      reject(new Error('Python worker failed. Check OPENEDIT_PYTHON and python-worker/worker.py. ' + stderr.trim().split('\n').at(-1)));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export class LocalPythonProvider implements ProviderFor<LocalTask> {
  readonly name = 'local-python';
  readonly capabilities: readonly LocalTask[] = ['transcribe', 'tts', 'removeBackground', 'cleanAudio'];
  constructor(private readonly settings: Options = {}) {}

  private options(task: LocalTask): Options {
    const settings = this.settings[task] ?? {};
    if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Check local-python.' + task);
    return { ...settings, ffmpeg: FFMPEG, ffprobe: FFPROBE, whisperx: WHISPERX_BIN,
      device: this.settings.device ?? WHISPERX_DEVICE, compute: WHISPERX_COMPUTE };
  }

  private invoke(task: LocalTask, input?: Options, signal?: AbortSignal) {
    const python = process.env.OPENEDIT_PYTHON ?? this.settings.python ?? (process.platform === 'win32' ? 'python' : 'python3');
    if (typeof python !== 'string' || !python) throw new Error('Set OPENEDIT_PYTHON to the Python executable');
    return call(python, { version: 1, task, options: this.options(task), probe: !input, input }, signal);
  }

  async diagnose(task: AITask): Promise<ProviderDiagnosis> {
    const supported = this.capabilities.find(t => t === task);
    if (!supported) return { available: false, reason: 'Unsupported local task', remedy: 'Choose another provider' };
    try {
      await this.invoke(supported);
      return { available: true };
    } catch (e) {
      return { available: false, reason: 'Local ' + task + ' unavailable', remedy: (e as Error).message };
    }
  }

  async isAvailable(task?: AITask) {
    if (task) return (await this.diagnose(task)).available;
    for (const t of this.capabilities) if ((await this.diagnose(t)).available) return true;
    return false;
  }

  async estimate() { return { sendsDataTo: [], cost }; }

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput & { interpolated: number; reordered: number }> {
    const selected = input.model ?? this.options('transcribe').model;
    if (selected !== undefined && typeof selected !== 'string') throw new Error('Expected a WhisperX model name');
    const model = whisperxModel(selected, input.language);
    const raw = await this.invoke('transcribe', { audioPath: resolve(input.audioPath), language: input.language, model }, input.signal);
    const mapped = mapWhisperTranscript(raw as WhisperJson);
    validateTranscript(mapped.transcript);
    return { ...mapped, model, provider: this.name, cost };
  }

  private async audio(task: 'tts' | 'cleanAudio', input: TTSInput | CleanAudioInput): Promise<AudioOutput> {
    const audioPath = resolve(input.outputPath);
    const data = 'text' in input ? { text: input.text, voiceId: input.voiceId, language: input.language }
      : { audioPath: resolve(input.audioPath) };
    const result = await this.invoke(task, { ...data, outputPath: audioPath }, input.signal);
    return { provider: this.name, model: String(result.model), cost, audioPath, durationSec: streamDurationOf(audioPath, 'a:0') };
  }

  tts(input: TTSInput) { return this.audio('tts', input); }
  cleanAudio(input: CleanAudioInput) { return this.audio('cleanAudio', input); }

  async removeBackground(input: RemoveBgInput): Promise<RemoveBgOutput> {
    const image = /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(input.inputPath);
    const path = resolve(input.outputPath);
    const outputPath = path.slice(0, path.length - extname(path).length) + (image ? '.png' : '.webm');
    const result = await this.invoke('removeBackground', { inputPath: resolve(input.inputPath), outputPath,
      maskOnly: input.maskOnly, model: input.model }, input.signal);
    const mode = input.maskOnly ? 'mask' as const : 'alpha' as const;
    const common = { provider: this.name, model: String(result.model), mode, outputPath, cost };
    return image ? { ...common, kind: 'image' } :
      { ...common, kind: 'video', fps: probeFps(outputPath), durationSec: streamDurationOf(outputPath, 'v:0') };
  }
}
