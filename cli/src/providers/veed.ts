import { readFile } from 'node:fs/promises';
import { basename, parse, resolve } from 'node:path';
import { probeFps, streamDurationOf } from '../probe.ts';
import { connectRefreshing, readVideoBytes } from '../commands/transcribe.ts';
import { removeBackground } from '../commands/background-removal.ts';
import { pendingPathFor, realDeps, run, type GenerateDeps } from '../commands/generate.ts';
import { getAsset, VEED_API_BASE, type VeedHttp } from '../veed/api.ts';
import { readVideoBytes as readBackgroundVideo } from '../veed/asset-upload.ts';
import { createSpeech, curatedVoiceFor, estimateSpeechCredits, estimateTotalCredits } from '../veed/fabric.ts';
import { createProject, getDefaultSpace, listVoices } from '../veed/fabric-routes.ts';
import { transcribeWithVeed } from '../veed/orchestrate.ts';
import { NO_LOGIN_HELP, resolveVeedToken } from '../veed/resolve-token.ts';
import { resolveWorkspace } from '../veed/workspace.ts';
import { DEFAULT_WORKSPACE_PATH, rememberedWorkspace } from '../veed/workspace-store.ts';
import { poll } from '../veed/poll.ts';
import { loadProviderConfig } from './config.ts';
import { ProviderRegistry } from './registry.ts';
import type {
  AITask, ProviderDiagnosis, ProviderEstimate, ProviderFor, TaskRequest,
  RemoveBgInput, RemoveBgOutput, TalkingHeadInput, TalkingHeadOutput,
  TranscribeInput, TranscribeOutput, TTSInput, TTSOutput,
} from './types.ts';

type Supported = 'transcribe' | 'removeBackground' | 'tts' | 'talkingHead';

interface Options {
  http?: VeedHttp;
  downloadHttp?: import('./fal.ts').Http;
  token?: typeof resolveVeedToken;
  log?: (line: string) => void;
  generateDeps?: () => GenerateDeps;
  /** Confirmation of this particular script, voice, workspace, image and estimate. */
  approve?: (request: TTSInput | TalkingHeadInput, credits: number) => Promise<boolean>;
}

export class VeedProvider implements ProviderFor<Supported> {
  readonly name = 'veed';
  readonly capabilities: readonly Supported[] = ['transcribe', 'removeBackground', 'tts', 'talkingHead'];

  constructor(private readonly options: Options = {}) {}

  async diagnose(task?: AITask): Promise<ProviderDiagnosis> {
    if (task && !this.capabilities.some(t => t === task)) {
      return { available: false, reason: 'VEED does not support ' + task, remedy: 'Select another provider' };
    }
    if (!this.options.http && !await (this.options.token ?? resolveVeedToken)()) {
      return { available: false, reason: 'Missing VEED login', remedy: NO_LOGIN_HELP };
    }
    return { available: true };
  }

  async isAvailable(task?: AITask) {
    return (await this.diagnose(task)).available;
  }

  async estimate(request: TaskRequest): Promise<ProviderEstimate> {
    const sendsDataTo = [VEED_API_BASE, 'VEED asset storage'];
    switch (request.task) {
      case 'removeBackground': return { sendsDataTo, cost: { amount: 0, currency: 'credits' } };
      case 'transcribe': return { sendsDataTo, cost: null, note: 'Uses VEED transcription credits' };
      case 'tts': return { sendsDataTo, cost: { amount: estimateSpeechCredits(request.input.text), currency: 'AI_PLAYGROUND_CREDITS' } };
      case 'talkingHead':
        if (request.input.text === undefined) throw new Error('VEED Fabric requires text. Use lipsync for recorded audio.');
        return { sendsDataTo, cost: { amount: estimateTotalCredits(request.input.text), currency: 'AI_PLAYGROUND_CREDITS' } };
      default: throw new Error('Unsupported VEED task: ' + request.task);
    }
  }

  private http() {
    return this.options.http ?? connectRefreshing(this.options.token);
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    input.signal?.throwIfAborted();
    const transcript = await transcribeWithVeed({
      http: this.http(), readVideoBytes, log: this.options.log,
    }, { videoPath: input.audioPath, workspaceId: input.workspaceId });
    return { provider: this.name, transcript };
  }

  async removeBackground(input: RemoveBgInput): Promise<RemoveBgOutput> {
    input.signal?.throwIfAborted();
    const outputPath = await removeBackground({
      http: this.http(), readVideoBytes: readBackgroundVideo, log: this.options.log,
      falHttp: this.options.downloadHttp, runDir: input.runDir,
      rememberedWorkspace: () => rememberedWorkspace(DEFAULT_WORKSPACE_PATH, this.options.log ?? console.warn),
    }, {
      videoPath: input.inputPath, outPath: input.outputPath, maskOnly: input.maskOnly,
      workspaceId: input.workspaceId, refineForegroundEdges: input.refineForegroundEdges,
    });
    return {
      provider: this.name, kind: 'video', outputPath, mode: input.maskOnly ? 'mask' : 'alpha',
      fps: probeFps(outputPath), durationSec: streamDurationOf(outputPath, 'v:0'),
      cost: { amount: 0, currency: 'credits' },
    };
  }

  private async approve(input: TTSInput | TalkingHeadInput, credits: number) {
    if (await this.options.approve?.(input, credits) !== true) {
      throw new Error('VEED requires explicit approval of approximately ' + credits + ' AI Playground credits. Nothing spent.');
    }
    input.signal?.throwIfAborted();
  }

  private deps() {
    const deps = { ...(this.options.generateDeps ?? realDeps)() };
    if (this.options.log) deps.log = this.options.log;
    if (this.options.token) deps.resolveAccessToken = this.options.token;
    if (this.options.http) deps.connect = async () => this.options.http!;
    return deps;
  }

  async tts(input: TTSInput): Promise<TTSOutput> {
    input.signal?.throwIfAborted();
    const { workspaceId, voiceId, text, outputPath } = input;
    if (!workspaceId || !voiceId || !text.trim()) throw new Error('VEED TTS requires workspaceId, voiceId and text');
    const credits = estimateSpeechCredits(text);
    await this.approve(input, credits);
    const http = this.http();
    const choice = await resolveWorkspace({ http, explicit: workspaceId });
    if (choice.kind !== 'resolved' || (choice.workspace.credits !== null && choice.workspace.credits < credits)) {
      throw new Error('Check VEED workspace and AI Playground credit balance');
    }
    if (!(await listVoices(http)).some(v => v.id === voiceId)) throw new Error('Select a valid VEED voiceId');
    const spaceId = await getDefaultSpace(http, workspaceId);
    const projectId = await createProject(http, { workspaceId, spaceId, name: text.slice(0, 40) });
    input.signal?.throwIfAborted();
    const speech = await createSpeech(http, workspaceId, projectId, { script: text, voiceId });
    // Synthesis can finish before storage exposes the file. Only retry the read.
    const deps = this.deps();
    const asset = await poll({
      fetch: () => getAsset(http, speech.assetId),
      decide: a => a?.uploadState === 'FAILED' ? 'failed' : a?.sourceUrl || a?.cdnUrl ? 'done' : 'wait',
      label: 'VEED speech asset ' + speech.assetId,
      failMessage: () => 'VEED speech asset upload failed for job ' + speech.speechId,
      intervalMs: 1000, maxAttempts: 30, sleep: deps.sleep,
    });
    const url = asset?.sourceUrl || asset?.cdnUrl;
    if (!url) throw new Error('VEED speech ' + speech.speechId + ' has no download URL. Check the billed job before retrying.');
    await deps.writeOutput(outputPath, await deps.download(url));
    return { provider: this.name, audioPath: outputPath, requestId: speech.speechId,
      durationSec: speech.duration ?? streamDurationOf(outputPath, 'a:0') };
  }

  async talkingHead(input: TalkingHeadInput): Promise<TalkingHeadOutput> {
    input.signal?.throwIfAborted();
    const { image, workspaceId, text, outputPath } = input;
    const character = image.kind === 'character' ? image.id : 'custom';
    const voice = input.voiceId ?? curatedVoiceFor(character);
    if (!voice || !workspaceId || !text) throw new Error('VEED Fabric requires text, workspaceId and a voice');
    const key = input.runDir ? basename(input.runDir) : parse(outputPath).name;
    const args = { key, character, voice, workspace: workspaceId, resume: false,
      image: image.kind === 'file' ? image.path : image.kind === 'url' ? image.url : undefined };
    const deps = this.deps();
    // Keep the exact quote private to this invocation. Durable charge and resume records
    // still use the CLI ledger. A concurrent CLI approval must not replace this request.
    const path = pendingPathFor(key);
    let pending: string | null = null;
    const scoped: GenerateDeps = {
      ...deps,
      // The CLI prints a --yes command for a persistent quote. This private quote
      // is approved by callback and must never point the user at another pending file.
      log: line => { if (!line.includes('--yes')) this.options.log?.(line); },
      readState: async p => p === path ? pending : deps.readState(p),
      writeState: async (p, data) => { if (p === path) pending = data; else await deps.writeState(p, data); },
      removeState: async p => { if (p === path) pending = null; else await deps.removeState(p); },
    };
    const quote = await run({ ...args, script: text, yes: false }, scoped);
    if (quote.status !== 'confirmed') throw new Error(NO_LOGIN_HELP);
    await this.approve({ ...input, voiceId: voice }, quote.credits);
    const result = await run({ ...args, yes: true }, scoped);
    if (result.status !== 'generated') throw new Error('VEED generation stopped: ' + result.status);
    if (resolve(result.path) !== resolve(outputPath)) {
      await deps.writeOutput(outputPath, await (deps.readFileBytes ?? readFile)(result.path));
    }
    return { provider: this.name, videoPath: outputPath, durationSec: streamDurationOf(outputPath, 'v:0') };
  }
}

export function createVeedRegistry(options: Options = {}) {
  const registry = new ProviderRegistry();
  registry.register(new VeedProvider(options));
  return registry;
}

// The Fabric CLI has a two-pass approval protocol, including multi-shot quotes.
// Never start a VEED quote or spend when a different backend is selected.
export function checkFabricSelection() {
  const selected = loadProviderConfig().providers.talkingHead;
  if (selected && selected !== 'veed') {
    throw new Error('Fabric requires providers.talkingHead = "veed". Selected ' + selected + '. Nothing spent.');
  }
}
