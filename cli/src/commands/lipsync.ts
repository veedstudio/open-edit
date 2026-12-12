// Lipsync (video + new audio -> re-lipsynced video), via the public fal model veed/lipsync/v2 — the
// user's own key, the same rail every other generated asset in this repo reaches fal through
// (cli/src/providers/fal.ts). There is no live VEED route for this model to fall back to, unlike
// background-removal.ts's default mode. VEED login still hosts the local video + audio (so fal has URLs to fetch); the
// GENERATION call bills fal, not VEED.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { type VeedHttp } from '../veed/api.ts';
import { uploadLocalAsset, readVideoBytes } from '../veed/asset-upload.ts';
import { parseUsage, usageLine, type Usage } from '../args.ts';
import { resolveVideoArg, runKeyOf } from '../resolve-video.ts';
import { runsDir } from '../config.ts';
import { sendable } from '../hdr.ts';
import { submitOnce, await_, download, firstUrl, falKey, completeJob, type Http as FalHttp } from '../providers/fal.ts';
import { refreshingHttp } from '../veed/http.ts';
import { resolveVeedToken } from '../veed/resolve-token.ts';

export const FAL_LIPSYNC_V2_MODEL = 'veed/lipsync/v2';

// fal's own listed rate for this model (fal.ai/models/veed/lipsync/v2, fetched 2026-08-19) — relayed
// as-is, not a VEED-derived constant, and not turned into a per-run dollar estimate (fal prices by
// OUTPUT seconds, not known until the job finishes).
export const FAL_LIPSYNC_V2_PRICE_PER_SECOND = 0.07;

export interface LipsyncDeps {
  http: VeedHttp;
  readVideoBytes: (videoPath: string) => Promise<{ bytes: Uint8Array; mimeType: string; extension: string }>;
  readAudioBytes: (audioPath: string) => Promise<{ bytes: Uint8Array; mimeType: string; extension: string }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  falHttp?: FalHttp;
  runDir?: string;
  // Overrides fal.ts's await_() default (15 minutes) — tests use a short one rather than waiting out
  // the real deadline.
  falTimeoutMs?: number;
}

export interface LipsyncOptions {
  videoPath: string;
  audioPath: string;
  outPath: string;
  falKey?: string;
}

export async function runLipsync(deps: LipsyncDeps, opts: LipsyncOptions): Promise<void> {
  const { http } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? (() => {});

  // No per-run dollar estimate: fal prices by OUTPUT seconds, not known until the job finishes.
  log(`[fal] ${FAL_LIPSYNC_V2_MODEL} bills YOUR OWN fal account, not any VEED workspace. fal's listed rate: $${FAL_LIPSYNC_V2_PRICE_PER_SECOND} per second of output video.`);

  const runDir = deps.runDir ?? join(runsDir(), runKeyOf(opts.videoPath));
  // An HDR video goes as its SDR copy, converted as a render converts it, so the result matches the rest of the piece.
  const sent = sendable(opts.videoPath, join(runDir, 'sdr'), log);
  const [video, audio] = await Promise.all([deps.readVideoBytes(sent), deps.readAudioBytes(opts.audioPath)]);

  const key = opts.falKey ?? falKey();
  // Every upload hosts the file at a new url, so the job is known by the two files' content: a re-run of
  // the same pair resumes the job it already bought instead of hosting both again and buying it twice.
  const identity = { video_url: `file:${digestOf(video.bytes)}`, audio_url: `file:${digestOf(audio.bytes)}` };
  const { job, reused, ledgerRecord } = await submitOnce(runDir, FAL_LIPSYNC_V2_MODEL, identity, {
    key, http: deps.falHttp, sleep, identity,
    prepare: async () => {
      // Unscoped: fal's own key authorizes the paid call, not a VEED project permission — VEED hosts the
      // files so fal has URLs to fetch, and that hosting step is not billed either way. Concurrent: the two
      // uploads are independent, so there is no reason to pay for one's poll loop before starting the other.
      const [uploadedVideo, uploadedAudio] = await Promise.all([
        uploadLocalAsset({ http, sleep }, { bytes: video.bytes, mimeType: video.mimeType, extension: video.extension, assetType: 'VIDEO', group: 'srcVideo' }),
        uploadLocalAsset({ http, sleep }, { bytes: audio.bytes, mimeType: audio.mimeType, extension: audio.extension, assetType: 'AUDIO', group: 'srcVideo' }),
      ]);
      log(`uploaded video ${uploadedVideo.assetId} and audio ${uploadedAudio.assetId} for hosting only`);
      return { video_url: uploadedVideo.cdnUrl, audio_url: uploadedAudio.cdnUrl };
    },
  });
  if (reused) log(`[fal] this exact request is already in the ledger as ${job.requestId} — resuming it rather than buying it again`);
  const result = await await_(job, { key, http: deps.falHttp, sleep, timeoutMs: deps.falTimeoutMs, ledgerRecord });
  const url = firstUrl(result.payload);
  if (!url) throw new Error(`fal returned no url for ${job.requestId}`);
  await download(url, opts.outPath, deps.falHttp);
  completeJob(runDir, FAL_LIPSYNC_V2_MODEL, identity);
  log(`wrote ${opts.outPath}`);
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function readAudioBytes(audioPath: string): Promise<{ bytes: Uint8Array; mimeType: string; extension: string }> {
  const bytes = await readFile(audioPath);
  const ext = (extname(audioPath).slice(1) || 'mp3').toLowerCase();
  const mimeType = ext === 'wav' ? 'audio/wav' : ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg';
  return { bytes, mimeType, extension: ext };
}

function noTokenHelp(): void {
  console.error(
    [
      'No VEED login found. Log in with VEED:',
      '',
      '  npx @veedstudio/openedit-cli login',
      '',
      'then re-run this command. The login only hosts the local video/audio; lipsync itself bills fal.',
    ].join('\n'),
  );
}

export const usage = {
  summary: 'Re-lipsync a video to new audio (bills your own fal key; VEED login only hosts the files)',
  positionals: '<video.mp4> <audio.mp3|wav|m4a>',
  flags: {
    provider: { type: 'string', value: '<provider>', help: 'Use a configured API. With no selection the original fal and VEED hosting route is retained' },
    out: { type: 'string', value: '<path>', help: 'Output file (default runs/<key>/lipsync.mp4)' },
  },
  // The skill has the price quoted before the first paid call, and the run itself names it only once it
  // is already running.
  notes: `fal's listed rate: $${FAL_LIPSYNC_V2_PRICE_PER_SECOND} per second of output video, billed to your own fal account.`,
} satisfies Usage;

export async function lipsync(argv: string[]): Promise<number> {
  const { values, positionals } = parseUsage('lipsync', usage, argv);
  const [videoArg, audioArg] = positionals;
  if (!videoArg || !audioArg) {
    console.error(usageLine('lipsync', usage));
    return 1;
  }
  const videoPath = resolveVideoArg(videoArg);
  const audioPath = resolveVideoArg(audioArg);
  const missing = [videoPath, audioPath].filter((p) => !existsSync(p));
  if (missing.length > 0) {
    console.error(missing.map((p) => `not found: ${p}`).join('\n'));
    return 1;
  }
  const outPath = values.out ?? join(runsDir(), runKeyOf(videoPath), 'lipsync.mp4');

  const { createProviderRegistry } = await import('../providers/builtins.ts');
  const registry = createProviderRegistry();
  if (values.provider !== undefined || registry.config.providers.lipsync || registry.config.fallback.enabled) {
    const input = { videoPath, audioPath, outputPath: outPath, runDir: join(runsDir(), runKeyOf(videoPath)) };
    const { provider } = await registry.resolve({ task: 'lipsync', input }, values.provider);
    console.log((await provider.lipsync(input)).videoPath);
    return 0;
  }

  const token = await resolveVeedToken();
  if (!token) {
    noTokenHelp();
    return 1;
  }
  const http = refreshingHttp(async () => {
    const t = await resolveVeedToken();
    if (!t) throw new Error('VEED login expired mid-run — re-run: npx @veedstudio/openedit-cli login');
    return t;
  });

  await runLipsync(
    { http, readVideoBytes, readAudioBytes, log: (m) => console.log(`[lipsync] ${m}`) },
    { videoPath, audioPath, outPath },
  );
  return 0;
}
