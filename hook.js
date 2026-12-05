// Runs inside the PAGE (MAIN world) at document_start.
// Taps the audio data that the site's player appends through Media Source Extensions (HLS.js, DASH, etc.).
// Players download 30-120s AHEAD of playback, so we can transcribe the future and show perfectly synced subtitles.
(() => {
  if (window.__asHook) return;
  window.__asHook = true;
  const MS = window.MediaSource, SB = window.SourceBuffer;
  if (!MS || !SB || !MS.prototype.addSourceBuffer) return;

  const AUDIO_CODEC = /(mp4a|opus|vorbis|ac-3|ec-3|flac|mp3)/i;
  const isAudioMime = m => /^audio\//i.test(m) || (/^video\//i.test(m) && AUDIO_CODEC.test(m));
  const RING_MAX = 40e6;                 // keep at most ~40 MB of recent segments
  const ring = [], initMsgs = [], initSeq = {};
  let ringBytes = 0, enabled = false, sbCounter = 0;

  const rangesOf = sb => {
    const out = [];
    try { const b = sb.buffered; for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]); } catch (e) {}
    return out;
  };

  function subtract(s, e, prev) {        // [s,e] minus already-buffered ranges
    let segs = [[s, e]];
    for (const [ps, pe] of prev) {
      const next = [];
      for (const [a, b] of segs) {
        if (pe <= a || ps >= b) { next.push([a, b]); continue; }
        if (ps > a) next.push([a, ps]);
        if (pe < b) next.push([pe, b]);
      }
      segs = next;
    }
    return segs.filter(([a, b]) => b - a > 0.05);
  }

  function newCoverage(prev, cur) {      // which time range did this append add?
    let best = null;
    for (const [s, e] of cur) for (const g of subtract(s, e, prev)) if (!best || g[1] - g[0] > best[1] - best[0]) best = g;
    return best;
  }

  function initSig(u8) {
    if (u8.length < 8) return null;
    if (u8[0] === 0x1A && u8[1] === 0x45 && u8[2] === 0xDF && u8[3] === 0xA3) return 'webm';
    const t = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
    return (t === 'ftyp' || t === 'moov') ? 'mp4' : null;
  }

  function post(msg) {
    const c = Object.assign({ __as: 1 }, msg, { data: msg.data.slice(0) });
    try { window.postMessage(c, '*', [c.data]); } catch (e) {}
  }

  function emit(msg) {
    ring.push(msg); ringBytes += msg.data.byteLength;
    while (ringBytes > RING_MAX && ring.length > 1) ringBytes -= ring.shift().data.byteLength;
    if (enabled) post(msg);
  }

  function handle(sb, buf, prev) {
    const cov = newCoverage(prev, rangesOf(sb));
    const sig = initSig(new Uint8Array(buf));
    const id = sb.__asId, mime = sb.__asMime;
    if (sig) {
      const seq = (initSeq[id] = (initSeq[id] || 0) + 1);
      if (!cov) {                         // pure init segment
        const im = { type: 'init', sbId: id, seq, mime, data: buf };
        initMsgs.push(im); if (initMsgs.length > 30) initMsgs.shift();
        if (enabled) post(im);
        return;
      }
      emit({ type: 'seg', sbId: id, seq, selfInit: true, mime, data: buf, start: cov[0], end: cov[1] });
      return;
    }
    if (!cov) return;
    emit({ type: 'seg', sbId: id, seq: initSeq[id] || 0, selfInit: false, mime, data: buf, start: cov[0], end: cov[1] });
  }

  const origAdd = MS.prototype.addSourceBuffer;
  MS.prototype.addSourceBuffer = function (mime) {
    const sb = origAdd.apply(this, arguments);
    try { sb.__asMime = String(mime); sb.__asAudio = isAudioMime(sb.__asMime); sb.__asId = 'sb' + (++sbCounter); } catch (e) {}
    return sb;
  };

  const origAppend = SB.prototype.appendBuffer;
  SB.prototype.appendBuffer = function (data) {
    const sb = this;
    let onEnd = null, onErr = null;
    if (sb.__asAudio) {
      try {
        const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const copy = u8.slice().buffer;
        const prev = rangesOf(sb);
        const clean = () => { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onErr); };
        onEnd = () => { clean(); try { handle(sb, copy, prev); } catch (e) {} };
        onErr = clean;
        sb.addEventListener('updateend', onEnd);
        sb.addEventListener('error', onErr);
      } catch (e) { onEnd = onErr = null; }
    }
    try { return origAppend.apply(this, arguments); }
    catch (e) {
      if (onEnd) { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onErr); }
      throw e;
    }
  };

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || !e.data.__asCmd) return;
    if (e.data.__asCmd === 'enable') { enabled = true; initMsgs.forEach(post); ring.forEach(post); }
    else if (e.data.__asCmd === 'disable') enabled = false;
  });
})();

// ---- Subtitle-file sniffer: remembers .vtt / .srt files the player downloads (works without MSE too) ----
(() => {
  if (window.__asSubHook) return;
  window.__asSubHook = true;
  const SUB_URL = /\.(vtt|srt)(\?|#|$)/i;
  const SUB_CT = /text\/vtt|subrip/i;
  const files = [];
  function offer(url, text) {
    try {
      if (!text || text.length < 40 || text.length > 3e6) return;
      const vtt = /^\uFEFF?WEBVTT/.test(text);
      const srt = /\d+:\d\d[.,]\d{1,3}\s*-->/.test(text.slice(0, 3000));
      if (!vtt && !srt) return;
      url = String(url);
      if (files.some(f => f.url === url)) return;
      const m = { __asSub: 1, url, text };
      files.push(m); if (files.length > 20) files.shift();
      window.postMessage(m, '*');
    } catch (e) {}
  }
  if (typeof window.fetch === 'function') {
    const of = window.fetch;
    window.fetch = function () {
      const p = of.apply(this, arguments);
      try {
        const a0 = arguments[0];
        const url = typeof a0 === 'string' ? a0 : (a0 && a0.url) || '';
        p.then(r => {
          const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
          if (SUB_URL.test(url) || SUB_CT.test(ct)) return r.clone().text().then(t => offer(r.url || url, t));
        }).catch(() => {});
      } catch (e) {}
      return p;
    };
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { try { this.__asUrl = String(u); } catch (e) {} return xo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener('load', () => {
          try {
            const url = this.__asUrl || '';
            const ct = this.getResponseHeader('content-type') || '';
            if (!SUB_URL.test(url) && !SUB_CT.test(ct)) return;
            const rt = this.responseType;
            let text = null;
            if (rt === '' || rt === 'text') text = this.responseText;
            else if (rt === 'arraybuffer') text = new TextDecoder('utf-8').decode(this.response);
            offer(this.responseURL || url, text);
          } catch (e) {}
        });
      } catch (e) {}
      return xs.apply(this, arguments);
    };
  }
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.__asCmd !== 'subs-replay') return;
    files.forEach(m => { try { window.postMessage(m, '*'); } catch (err) {} });
  });
})();
