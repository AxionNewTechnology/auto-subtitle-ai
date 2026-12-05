// Offscreen document: records tab audio in short chunks -> Whisper (Groq) -> translate -> cues.
const LANG_NAMES = {
  si: 'Sinhala', en: 'English', ta: 'Tamil', hi: 'Hindi', ja: 'Japanese', ko: 'Korean',
  es: 'Spanish', fr: 'French', de: 'German', ar: 'Arabic', zh: 'Chinese', ru: 'Russian', it: 'Italian', pt: 'Portuguese'
};

let stream = null, audioCtx = null, running = false, chunkId = 0, cfg = null, tabId = null;
let recentContext = [];
const NAME2CODE = { english:'en', japanese:'ja', korean:'ko', chinese:'zh', hindi:'hi', tamil:'ta', spanish:'es', french:'fr', german:'de', arabic:'ar', russian:'ru', italian:'it', portuguese:'pt', thai:'th', indonesian:'id', turkish:'tr', vietnamese:'vi', sinhala:'si', malay:'ms', urdu:'ur', bengali:'bn' };
let langVotes = {}, lockedLang = null;

function send(msg) { chrome.runtime.sendMessage({ target: 'background', tabId, ...msg }); }
function err(text) { send({ type: 'error', text }); }

async function start(msg) {
  await stop();
  cfg = Object.assign({ chunkSec: 8, target: 'si', source: '', groqKey: '', orKey: '', orModel: '', groqModel: '' }, msg.settings);
  tabId = msg.tabId;
  cfg.groqKey = (cfg.groqKey || '').trim() || (typeof DEFAULT_GROQ_KEY !== 'undefined' && /^gsk_/.test(DEFAULT_GROQ_KEY) ? DEFAULT_GROQ_KEY : '');
  if (!cfg.groqKey) throw new Error('No Groq API key set');
  recentContext = [];
  langVotes = {}; lockedLang = null;
  groqModel = null;

  if (msg.method === 'video' || msg.method === 'mse') {   // audio chunks arrive from the page's content script
    running = true;
    return;
  }

  const gum = c => navigator.mediaDevices.getUserMedia(c);
  const mk = id => ({ chromeMediaSource: 'tab', chromeMediaStreamId: id });
  const [id1, id2] = msg.streamIds || [];
  try {
    stream = await gum({ audio: { mandatory: mk(id1) } });
  } catch (e1) {
    try {
      const s = await gum({ audio: { mandatory: mk(id2) }, video: { mandatory: mk(id2) } });
      s.getVideoTracks().forEach(t => { t.stop(); s.removeTrack(t); });
      stream = s;
    } catch (e2) {
      throw new Error(`audio-only: ${e1.name}: ${e1.message} | audio+video: ${e2.name}: ${e2.message}`);
    }
  }
  // Capturing a tab mutes it for the user, so route the audio back to the speakers.
  audioCtx = new AudioContext();
  audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
  running = true;
  startRecorder();
}

async function stop() {
  running = false;
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
}

function startRecorder() {
  if (!running || !stream) return;
  const id = ++chunkId;
  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 });
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = () => {
    const blob = new Blob(chunks, { type: 'audio/webm' });
    processChunk(id, blob).catch(e => err('Subtitle error: ' + (e.message || e)));
  };
  send({ type: 'chunk-start', id });
  rec.start();
  setTimeout(() => {
    if (running) startRecorder();   // start next recorder first -> no gap in audio
    if (rec.state !== 'inactive') rec.stop();
  }, cfg.chunkSec * 1000);
}

async function whisper(blob, translateToEnglish) {
  const fd = new FormData();
  fd.append('file', blob, /mp4|m4a/i.test(blob.type) ? 'chunk.mp4' : 'chunk.webm');
  fd.append('model', translateToEnglish ? 'whisper-large-v3' : 'whisper-large-v3-turbo');
  fd.append('response_format', 'verbose_json');
  fd.append('temperature', '0');
  const forced = cfg.source || lockedLang;           // fixed language = far fewer wrong/garbage transcripts
  if (forced && !translateToEnglish) fd.append('language', forced);
  const url = 'https://api.groq.com/openai/v1/audio/' + (translateToEnglish ? 'translations' : 'transcriptions');
  const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.groqKey }, body: fd });
  if (r.status === 429) throw new Error('Groq rate limit - slow down or wait a bit');
  if (!r.ok) throw new Error('Groq ' + r.status + ': ' + (await r.text()).slice(0, 120));
  return r.json();
}

let groqModel = null;
const GROQ_PREF = [
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b'
];
async function pickGroqModel() {
  if (cfg.groqModel) return cfg.groqModel;
  if (groqModel) return groqModel;
  const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + cfg.groqKey } });
  if (!r.ok) throw new Error('Groq models list ' + r.status);
  const ids = ((await r.json()).data || []).map(m => m.id);
  groqModel = GROQ_PREF.find(p => ids.includes(p)) ||
              ids.find(i => !/whisper|guard|tts|playai|orpheus|compound|safeguard|embed|moderation/i.test(i));
  if (!groqModel) throw new Error('No Groq chat model available for this key');
  return groqModel;
}

async function translateLines(lines, ctx = recentContext) {
  const target = LANG_NAMES[cfg.target] || cfg.target;
  const prompt =
    `Translate these subtitle lines from a movie/video into natural, spoken ${target}. ` +
    `Keep each line short. Return ONLY a JSON array of ${lines.length} strings, same order, no commentary.\n` +
    (ctx.length ? `Previous lines for context (do not translate): ${JSON.stringify(ctx)}\n` : '') +
    JSON.stringify(lines);
  let url, headers, model;
  if (cfg.orKey) {
    url = 'https://openrouter.ai/api/v1/chat/completions';
    headers = { Authorization: 'Bearer ' + cfg.orKey, 'Content-Type': 'application/json' };
    model = cfg.orModel || 'google/gemini-2.0-flash-001';
  } else {
    url = 'https://api.groq.com/openai/v1/chat/completions';
    headers = { Authorization: 'Bearer ' + cfg.groqKey, 'Content-Type': 'application/json' };
    model = await pickGroqModel();
  }
  const r = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'user', content: prompt }] })
  });
  if (!r.ok) {
    if (r.status === 404 || r.status === 400) groqModel = null;   // re-discover a working model next time
    throw new Error('Translate ' + r.status + ' (' + model + '): ' + (await r.text()).slice(0, 100));
  }
  const j = await r.json();
  const txt = (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const m = txt.match(/\[[\s\S]*\]/);
  const arr = JSON.parse(m ? m[0] : txt);
  if (!Array.isArray(arr) || arr.length !== lines.length) throw new Error('Bad translation format');
  return arr.map(String);
}

const HALLUCINATIONS = /^(thanks? for watching|thank you\.?|subtitles? by|www\.|please subscribe|you)$/i;

async function processChunk(id, blob) {
  if (blob.size < 3000) return;                       // silence / nothing recorded
  const toEnglish = cfg.target === 'en';
  const res = await whisper(blob, toEnglish);
  const code = NAME2CODE[(res.language || '').toLowerCase()];
  let segs = (res.segments || [])
    .filter(s => (s.no_speech_prob ?? 0) < 0.55 && (s.avg_logprob ?? 0) > -1.2 && (s.compression_ratio ?? 0) < 2.4)
    .map(s => ({ s: s.start, e: s.end, t: (s.text || '').trim(), l: code || '' }))
    .filter(s => s.t.length > 1 && !HALLUCINATIONS.test(s.t));
  if (!segs.length) return;

  // Lock onto the language that keeps being detected, so one odd chunk can't flip it.
  if (!cfg.source && !lockedLang && code) {
    langVotes[code] = (langVotes[code] || 0) + 1;
    if (langVotes[code] >= 3) lockedLang = code;
  }
  segs.forEach(s => { s.o = s.t; });                 // keep the original text for display

  const detected = (res.language || '').toLowerCase();
  const sameLang = !toEnglish && detected === (LANG_NAMES[cfg.target] || '').toLowerCase();
  if (!toEnglish && !sameLang) {
    const out = await translateLines(segs.map(s => s.t));
    segs = segs.map((s, i) => ({ ...s, t: out[i] }));
  }
  recentContext = recentContext.concat(segs.map(s => s.t)).slice(-4);
  send({ type: 'cues', id, cues: segs });
}

// Translate with automatic splitting when the model returns a wrong-sized array.
async function translateRobust(lines, ctx) {
  try { return await translateLines(lines, ctx); }
  catch (e) {
    const bad = e instanceof SyntaxError || /Bad translation format/.test((e && e.message) || '');
    if (!bad) throw e;
    if (lines.length === 1) return [lines[0]];
    const h = lines.length >> 1;
    const a = await translateRobust(lines.slice(0, h), ctx);
    const b = await translateRobust(lines.slice(h), ctx.concat(a).slice(-4));
    return a.concat(b);
  }
}

function b64ToBlob(b64, mime) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: mime || 'audio/webm' });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') {
    start(msg).then(() => sendResponse({ ok: true }))
              .catch(e => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
    return true;
  }
  if (msg.type === 'stop') { stop(); sendResponse({ ok: true }); return; }
  if (msg.type === 'halt-audio') { stop(); sendResponse({ ok: true }); return; }
  if (msg.type === 'translate-cues') {                 // existing subtitle text from the video -> target language
    if (!cfg) { sendResponse({ ok: false, error: 'not started' }); return; }
    translateRobust(msg.lines || [], msg.ctx || [])
      .then(out => sendResponse({ ok: true, out }))
      .catch(e => {
        const m = (e && e.message) || String(e);
        sendResponse({ ok: false, retry: /429|rate limit/i.test(m), error: 'Translate error: ' + m });
      });
    return true;
  }
  if (msg.type === 'audio-chunk' && running) {
    processChunk(msg.id, b64ToBlob(msg.b64, msg.mime))
      .then(() => sendResponse({ ok: true }))
      .catch(e => {
        const rate = /rate limit/i.test(e.message || '');
        if (!rate) err('Subtitle error: ' + (e.message || e));
        sendResponse({ ok: false, retry: rate });
      });
    return true;
  }
});
