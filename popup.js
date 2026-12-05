const LANGS = { si:'Sinhala', en:'English', ta:'Tamil', hi:'Hindi', ja:'Japanese', ko:'Korean', es:'Spanish', fr:'French', de:'German', ar:'Arabic', zh:'Chinese', ru:'Russian', it:'Italian', pt:'Portuguese' };
const $ = id => document.getElementById(id);
for (const [k, v] of Object.entries(LANGS)) {
  $('target').add(new Option(v, k));
  $('source').add(new Option(v, k));
}
let running = false;

function paint() {
  $('go').textContent = running ? 'Stop subtitles' : 'Start subtitles on this tab';
  $('go').classList.toggle('on', running);
}

chrome.storage.local.get(['target','source','groqKey','orKey','orModel','syncOffset','captureMethod','groqModel','showOriginal','useSubs'], v => {
  $('showOrig').checked = v.showOriginal === true;
  $('useSubs').checked = v.useSubs !== false;
  $('groqModel').value = v.groqModel || '';
  $('method').value = v.captureMethod || 'mse';
  $('target').value = v.target || 'si';
  $('source').value = v.source || '';
  $('groqKey').value = v.groqKey || '';
  $('orKey').value = v.orKey || '';
  $('orModel').value = v.orModel || '';
  $('offset').value = v.syncOffset || 0;
  if (!v.groqKey) $('msg').textContent = HAS_DEFAULT_KEY ? '' : 'Developer: config.js eke Groq key eka dala na.';
});
chrome.runtime.sendMessage({ target: 'background', type: 'status-query' }, r => { running = !!(r && r.running); paint(); });
$('offset').addEventListener('change', () => chrome.storage.local.set({ syncOffset: +$('offset').value || 0 }));

$('go').addEventListener('click', async () => {
  if (running) {
    await chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
    running = false; paint(); $('msg').textContent = 'Stopped.'; return;
  }
  const settings = { target: $('target').value, source: $('source').value, groqKey: $('groqKey').value.trim(), orKey: $('orKey').value.trim(), orModel: $('orModel').value.trim(), groqModel: $('groqModel').value.trim(), useSubs: $('useSubs').checked };
  const method = $('method').value;
  if (!settings.groqKey && !HAS_DEFAULT_KEY) { $('msg').textContent = 'Groq API key ekak one.'; return; }
  chrome.storage.local.set({ ...settings, captureMethod: method, syncOffset: +$('offset').value || 0 });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || /^(chrome|edge|brave|about|chrome-extension):/.test(tab.url || '')) { $('msg').textContent = 'Movie eka thiyena normal website tab ekak open karala nawatha try karanna.'; return; }
  $('msg').textContent = 'Starting...';
  let streamIds = [];
  if (method === 'tab') {
    try {
      // Fresh stream ids, requested right here (user click) - each id can only be used once.
      streamIds = [await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }), await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })];
    } catch (e) { streamIds = null; }
  }
  const startWith = (m, ids) => chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: tab.id, method: m, streamIds: ids, settings });
  let r = streamIds ? await startWith(method, streamIds) : { ok: false };
  let usedMethod = method;
  if (!(r && r.ok) && method === 'tab') {
    // Tab capture is blocked in this browser -> switch to the video-element method automatically.
    $('msg').textContent = 'Tab capture wada na, Video element method ekata maruwenawa...';
    r = await startWith('video', []);
    usedMethod = 'video';
    if (r && r.ok) { $('method').value = 'video'; chrome.storage.local.set({ captureMethod: 'video' }); }
  }
  if (r && r.ok) { running = true; paint(); $('msg').textContent = 'Listening (' + (({ mse: 'look-ahead', video: 'video element', tab: 'tab audio' })[usedMethod]) + ')... first subtitles ~10s ekin. Movie eka play wenna ona.'; }
  else $('msg').textContent = 'Error: ' + (r && r.error || 'unknown');
});

$('ver').textContent = 'v' + chrome.runtime.getManifest().version;
// No key needed from customers: the built-in key (config.js) is used. The key field only shows up if no built-in key is set.
if (!HAS_DEFAULT_KEY) { $('adv').open = true; }
else if (typeof SHOW_ADVANCED !== 'undefined' && !SHOW_ADVANCED) { $('adv').style.display = 'none'; }

$('test').addEventListener('click', async () => {
  const k = $('groqKey').value.trim() || (HAS_DEFAULT_KEY ? DEFAULT_GROQ_KEY : '');
  if (!k) { $('msg').textContent = 'Groq key eka paste karanna.'; return; }
  $('msg').textContent = 'Testing...';
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + k } });
    $('msg').textContent = r.ok
      ? '✅ Key eka hari (length ' + k.length + '). Dan Stop -> Start karanna.'
      : '❌ Groq ' + r.status + ' - key eka reject wuna (length ' + k.length + ', hariyata 56 wenna ona, gsk_ walin patan gannna ona).';
  } catch (e) { $('msg').textContent = 'Network error: ' + e.message; }
});

$('showOrig').addEventListener('change', () => chrome.storage.local.set({ showOriginal: $('showOrig').checked }));

// ---- Diagnose: checks key, translation API, video, subtitle sources; report is copied to the clipboard ----
const diagResults = [];
chrome.runtime.onMessage.addListener(m => { if (m && m.target === 'popup' && m.type === 'diag-result') diagResults.push(m.info); });

$('diag').addEventListener('click', async () => {
  const box = $('diagBox'); box.style.display = 'block'; box.value = '';
  const out = [];
  const log = s => { out.push(s); box.value = out.join('\n'); box.scrollTop = box.scrollHeight; };
  log('Auto Subtitle AI v' + chrome.runtime.getManifest().version);
  const custom = $('groqKey').value.trim();
  const k = custom || (HAS_DEFAULT_KEY ? DEFAULT_GROQ_KEY : '');
  log('Key: ' + (custom ? 'own key (len ' + custom.length + ')' : (HAS_DEFAULT_KEY ? 'built-in key' : 'NONE - config.js eke key eka dala na')));
  if (k) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + k } });
      log('Groq /models: HTTP ' + r.status);
      if (r.ok) {
        const ids = ((await r.json()).data || []).map(m => m.id);
        const pref = ['llama-3.3-70b-versatile', 'meta-llama/llama-4-maverick-17b-128e-instruct', 'meta-llama/llama-4-scout-17b-16e-instruct', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'qwen/qwen3-32b'];
        const model = $('groqModel').value.trim() || pref.find(p => ids.includes(p)) || ids.find(i => !/whisper|guard|tts|playai|orpheus|compound|safeguard|embed|moderation/i.test(i));
        log('Chat model: ' + model);
        const t = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'user', content: 'Translate to Sinhala, return only the translation: Good morning, how are you?' }] }) });
        const j = await t.json().catch(() => ({}));
        log('Translate test: HTTP ' + t.status + ' -> ' + String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || JSON.stringify(j)).slice(0, 120));
      }
    } catch (e) { log('Network error: ' + e.message); }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  log('Tab: ' + ((tab && tab.url) || '?').slice(0, 90));
  const st = await chrome.runtime.sendMessage({ target: 'background', type: 'status-query' }).catch(() => null);
  log('Running: ' + (st && st.running ? 'yes' : 'no') + '   Method: ' + $('method').value + '   UseSubs: ' + $('useSubs').checked + '   Target: ' + $('target').value);
  diagResults.length = 0;
  try { await chrome.tabs.sendMessage(tab.id, { type: 'diag' }); } catch (e) { log('Content script NOT reachable: ' + e.message + ' -> tab eka refresh karanna'); }
  await new Promise(r => setTimeout(r, 1500));
  if (!diagResults.length) log('No frame reported (tab eka refresh karala nawatha try karanna)');
  diagResults.forEach((d, i) => {
    log('--- frame ' + (i + 1) + ': ' + d.frame);
    log('video: ' + d.video + (d.src ? '  src: ' + d.src : ''));
    log('mode: ' + d.mode + '  subs active: ' + d.subOn + (d.subOn ? ' (' + d.subLang + ', ' + d.translated + '/' + d.subCues + ' translated)' : ''));
    log('text tracks: ' + (d.tracks.join(' | ') || 'none'));
    log('<track> elements: ' + (d.trackEls.join(' | ') || 'none'));
    log('sub files seen: ' + (d.sniffed.join(' | ') || 'none'));
    (d.log || []).forEach(l => log('  ' + l));
  });
  try { await navigator.clipboard.writeText(out.join('\n')); log('(report copied - paste it to me)'); } catch (e) {}
});
