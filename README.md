# Auto Subtitle AI

Chrome / Edge (Manifest V3) extension that shows AI subtitles on any web video, translated to the language you choose.
It uses the video's own subtitles when it has them, otherwise transcribes the audio (Groq Whisper) ahead of playback so subtitles stay in sync.

## Install from source
1. Copy `config.example.js` to `config.js` and put your Groq key in `DEFAULT_GROQ_KEY` (free key: https://console.groq.com).
2. `chrome://extensions` (or `edge://extensions`) -> Developer mode -> **Load unpacked** -> select this folder.
3. Open a video tab, refresh it, click the extension icon, pick a language, **Start**.

> `config.js` is git-ignored. Never commit your real API key.

See [PRIVACY.md](PRIVACY.md).
