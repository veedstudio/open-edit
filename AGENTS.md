# AGENTS.md

A map for changing this repo. Making a video is the `open-edit` skill's job:
`.claude/skills/open-edit/SKILL.md` is the whole runtime contract, and nothing here is needed to run it.

## Layout
- `.claude/skills/open-edit/`: the product skill. `SKILL.md` is the default load (setup, tools, the
  render contract, money, voice); `TRANSCRIPTION.md`, `CUT.md`, `FABRIC.md` and `VEED.md` load only when
  their situation arises.
- `cli/`: the `@veedstudio/openedit-cli` package, every command. `cli/src/cli.ts` registers them;
  `cli/src/config.ts` resolves the machine paths (ffmpeg, ffprobe, WhisperX) and the workspace the CLI
  writes (`runs/`, the recorded provider): `OPEN_EDIT_ROOT`, else the nearest project above the working
  directory. `init` installs the skill from the package's own tree.
- `cli/src/veed/`: the VEED client. Transcription, login, Fabric generation, background removal and the
  editor hand-off (`editor-project.ts`: a plan as editor items, and a project read back as a plan) share
  one login and one stored token. Background removal's default route is free. Its `--fast` mode and
  `lipsync` use the VEED login only to host the file, and `--fal` puts the file on fal's own storage; in
  all three the generation call bills the user's own fal key, never a VEED workspace.
- `cli/src/providers/`: the fal client on the user's own key (`fal.ts`), the asset manifest (`assets.ts`:
  records under `runs/<key>/assets/records/`, so parallel writers never share a file: one `row-*.json` per plain
  record, and each fal purchase as a series of `request-<id>.<n>.json` versions of which only the highest `n`
  stands, all read together by `readManifest`) and the queue ledger (`queue-ledger.ts`) that keeps an
  identical request from being bought twice.
- `cli/src/faces/`: face detection for `faces` (MediaPipe in a Python environment `install-mediapipe` makes
  under the app-data dir), `speakers.ts`, which maps a speakers file made for a clip (its shots, each face's track
  and who is speaking) into the same shots and boxes in detection's place, `analysis.ts`, which runs the hosted
  analysis the environment names for such a file (`OPEN_EDIT_SPEAKERS_ANALYSIS`, a fal model, on the user's fal key
  or the environment's own `fal` command, found by `providers/fal-route.ts` and run by `providers/fal-command.ts`,
  the one place that command is run from for any model), the search for graphics burned into
  the footage on the same decode's frames
  (`graphics.ts`, which review's graphics check also runs), and `faces.js`, the page code that keeps text off both; `reframe`
  and `shots` read the same boxes, from the clip's own folder that `folder.ts` names by its real path. `erase.ts` finds
  the graphics a reframe's crop cuts, cuts the clip into parts for the eraser, prices them, writes their fal runs only
  once `reframe --erase --approve` passes that price and its quote back, each quote once (it never runs one), and lays
  the erased rows back over the clip.
  `concat-videos` and `apply-edl` cut a clip of another shape through reframe's `planShape` and
  `shapeChain`, never a reshaping crop of their own; `render --footage` refuses footage of another shape.
- `cli/src/render/`: the Chrome renderer `render`, `behind` and the editor hand-off drive. `speaker.ts` lays the
  layers of a stage with a speaker's cut-out; `speaker-cutout.ts` makes that cut-out for a page that lays a graphic
  behind the speaker and has none, only where the environment switches it on (`OPEN_EDIT_SPEAKER_CUTOUT`): fal's fast
  background-removal model on the stretches of the clip a graphic is up for, on the user's fal key or the
  environment's own `fal` command (`providers/fal-route.ts`), kept in the clip's own folder.
- `cli/src/zoom/`: the camera `zoom` writes for a screen recording: the cursor, clicks and wholesale changes read from
  frame differences (`activity.ts`), the text size near a point (`text.ts`), and `zoom.js`, whose planner the page and
  the command's summary both run (`page-script.ts`).
- `cli/src/verify/`: the delivery checks `openedit review` runs on a render. A check reports and never
  changes the video; a new one is a module here, one entry in `CHECKS` in `checks.ts`, and its sentence
  in the README's review section.

## Rules
- Authored pages render in Chrome through `openedit render`.

## AI providers
Resolve tasks through `cli/src/providers/builtins.ts` and the registry. Keep the routing
table in `.claude/skills/open-edit/SKILL.md` aligned with `providers/config.ts`.
Use VEED quotes only for VEED operations. See `docs/external-providers.md` for
external billing and `openedit.config.example.json` for per-task selection.

## Transcription providers without configured routing
`runs/<key>/transcript.json` is the only seam: anything that writes that shape is a provider. There is
no default: on a cold start the user chooses (`TRANSCRIPTION.md`), and the choice is recorded in
`$OPEN_EDIT_ROOT/.open-edit-prefs.json` by `openedit transcribe --record <provider> [--model <id>]`.
A bare `openedit transcribe <video>` runs the recorded provider; with none recorded and no `--provider`, it
refuses to start and says why.
VEED is listed first because it transcribes best, not because it wins ties.

| Provider | What it is | Entry point |
| --- | --- | --- |
| `veed` | Hosted, best quality. One browser sign-in; limits are the VEED account's. | `openedit transcribe --provider veed` |
| `whisperx` | Free, local. `medium` (slower, better) or `small.en` (fastest). CPU by default; `OPEN_EDIT_WHISPERX_DEVICE` / `OPEN_EDIT_WHISPERX_COMPUTE` override on a CUDA box. | `openedit transcribe --provider whisperx` |
| `custom` | The user's own service, and the route for generated narration: the media may be an audio file. We ship only the mapper; no credential passes through OpenEdit. | `openedit whisper <json> <media>` |

The mapper accepts the Python Whisper family (WhisperX, openai-whisper, whisper-timestamped,
mlx-whisper), the OpenAI API's `verbose_json` with word timestamps, whisper.cpp's `-oj -ml 1`, a timed
word list, fal's whisper chunks, a voice model's character timestamps, and `fal run`'s `fal-result.json`.
Per-word times are mandatory; untimed words are interpolated from their neighbours and counted.
Every command that reads a transcript goes through `cli/src/transcript/read-transcript.ts`, so each takes
whatever the mapper does, mapped in memory; `openedit words` prints any of them as timed lines.
A failed VEED run is classified per `TRANSCRIPTION.md` and never retried blindly; the recorded provider is
never rewritten on failure.

## Tests
`npm test`, `npm run test:cli`, `npm run typecheck`, `npm run typecheck:cli`, `npm run build`.
