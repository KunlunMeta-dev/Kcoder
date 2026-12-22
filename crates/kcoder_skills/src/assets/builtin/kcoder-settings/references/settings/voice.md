# Studio voice settings

Use this guide for speech recognition (ASR), speech synthesis (TTS), dictation and duplex calls in Studio builds that support voice.

## Choose the owner

- The authenticated Studio Gateway reads the service catalog and private credentials at startup. Configure the Gateway that serves the client. Check reachability from that host, including the meaning of loopback there.
- In **Settings → General → Voice and conversation**, the client chooses the ASR service, model, language, TTS service, voice, rate and automatic reading. Preferences are scoped to the browser origin and Gateway path. Changing these choices does not require a Gateway restart.
- Conversation models and their credentials belong to the execution target. Use [providers.md](providers.md) for that separate configuration. Speech settings are outside the target's `providers` and `Config` fields.

## Configure a service

Use the deployment's private environment mechanism. Preserve existing entries and keep keys out of public settings, command arguments, logs and examples. A changed startup environment takes effect when the owning Gateway starts with it.

| Capability | Default prefix | Additional service IDs | Prefix for one additional service |
| --- | --- | --- | --- |
| Recognition | `KCODER_STUDIO_ASR_` | `KCODER_STUDIO_ASR_PROVIDERS` | `KCODER_STUDIO_ASR_<ID>_` |
| Synthesis | `KCODER_STUDIO_TTS_` | `KCODER_STUDIO_TTS_PROVIDERS` | `KCODER_STUDIO_TTS_<ID>_` |

Each list accepts up to 16 comma-separated IDs matching `[A-Z][A-Z0-9_]{0,31}`. Append the fields below to the appropriate prefix. Use the service's documented model and voice IDs. `LABEL` controls presentation only.

| Protocol | Required settings | Additional details |
| --- | --- | --- |
| `openai` (default) | `BASE_URL` including its API prefix and `MODEL`. TTS also requires `VOICE`. | The Gateway appends `/audio/transcriptions` or `/audio/speech`. Set `API_KEY` privately when required. Keyed non-loopback endpoints require HTTPS. |
| `azure` | `PROTOCOL=azure`, `REGION`, private `API_KEY` and a TTS `VOICE` for synthesis | The Gateway derives the endpoint from the region. ASR uses 16 kHz mono PCM WAV. The service's `LANGUAGE` defaults to `zh-CN` when no language is specified. |

The protocol determines compatibility. A different vendor must implement the selected wire format or use a compatible adapter. Synthesis returns MP3. Restrict additional choices with comma-separated ASR `MODELS` or TTS `VOICES`. The configured default is included. Set `KCODER_STUDIO_ASR_MAX_RECORDING_SECONDS` to an integer from 1 through 55 to shorten the recording limit.

## Verify the requested capability

1. Confirm the services are listed and selected. Without a configured default, select a named service explicitly. Recheck saved selections when a service changes. **Check services** compares model catalogs with the selected ASR model and configured synthesis model. Some protocols have no catalog.
2. For an authorized functional check, use a short non-sensitive sample. Dictation appends recognized text to the draft. **Test voice** checks playback independently. Spoken audio goes to ASR and text for playback goes to TTS. The services may charge for requests.
3. A duplex call requires both services, microphone permission in a secure context, AudioWorklet support and an eligible existing conversation with a clear draft and queue. Explain that the microphone stays active during playback, interim captions may make additional recognition requests and final speech can send a message automatically. End the call after testing. Report which stages were actually exercised.
