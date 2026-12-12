# External AI providers

Choose a task in openedit.config.json at the project root. For example:

```json
{
  "providers": { "transcribe": "openai-compat", "tts": "openai-compat" },
  "openai-compat": {
    "models": { "transcribe": "whisper-1", "tts": "gpt-4o-mini-tts" },
    "params": { "tts": { "voice": "alloy" } }
  }
}
```

Set the key in the shell or the project's .env (see .env.example). Shell values win.
Review project configuration before running commands with credentials. The configured
server receives your key and inputs and can charge your account. Keep keys out of JSON.
Use HTTPS or loopback HTTP. Set apiKeyEnv to a dedicated key variable when changing
baseUrl, or an empty string for an unauthenticated local JSON server.

```sh
openedit tts "Hello" --provider openai-compat --out hello.wav
OPENEDIT_PROVIDER_TRANSCRIBE=openai-compat openedit transcribe hello.wav
openedit generate-video "Ocean waves" --provider replicate --out waves.mp4
openedit talking-head --image face.png --audio hello.wav --provider fal --out face.mp4
```

The last two commands require models.generateVideo and models.talkingHead respectively.
The existing generate and generate-set commands retain the VEED Fabric approval flow.

| Provider | Key | Protocol |
| --- | --- | --- |
| openai-compat | OPENAI_API_KEY | audio/transcriptions multipart with verbose_json and word timestamps, audio/speech binary output selected by file extension |
| openrouter | OPENROUTER_API_KEY | Configure a model supporting the corresponding OpenAI audio endpoint and response format |
| fal | FAL_KEY | fal storage upload and queued inference. baseUrl changes the queue only. Includes lipsync and video background removal defaults |
| replicate | REPLICATE_API_TOKEN | Set a model to owner/model for official models or owner/model:version for versioned predictions. Polls for up to 15 minutes |
| external-api | EXTERNAL_API_KEY | Synchronous JSON POST to baseUrl/task |

See openedit.config.example.json for sections. Only tasks with a configured or default
model are available. Use transcribe, tts, cleanAudio, removeBackground, lipsync,
generateVideo or talkingHead. For JSON models, params[task] adds fixed values and
fields[task] renames input keys such as text, voice, prompt, audio, image and video.
For example, the sample cleanAudio request sends model and source (a base64 data URI)
to /v1/enhance and reads files.0.url. Replicate wraps fields in input and applies
resultPaths inside output. fal uses uploaded URLs and defaults to audio_url, image_url
and video_url. Check each model's schema and file size limits before uploading.
Use endpoints[task] to override relative POST paths for non-fal adapters.

Media responses can be bytes, a URL, a base64 data URI or an object with a url field.
Select nested values with resultPaths[task]. Downloads must work without the API key
or redirects. Match --out to the model's actual format. Transcriptions need timed
words. Use --force to replace a cached transcript. Fallback applies during provider
selection. After a submission error check the vendor's job history before retrying,
especially for Replicate and synchronous APIs where a retry can incur another charge.
