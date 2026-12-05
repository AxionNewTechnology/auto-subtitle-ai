// Service worker: starts/stops capture and routes messages.
let activeTabId = null;

async function ensureOffscreen() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Capture audio to generate subtitles'
    });
  }
}

async function closeOffscreen() {
  try { if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument(); } catch (e) {}
}

async function startCapture(msg) {
  await closeOffscreen();                 // always start from a clean state
  await ensureOffscreen();
  const resp = await chrome.runtime.sendMessage({
    target: 'offscreen', type: 'start', method: msg.method,
    streamIds: msg.streamIds, tabId: msg.tabId, settings: msg.settings
  });
  if (!resp || !resp.ok) {
    await closeOffscreen();
    return { ok: false, error: (resp && resp.error) || 'Offscreen did not respond' };
  }
  activeTabId = msg.tabId;
  const useSubs = !(msg.settings && msg.settings.useSubs === false);
  if (msg.method === 'video') {
    chrome.tabs.sendMessage(msg.tabId, { type: 'video-capture-start', chunkSec: (msg.settings && msg.settings.chunkSec) || 8, useSubs }).catch(() => {});
  } else if (msg.method === 'mse') {
    chrome.tabs.sendMessage(msg.tabId, { type: 'mse-start', useSubs }).catch(() => {});
  } else if (useSubs) {
    chrome.tabs.sendMessage(msg.tabId, { type: 'subs-probe', useSubs }).catch(() => {});   // tab-audio method: still look for existing subtitles
  }
  chrome.action.setBadgeText({ text: 'ON', tabId: msg.tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
  return { ok: true };
}

async function stopCapture() {
  if (activeTabId != null) {
    chrome.action.setBadgeText({ text: '', tabId: activeTabId });
    chrome.tabs.sendMessage(activeTabId, { type: 'video-capture-stop' }).catch(() => {});
    chrome.tabs.sendMessage(activeTabId, { type: 'clear' }).catch(() => {});
  }
  try { await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }); } catch (e) {}
  activeTabId = null;
  await closeOffscreen();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'background') return;
  (async () => {
    try {
      if (msg.type === 'start') sendResponse(await startCapture(msg));
      else if (msg.type === 'stop') { await stopCapture(); sendResponse({ ok: true }); }
      else if (msg.type === 'status-query') sendResponse({ running: activeTabId != null, tabId: activeTabId });
      else if (msg.type === 'sub-active') {            // the video has its own subtitles -> audio transcription not needed
        try { await chrome.runtime.sendMessage({ target: 'offscreen', type: 'halt-audio' }); } catch (e) {}
        sendResponse({ ok: true });
      }
      else if (msg.type === 'fetch-text') {            // content script cannot fetch cross-origin subtitle files itself
        try {
          const r = await fetch(msg.url, { credentials: 'include' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          sendResponse({ ok: true, text: await r.text() });
        } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      }
      else if (msg.type === 'chunk-start') chrome.tabs.sendMessage(msg.tabId, { type: 'chunk-start', id: msg.id }).catch(() => {});
      else if (msg.type === 'cues') chrome.tabs.sendMessage(msg.tabId, { type: 'cues', id: msg.id, cues: msg.cues }).catch(() => {});
      else if (msg.type === 'error') chrome.tabs.sendMessage(msg.tabId, { type: 'toast', text: msg.text }).catch(() => {});
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(id => { if (id === activeTabId) stopCapture(); });
