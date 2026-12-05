// Content script: draws subtitles over the main video and keeps them synced with video.currentTime.
(() => {
  if (window.__autoSubAI) return;
  window.__autoSubAI = true;

  const starts = {};          // chunk id -> video time when chunk recording began
  let cues = [];              // {s, e, t} in (shifted) video time
  let overlay, textEl, origEl, badgeEl, mode = '', modeNote = '', lastLag = 0, toastTimer, userOffset = 0, fontScale = 1, showOriginal = false;

  chrome.storage.local.get(['syncOffset', 'fontScale', 'showOriginal'], v => { userOffset = +v.syncOffset || 0; fontScale = +v.fontScale || 1; showOriginal = v.showOriginal === true; });
  chrome.storage.onChanged.addListener(ch => {
    if (ch.syncOffset) userOffset = +ch.syncOffset.newValue || 0;
    if (ch.fontScale) fontScale = +ch.fontScale.newValue || 1;
    if (ch.showOriginal) showOriginal = ch.showOriginal.newValue === true;
  });

  function findVideo() {
    let best = null, bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && r.width > 150 && v.readyState > 0) { best = v; bestArea = area; }
    }
    return best;
  }

  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;box-sizing:border-box;padding-bottom:6%;';
      textEl = document.createElement('div');
      textEl.style.cssText = 'max-width:86%;text-align:center;color:#fff;background:rgba(0,0,0,.68);padding:.15em .6em;border-radius:6px;line-height:1.35;white-space:pre-line;text-shadow:0 1px 2px #000;font-family:"Noto Sans Sinhala","Iskoola Pota","Nirmala UI",system-ui,sans-serif;';
      overlay.appendChild(textEl);
      origEl = document.createElement('div');
      origEl.style.cssText = 'max-width:86%;margin-top:4px;text-align:center;color:#ddd;background:rgba(0,0,0,.55);padding:.1em .5em;border-radius:5px;line-height:1.3;white-space:pre-line;font-family:system-ui,"Noto Sans JP","Noto Sans Sinhala",sans-serif;display:none;';
      overlay.appendChild(origEl);
      badgeEl = document.createElement('div');
      badgeEl.style.cssText = 'position:absolute;top:8px;left:8px;font:12px system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.6);padding:2px 9px;border-radius:10px;display:none;';
      overlay.appendChild(badgeEl);
    }
    const host = document.fullscreenElement || document.documentElement;
    if (overlay.parentNode !== host) host.appendChild(overlay);
  }

  function tick() {
    const v = findVideo();
    if (!v || (!mode && !cues.length && !textEl?.textContent)) { if (overlay) overlay.style.display = 'none'; return; }
    ensureOverlay();
    const r = v.getBoundingClientRect();
    Object.assign(overlay.style, { display: 'flex', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    // status badge: shows which mode is running and how far ahead / behind the subtitles are
    if (mode === 'mse') {
      const lastEnd = cues.reduce((m, c) => Math.max(m, c.e), 0);
      const ahead = lastEnd - v.currentTime;
      badgeEl.textContent = !mse.gotSeg ? '🟡 Look-ahead: waiting for video data…' : (ahead > 0 ? '🟢 Look-ahead · ' + Math.round(ahead) + 's ahead' : '🟢 Look-ahead · catching up');
    } else if (mode === 'probe') {
      badgeEl.textContent = '🔎 Looking for video subtitles…';
    } else if (mode === 'sub') {
      const total = sub.cues.length, done = sub.cues.reduce((n, c) => n + (c.done ? 1 : 0), 0);
      badgeEl.textContent = '🟢 Video subtitles' + (sub.lang ? ' (' + sub.lang + ')' : '') + (sub.same ? ' · no translation needed' : ' · translated ' + done + '/' + total);
    } else if (mode === 'live' && ghost) {
      const ahead = ghost.currentTime - v.currentTime;
      badgeEl.textContent = ahead > 0 ? '🟢 Ghost look-ahead · ghost ' + Math.round(ahead) + 's ahead' : '🟠 Ghost look-ahead · syncing…';
    } else if (mode === 'live') {
      badgeEl.textContent = '🟠 Live mode · ~' + Math.round(lastLag) + 's delay' + (modeNote ? ' · ' + modeNote : '');
    }
    badgeEl.style.display = mode ? 'block' : 'none';
    const t = v.currentTime - userOffset;
    const active = cues.filter(c => t >= c.s && t <= c.e);
    const text = active.map(c => c.t).filter(Boolean).join('\n');
    if (!toastTimer) {
      const size = Math.max(14, Math.min(40, r.width / 38)) * fontScale;
      textEl.style.fontSize = size + 'px';
      textEl.textContent = text;
      textEl.style.display = text ? 'block' : 'none';
      const orig = showOriginal ? active.filter(c => c.o).map(c => '[' + (c.l || '?') + '] ' + c.o).join('\n') : '';
      origEl.style.fontSize = Math.round(size * 0.62) + 'px';
      origEl.textContent = orig;
      origEl.style.display = orig ? 'block' : 'none';
    }
  }
  setInterval(tick, 120);

  function toast(text) {
    dl('toast: ' + text);
    const v = findVideo(); if (!v) return;
    ensureOverlay();
    textEl.textContent = '⚠ ' + text; textEl.style.display = 'block'; if (origEl) origEl.style.display = 'none';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastTimer = null; }, 4000);
  }

  chrome.runtime.onMessage.addListener(msg => {
    const v = findVideo();
    if (msg.type === 'chunk-start' && v) {
      starts[msg.id] = v.currentTime;
    } else if (msg.type === 'cues' && v && !sub.on && starts[msg.id] != null) {
      const base = starts[msg.id];
      delete starts[msg.id];
      const abs = msg.cues.map(c => ({ s: base + c.s, e: Math.max(base + c.e, base + c.s + 1.5), t: c.t, o: c.o, l: c.l }));
      // Processing takes a few seconds, so the cue may already be "in the past".
      // Shift the whole chunk forward so its first line appears right away, keeping relative timing.
      const shift = Math.max(0, v.currentTime - abs[0].s + 0.2);
      lastLag = shift;
      for (const c of abs) { c.s += shift; c.e += shift; }
      cues = cues.concat(abs).slice(-400);
    } else if (msg.type === 'toast') {
      toast(msg.text);
    } else if (msg.type === 'clear') {
      cues = []; if (textEl) textEl.textContent = '';
    } else if (msg.type === 'video-capture-start') {
      startWithSubs(msg.useSubs, () => startVideoCapture(msg.chunkSec || 8));
    } else if (msg.type === 'mse-start') {
      startWithSubs(msg.useSubs, startMse);
    } else if (msg.type === 'diag') {
      if (!v && window !== window.top) return;
      const info = {
        frame: location.href.slice(0, 90), video: !!v, src: v ? (v.currentSrc || '').slice(0, 90) : '', mode: mode || '(none)',
        subOn: sub.on, subLang: sub.lang, subCues: sub.cues.length, translated: sub.cues.filter(c => c.done).length,
        sniffed: sniffed.map(f => f.url.slice(0, 70) + ' (' + parseSubs(f.text).length + ' cues)'),
        tracks: v ? Array.from(v.textTracks || []).map(t => t.kind + '/' + (t.language || '?') + '/' + t.mode + '/cues=' + (t.cues ? t.cues.length : 'null')) : [],
        trackEls: v ? Array.from(v.querySelectorAll('track')).map(e => (e.kind || '') + ' ' + (e.src || '').slice(0, 70)) : [],
        log: dlog.slice(-14)
      };
      chrome.runtime.sendMessage({ target: 'popup', type: 'diag-result', info }).catch(() => {});
    } else if (msg.type === 'subs-probe') {
      startWithSubs(msg.useSubs, null);
    } else if (msg.type === 'video-capture-stop') {
      stopSub(); stopVideoCapture(); stopMse(); mode = ''; modeNote = '';
    }
  });

  // ---- Existing subtitles: use the video's own subtitle track / subtitle file, translate it, show it in sync ----
  // <pure-helpers>
  const cleanTxt = s => String(s || '').replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  function parseTime(str) {
    const m = String(str).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
    if (!m) return null;
    return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + parseInt(m[4].padEnd(3, '0'), 10) / 1000;
  }
  function parseSubs(text) {                           // WebVTT + SRT
    const out = [];
    for (const block of String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const i = lines.findIndex(l => l.includes('-->'));
      if (i < 0) continue;
      const m = lines[i].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!m) continue;
      const s = parseTime(m[1]), e = parseTime(m[2]);
      if (s == null || e == null) continue;
      const t = cleanTxt(lines.slice(i + 1).join('\n'));
      if (t) out.push({ s, e, t });
    }
    return out;
  }
  const isThumbs = c => c.length > 0 && c.filter(x => /#xywh=|\.(jpe?g|png|webp|gif)(\?|$)/i.test(x.t)).length > c.length * 0.5;   // seek-preview sprites, not subtitles
  const A3 = { eng: 'en', sin: 'si', tam: 'ta', hin: 'hi', jpn: 'ja', kor: 'ko', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ara: 'ar', chi: 'zh', zho: 'zh', rus: 'ru', ita: 'it', por: 'pt' };
  function normLang(x) { const b = String(x || '').toLowerCase().trim().split(/[-_]/)[0]; return A3[b] || (b.length === 2 ? b : ''); }
  function langFromText(t) {
    const s = String(t || '').slice(0, 800);
    if (/[\u0D80-\u0DFF]/.test(s)) return 'si';
    if (/[\u0B80-\u0BFF]/.test(s)) return 'ta';
    if (/[\u0900-\u097F]/.test(s)) return 'hi';
    if (/[\u3040-\u30FF]/.test(s)) return 'ja';
    if (/[\uAC00-\uD7AF]/.test(s)) return 'ko';
    if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
    if (/[\u0600-\u06FF]/.test(s)) return 'ar';
    if (/[\u0400-\u04FF]/.test(s)) return 'ru';
    return '';
  }
  function langFromUrl(u) {
    const m = String(u).match(/[._\-\/=](en|eng|si|sin|ta|tam|hi|hin|ja|jpn|jp|ko|kor|es|spa|fr|fre|fra|de|ger|deu|ar|ara|zh|chi|zho|ru|rus|it|ita|pt|por)(?=[._\-\/&]|$)/i);
    if (!m) return '';
    const k = m[1].toLowerCase();
    return k === 'jp' ? 'ja' : normLang(k);
  }
  // </pure-helpers>

  const dlog = [];                                     // small debug log, shown by the popup's "Diagnose" button
  function dl(s) { dlog.push(new Date().toTimeString().slice(0, 8) + ' ' + s); if (dlog.length > 40) dlog.shift(); }
  const sniffed = [];                                  // subtitle files seen by hook.js: {url, text}
  const parsedCache = {}, failedAt = {};
  const sub = { on: false, key: '', score: 0, lang: '', same: false, cues: [], seen: new Set(), active: 0, backoff: 0, timer: null, watch: null, restore: [] };
  let subTarget = 'si', subSource = '', subRun = 0, subToastAt = 0;

  window.addEventListener('message', e => {
    const m = e.data;
    if (e.source !== window || !m || m.__asSub !== 1) return;
    if (!sniffed.some(f => f.url === m.url)) { sniffed.push({ url: m.url, text: m.text }); if (sniffed.length > 20) sniffed.shift(); }
  });
  window.postMessage({ __asCmd: 'subs-replay' }, '*');

  async function fetchParsed(url) {
    if (parsedCache[url]) return parsedCache[url];
    if (failedAt[url] && Date.now() - failedAt[url] < 15000) return [];
    try {
      const r = await chrome.runtime.sendMessage({ target: 'background', type: 'fetch-text', url });
      if (r && r.ok) { const c = parseSubs(r.text); if (c.length && !isThumbs(c)) { parsedCache[url] = c; return c; } }
    } catch (e) {}
    failedAt[url] = Date.now();
    return [];
  }

  async function collectSources(v) {
    const out = [];
    // 1) the browser's text tracks: <track> elements, HLS/DASH in-band subtitles, tracks added by the player
    Array.from(v.textTracks || []).forEach((tt, i) => {
      if (tt.kind !== 'subtitles' && tt.kind !== 'captions') return;
      const showing = tt.mode === 'showing';
      if (tt.mode === 'disabled') { try { tt.mode = 'hidden'; sub.restore.push([tt, 'disabled']); } catch (e) {} }   // hidden = cues get loaded, nothing drawn
      const cues = tt.cues ? Array.from(tt.cues).map(c => ({ s: c.startTime, e: c.endTime, t: cleanTxt(c.text) })).filter(c => c.t) : [];
      out.push({ key: 'tt:' + i + ':' + (tt.label || '') + ':' + (tt.language || ''), lang: normLang(tt.language) || normLang(tt.label), cues, showing, tt });
    });
    // 2) <track src> whose cues the browser could not load (cross-origin without CORS) -> fetch through the extension
    for (const el of Array.from(v.querySelectorAll('track'))) {
      const k = el.kind || 'subtitles';
      if ((k !== 'subtitles' && k !== 'captions') || !el.src) continue;
      if (el.track && el.track.cues && el.track.cues.length) continue;
      const cues = await fetchParsed(el.src);
      if (cues.length) out.push({ key: 'el:' + el.src, lang: normLang(el.srclang) || normLang(el.label) || langFromText(cues.slice(0, 20).map(c => c.t).join(' ')) || langFromUrl(el.src), cues, showing: !!el.default });
    }
    // 3) subtitle files the page's player downloaded (seen by hook.js)
    for (const f of sniffed) {
      const cues = parsedCache[f.url] || (parsedCache[f.url] = parseSubs(f.text));
      if (cues.length < 5 || isThumbs(cues)) continue;
      out.push({ key: 'sn:' + f.url, lang: langFromText(cues.slice(0, 20).map(c => c.t).join(' ')) || langFromUrl(f.url), cues, showing: false });
    }
    return out;
  }

  function scoreSrc(s) {
    let sc = 20;
    if (s.lang) sc = s.lang === subTarget ? 100 : (s.lang === subSource ? 80 : (s.lang === 'en' ? 60 : 40));
    if (s.showing) sc += 10;
    return sc;
  }
  function pickBest(srcs) {
    let best = null, bs = -1;
    for (const s of srcs) { if (!s.cues.length) continue; const sc = scoreSrc(s); if (sc > bs) { best = s; bs = sc; } }
    return best;
  }

  function ingest(list) {
    let added = 0;
    for (const c of list) {
      const k = Math.round(c.s * 100) + '|' + c.t;
      if (sub.seen.has(k)) continue;
      sub.seen.add(k);
      sub.cues.push({ s: c.s, e: Math.max(c.e, c.s + 1), x: c.t, o: sub.same ? '' : c.t, l: sub.same ? '' : sub.lang, t: sub.same ? c.t : '', done: sub.same, busy: false, tries: 0 });
      added++;
    }
    if (added) sub.cues.sort((a, b) => a.s - b.s);
    return added;
  }

  function activateSub(src) {
    stopMse(); stopVideoCapture();                     // audio transcription is not needed any more
    dl('USING subtitles: ' + src.key.slice(0, 80) + ' lang=' + (src.lang || '?') + ' cues=' + src.cues.length + (src.lang === subTarget ? ' (same language, no translation)' : ''));
    sub.on = true; mode = 'sub'; modeNote = '';
    sub.key = src.key; sub.score = scoreSrc(src); sub.lang = src.lang;
    sub.same = !!src.lang && src.lang === subTarget;   // already in the wanted language -> no translation
    sub.seen = new Set(); sub.cues = []; cues = sub.cues;
    ingest(src.cues);
    if (src.tt && src.tt.mode === 'showing') { try { src.tt.mode = 'hidden'; sub.restore.push([src.tt, 'showing']); } catch (e) {} }   // avoid double subtitles
    chrome.runtime.sendMessage({ target: 'background', type: 'sub-active' }).catch(() => {});
    if (!sub.timer) sub.timer = setInterval(refreshSub, 2500);
    pumpSub();
  }

  function bumpFail(batch) {
    batch.forEach(c => { c.busy = false; c.tries++; if (c.tries > 5) { c.t = c.x; c.done = true; } });
    sub.backoff = Math.min(sub.backoff + 1, 6);
  }

  function pumpSub() {
    if (!sub.on || sub.same || sub.active >= 1) return;
    const v = findVideo(), now = v ? v.currentTime : 0;
    let i = sub.cues.findIndex(c => !c.done && !c.busy && c.e >= now - 2);       // nearest upcoming lines first
    if (i < 0) i = sub.cues.findIndex(c => !c.done && !c.busy);
    if (i < 0) return;
    const batch = [];
    for (let j = i; j < sub.cues.length && batch.length < 20; j++) { const c = sub.cues[j]; if (!c.done && !c.busy) batch.push(c); }
    batch.forEach(c => { c.busy = true; });
    const ctx = sub.cues.slice(Math.max(0, i - 3), i).map(c => c.t || c.x);
    sub.active++;
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'translate-cues', lines: batch.map(c => c.x), ctx })
      .then(r => {
        if (r && r.ok && Array.isArray(r.out) && r.out.length === batch.length) {
          batch.forEach((c, k) => { c.t = r.out[k]; c.done = true; c.busy = false; });
          sub.backoff = 0;
        } else {
          dl('translate failed: ' + ((r && r.error) || 'no response from offscreen'));
          bumpFail(batch);
          if (r && r.error && !r.retry && Date.now() - subToastAt > 30000) { subToastAt = Date.now(); toast(r.error); }
        }
      })
      .catch(e => { dl('translate send error: ' + ((e && e.message) || e)); bumpFail(batch); })
      .finally(() => { sub.active--; setTimeout(pumpSub, sub.backoff ? 4000 * sub.backoff : 150); });
  }

  async function refreshSub() {                        // live/HLS tracks keep growing; a better track may also appear
    if (!sub.on) return;
    const v = findVideo(); if (!v) return;
    let srcs; try { srcs = await collectSources(v); } catch (e) { return; }
    const best = pickBest(srcs);
    if (best && best.key !== sub.key && scoreSrc(best) > sub.score + 15) { activateSub(best); return; }
    const cur = srcs.find(s => s.key === sub.key);
    if (cur && ingest(cur.cues)) pumpSub();
  }

  async function trySubs(ms, run) {
    const v = findVideo(); if (!v) return false;
    const st = await new Promise(r => chrome.storage.local.get(['target', 'source'], r));
    subTarget = st.target || 'si'; subSource = st.source || '';
    window.postMessage({ __asCmd: 'subs-replay' }, '*');
    const end = Date.now() + ms;
    let lastSum = '';
    do {
      await new Promise(r => setTimeout(r, 600));
      if (run !== subRun) return false;
      const srcs = await collectSources(findVideo() || v);
      const sum = srcs.map(s => s.key.split(':')[0] + '/' + (s.lang || '?') + '/' + s.cues.length + 'cues').join(', ') || 'none';
      if (sum !== lastSum) { lastSum = sum; dl('subtitle sources: ' + sum); }
      const best = pickBest(srcs);
      if (run !== subRun) return false;
      if (best) { activateSub(best); return true; }
    } while (Date.now() < end);
    return false;
  }

  function startSubWatch(run) {                        // no subtitles yet: keep checking (the user may switch CC on later)
    clearInterval(sub.watch);
    sub.watch = setInterval(async () => {
      if (run !== subRun || sub.on) { clearInterval(sub.watch); sub.watch = null; return; }
      const v = findVideo(); if (!v) return;
      try {
        const best = pickBest(await collectSources(v));
        if (best && run === subRun && !sub.on) { clearInterval(sub.watch); sub.watch = null; activateSub(best); }
      } catch (e) {}
    }, 4000);
  }

  async function startWithSubs(useSubs, fallback) {
    if (!findVideo()) return;                          // this frame has no main video
    dl('start, useSubs=' + useSubs);
    stopSub();
    const run = ++subRun;
    if (useSubs !== false) {
      mode = 'probe';
      const ok = await trySubs(4500, run);
      if (run !== subRun) return;
      if (ok) return;
      mode = '';
    }
    dl('no subtitles found -> audio transcription');
    if (fallback) fallback();                          // no subtitles found -> transcribe the audio
    if (useSubs !== false) startSubWatch(run);
  }

  function stopSub() {
    subRun++;
    clearInterval(sub.timer); sub.timer = null;
    clearInterval(sub.watch); sub.watch = null;
    sub.on = false; sub.cues = []; sub.seen = new Set(); sub.key = '';
    for (const [tt, m] of sub.restore) { try { tt.mode = m; } catch (e) {} }
    sub.restore = [];
  }

  // ---- Fallback capture: record audio straight from the <video> element ----
  const frameKey = Math.random().toString(36).slice(2, 7);
  let vcRunning = false, vcN = 0, vcStream = null;

  function startVideoCapture(chunkSec) {
    const v = findVideo();
    if (!v) return;                                   // this frame has no main video
    stopVideoCapture();
    mode = 'live';
    const cap = v.captureStream || v.mozCaptureStream;
    if (!cap) { toast('This video does not allow captureStream'); return; }
    const full = cap.call(v);
    const tracks = full.getAudioTracks();
    if (!tracks.length) { toast('No audio track on the video (DRM / not playing yet?)'); return; }
    vcStream = new MediaStream(tracks);
    vcRunning = true;
    const loop = () => {
      if (!vcRunning) return;
      const id = frameKey + '-' + (++vcN);
      starts[id] = v.currentTime;
      const chunks = [];
      const rec = new MediaRecorder(vcStream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 });
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        const blob = new Blob(chunks, { type: 'audio/webm' });
        if (blob.size < 3000) return;
        const fr = new FileReader();
        fr.onload = () => chrome.runtime.sendMessage({ target: 'offscreen', type: 'audio-chunk', id, b64: String(fr.result).split(',')[1] }).catch(() => {});
        fr.readAsDataURL(blob);
      };
      rec.start();
      setTimeout(() => { if (vcRunning) loop(); if (rec.state !== 'inactive') rec.stop(); }, chunkSec * 1000);
    };
    loop();
  }

  function stopVideoCapture() { vcRunning = false; vcStream = null; stopGhost(); }

  // ---- Ghost look-ahead: hidden copy of the video that plays ahead of the main one ----
  // For direct video files (no MSE). The ghost plays `lead` seconds in front of the visible video,
  // its audio is transcribed, so the subtitles are ready before the main video reaches them.
  let ghost = null, ghostAC = null, ghostTimer = null, ghostEpoch = 0;

  function stopGhost() {
    clearInterval(ghostTimer); ghostTimer = null;
    ghostEpoch++;
    if (ghost) { try { ghost.pause(); ghost.removeAttribute('src'); ghost.load(); ghost.remove(); } catch (e) {} ghost = null; }
    if (ghostAC) { ghostAC.close().catch(() => {}); ghostAC = null; }
  }

  function startGhostCapture(chunkSec, lead) {
    const v = findVideo();
    if (!v || !v.currentSrc || /^blob:/.test(v.currentSrc)) return false;
    stopVideoCapture();
    mode = 'live'; modeNote = 'ghost look-ahead';

    const g = document.createElement('video');
    g.src = v.currentSrc;
    g.preload = 'auto';
    g.playbackRate = 1;
    g.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.documentElement.appendChild(g);
    ghost = g;

    const resync = () => { ghostEpoch++; try { g.currentTime = v.currentTime + lead; } catch (e) {} };

    g.addEventListener('error', () => {            // ghost could not load -> normal live mode
      if (ghost !== g) return;
      stopGhost();
      modeNote = 'ghost failed, live mode';
      startVideoCapture(4);
    }, { once: true });

    g.addEventListener('loadedmetadata', () => {
      if (ghost !== g) return;
      resync();
      try {
        // ghost audio goes into a MediaStream only (never to the speakers)
        ghostAC = new AudioContext();
        const dest = ghostAC.createMediaStreamDestination();
        ghostAC.createMediaElementSource(g).connect(dest);
        ghostAC.resume().catch(() => {});
        vcStream = dest.stream;
      } catch (e) { stopGhost(); modeNote = 'ghost audio failed'; startVideoCapture(4); return; }
      vcRunning = true;
      g.play().catch(() => {});
      loop();
    }, { once: true });

    const loop = () => {
      if (!vcRunning || ghost !== g) return;
      const epoch = ghostEpoch;
      const id = frameKey + '-' + (++vcN);
      starts[id] = g.currentTime;                  // cue time base = GHOST time (ahead of main video)
      const chunks = [];
      const rec = new MediaRecorder(vcStream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 });
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        if (epoch !== ghostEpoch) { delete starts[id]; return; }   // ghost was re-synced (seek) -> timing invalid
        const blob = new Blob(chunks, { type: 'audio/webm' });
        if (blob.size < 3000) { delete starts[id]; return; }
        const fr = new FileReader();
        fr.onload = () => chrome.runtime.sendMessage({ target: 'offscreen', type: 'audio-chunk', id, b64: String(fr.result).split(',')[1] }).catch(() => {});
        fr.readAsDataURL(blob);
      };
      rec.start();
      setTimeout(() => { if (vcRunning && ghost === g) loop(); if (rec.state !== 'inactive') rec.stop(); }, chunkSec * 1000);
    };

    // keep the ghost about `lead` seconds ahead of the main video
    ghostTimer = setInterval(() => {
      const cur = findVideo();
      if (!cur || ghost !== g || g.readyState < 1) return;
      const gap = g.currentTime - cur.currentTime;
      if (gap < 3 || gap > lead + 60) { resync(); return; }                    // user seeked
      if (cur.paused || gap > lead + 15) { if (!g.paused) g.pause(); }         // don't run too far ahead
      else if (g.paused) g.play().catch(() => {});
    }, 1000);
    return true;
  }

  // ---- Look-ahead capture: audio the player has already downloaded (tapped by hook.js) ----
  // Players buffer well ahead of playback, so subtitles are ready BEFORE the video reaches the line.
  const mse = { on: false, inits: {}, groups: {}, queue: [], active: 0, gotSeg: false, done: [], n: 0, timer: null, fb: null };
  const TARGET = 10;                                   // seconds of audio per transcription request

  window.addEventListener('message', e => {
    const m = e.data;
    if (e.source !== window || !m || m.__as !== 1 || !mse.on) return;
    if (m.type === 'init') mse.inits[m.sbId + ':' + m.seq] = m.data;
    else if (m.type === 'seg') { mse.gotSeg = true; addSeg(m); }
  });

  function addSeg(m) {
    const initBuf = m.selfInit ? null : mse.inits[m.sbId + ':' + m.seq];
    if (!m.selfInit && !initBuf) return;               // can't decode without its init segment
    let g = mse.groups[m.sbId];
    if (g && (g.seq !== m.seq || m.selfInit || m.start < g.start - 0.1 || Math.abs(m.start - g.end) > 0.5)) { flushGroup(m.sbId); g = null; }
    if (!g) g = mse.groups[m.sbId] = { sbId: m.sbId, seq: m.seq, init: initBuf, parts: [], start: m.start, end: m.start, mime: m.mime, last: 0 };
    g.parts.push(m.data); g.end = Math.max(g.end, m.end); g.last = Date.now();
    if (g.end - g.start >= TARGET) flushGroup(m.sbId);
  }

  function flushGroup(sbId) {
    const g = mse.groups[sbId]; delete mse.groups[sbId];
    if (!g || g.end - g.start < 1.5) return;
    const len = g.end - g.start;
    if (mse.done.some(([s, e]) => Math.min(e, g.end) - Math.max(s, g.start) > len * 0.7)) return;   // already transcribed
    mse.done.push([g.start, g.end]); if (mse.done.length > 600) mse.done.shift();
    const type = /webm/i.test(g.mime) ? 'audio/webm' : 'audio/mp4';
    mse.queue.push({ start: g.start, end: g.end, blob: new Blob(g.init ? [g.init, ...g.parts] : g.parts, { type }), tries: 0 });
    pump();
  }

  function pump() {
    while (mse.on && mse.active < 2 && mse.queue.length) {
      const v = findVideo(), now = v ? v.currentTime : 0;
      mse.queue.sort((a, b) => a.start - b.start);
      const idx = mse.queue.findIndex(j => j.end >= now - 1);          // nearest upcoming first
      let job;
      if (idx >= 0) job = mse.queue.splice(idx, 1)[0];
      else { job = mse.queue.pop(); mse.queue.length = 0; }            // everything is behind the playhead
      mse.active++;
      sendJob(job).finally(() => { mse.active--; pump(); });
    }
  }

  async function sendJob(job) {
    const id = 'mse-' + (++mse.n);
    starts[id] = job.start;
    const b64 = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.readAsDataURL(job.blob); });
    let r = null;
    try { r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'audio-chunk', id, b64, mime: job.blob.type }); } catch (e) {}
    if (r && r.retry && job.tries < 4) {                                // rate-limited: try again a bit later
      job.tries++;
      setTimeout(() => { if (mse.on) { mse.queue.push(job); pump(); } }, 6000 * job.tries);
    }
  }

  function startMse() {
    if (!findVideo()) return;                          // this frame has no main video
    stopMse();
    mode = 'mse';
    Object.assign(mse, { on: true, gotSeg: false, done: [], queue: [], groups: {}, inits: {} });
    window.postMessage({ __asCmd: 'enable' }, '*');    // hook.js replays what it already saw, then streams new segments
    mse.timer = setInterval(() => {                    // flush groups that stopped growing (end of the buffered range)
      const now = Date.now();
      for (const k of Object.keys(mse.groups)) if (now - mse.groups[k].last > 2500) flushGroup(k);
    }, 1000);
    mse.fb = setTimeout(() => {
      if (mse.on && !mse.gotSeg) {
        stopMse();
        const src = (findVideo() || {}).currentSrc || '';
        if (/^blob:/.test(src)) { modeNote = 'MSE audio not readable'; startVideoCapture(4); }
        else if (!startGhostCapture(8, 25)) { modeNote = 'direct video file, no MSE'; startVideoCapture(4); }   // direct file -> ghost look-ahead
      }
    }, 7000);
  }

  function stopMse() {
    mse.on = false; clearInterval(mse.timer); clearTimeout(mse.fb);
    mse.queue = []; mse.groups = {};
    window.postMessage({ __asCmd: 'disable' }, '*');
  }
})();
