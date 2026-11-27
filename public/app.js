// Canonizer client. Plain JS, no build step.
const $ = s => document.querySelector(s);
const MAX_SECONDS = 180; // 3 minutes per recording
const state = { me: localStorage.getItem('canon.me') || '', clips: [], users: [], online: new Set(), seen: new Set(JSON.parse(localStorage.getItem('canon.seen') || '[]')) };

// ---------- views ----------
function show(id) { document.querySelectorAll('.view').forEach(v => v.hidden = v.id !== id); }
function toast(text, action, fn) {
  const t = $('#toast'); t.innerHTML = ''; const s = document.createElement('span'); s.textContent = text; t.append(s);
  if (action) { const b = document.createElement('button'); b.textContent = action; b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => t.hidden = true, action ? 12000 : text.length > 40 ? 8000 : 3000);
}
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };

// ---------- audio engine ----------
const audio = { ctx: null, node: null, stream: null, rec: null, listeners: [] };
async function ensureAudio(headphones = true) {
  if (!audio.ctx) {
    audio.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    await audio.ctx.audioWorklet.addModule('capture-worklet.js');
  }
  if (audio.ctx.state === 'suspended') await audio.ctx.resume();
  if (!audio.stream || audio.headphones !== headphones) {
    if (audio.stream) audio.stream.getTracks().forEach(t => t.stop());
    if (audio.src) audio.src.disconnect();
    // Echo cancellation off with headphones sounds much better; on with speakers keeps the original out of your take.
    audio.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: !headphones, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    audio.headphones = headphones;
    audio.src = audio.ctx.createMediaStreamSource(audio.stream);
    if (!audio.node) {
      audio.node = new AudioWorkletNode(audio.ctx, 'capture');
      const mute = audio.ctx.createGain(); mute.gain.value = 0;
      audio.node.connect(mute).connect(audio.ctx.destination);
      audio.node.port.onmessage = e => {
        const { frame, level, data } = e.data;
        audio.listeners.forEach(f => f(level));
        if (data && audio.rec) audio.rec.blocks.push({ frame, data });
      };
    }
    audio.src.connect(audio.node);
  }
  return audio.ctx;
}
function startCapture() { audio.rec = { blocks: [] }; audio.node.port.postMessage(true); }
// Returns the samples captured from `fromTime` (AudioContext seconds) onward.
function stopCapture(fromTime) {
  audio.node.port.postMessage(false);
  const rec = audio.rec; audio.rec = null;
  const sr = audio.ctx.sampleRate, start = Math.round(fromTime * sr);
  const total = rec.blocks.reduce((n, b) => n + b.data.length, 0);
  const out = new Float32Array(total); let len = 0;
  for (const b of rec.blocks) for (let i = 0; i < b.data.length; i++) if (b.frame + i >= start) out[len++] = b.data[i];
  return out.subarray(0, len);
}
// Round-trip latency estimate: what you hear is late by output latency, and what the mic hears reaches us late by input latency.
function latencyEstimate() {
  const c = audio.ctx, track = audio.stream.getAudioTracks()[0];
  const input = (track.getSettings && track.getSettings().latency) || 0.01;
  return (c.outputLatency || 0) + (c.baseLatency || 0) + input;
}
function meter(canvas) {
  const g = canvas.getContext('2d'); let lvl = 0;
  const f = l => { const db = l > 0 ? 20 * Math.log10(l) : -100; lvl = Math.max(Math.max(0, (db + 60) / 60), lvl * 0.85); g.clearRect(0, 0, 240, 24); g.fillStyle = '#352c4a'; g.fillRect(0, 9, 240, 6); g.fillStyle = lvl > 0.9 ? '#ff5c5c' : '#ff8a5c'; g.fillRect(0, 9, Math.min(1, lvl) * 240, 6); };
  audio.listeners.push(f); return () => audio.listeners = audio.listeners.filter(x => x !== f);
}
function mix(orig, voice, shiftSamples, gOrig, gNew) {
  const len = Math.max(orig.length, voice.length - shiftSamples);
  const out = new Float32Array(Math.max(len, 1)); let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const j = i + shiftSamples;
    const v = (orig[i] || 0) * gOrig + (j >= 0 && j < voice.length ? voice[j] : 0) * gNew;
    out[i] = v; if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  if (peak > 0.98) { const k = 0.98 / peak; for (let i = 0; i < out.length; i++) out[i] *= k; }
  return out;
}
// Phones record quietly with auto-gain off, so bring every take up to a healthy level.
function normalize(samples, target = 0.9, maxGain = 20) {
  let peak = 0; for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
  const g = peak > 0 ? Math.min(maxGain, target / peak) : 1;
  if (g > 1.05) for (let i = 0; i < samples.length; i++) samples[i] *= g;
  return samples;
}
// Halve upload size: 24 kHz is plenty for voices (phones record at 48 kHz).
const UPLOAD_RATE = 24000;
function downsample(samples, from, to = UPLOAD_RATE) {
  if (from <= to) return { samples, rate: from };
  const ratio = from / to, out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) { // average the source samples each output sample covers (simple low-pass)
    const a = Math.floor(i * ratio), b = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = a; j < b; j++) sum += samples[j]; out[i] = sum / Math.max(1, b - a);
  }
  return { samples: out, rate: to };
}
function encodeWav(samples, sr) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const s = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}
let player = null;
function play(samples, onEnd) {
  stopPlay();
  const c = audio.ctx, b = c.createBuffer(1, samples.length, c.sampleRate); b.copyToChannel(samples, 0);
  const s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.onended = () => { if (player === s) player = null; onEnd && onEnd(); };
  s.start(); player = s; return s;
}
function stopPlay() { if (player) { const p = player; player = null; p.onended = null; try { p.stop(); } catch {} } }
async function loadClip(id) {
  const ab = await (await fetch(`/api/clips/${id}/audio`)).arrayBuffer();
  const b = await audio.ctx.decodeAudioData(ab);
  return b.getChannelData(0).slice();
}

// ---------- server ----------
// Retries while the free server is waking up, and always turns failures into readable messages.
async function api(path, opts, tries = 4) {
  let r;
  try { r = await fetch(path, opts); }
  catch (e) { if (tries > 1) { await new Promise(ok => setTimeout(ok, 3000)); return api(path, opts, tries - 1); } throw new Error('No connection to the server (' + e.message + ')'); }
  if ([502, 503, 504].includes(r.status) && tries > 1) { await new Promise(ok => setTimeout(ok, 5000)); return api(path, opts, tries - 1); }
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { throw new Error(`Server answered ${r.status}: ${text.slice(0, 80)}`); }
  if (!r.ok) throw new Error(body.error || `Server error ${r.status}`);
  return body;
}
async function refresh() {
  [state.clips, state.users] = await Promise.all([api(`/api/clips?user=${encodeURIComponent(state.me)}`), api('/api/users')]);
  state.users.forEach(u => u.online ? state.online.add(u.name) : state.online.delete(u.name));
  renderLists();
}
function connectEvents() {
  const es = new EventSource(`/api/events?user=${encodeURIComponent(state.me)}`);
  // Every (re)connect may follow a server restart that wiped everything: re-register for push and reload lists.
  es.onopen = () => { if ('Notification' in window && Notification.permission === 'granted') subscribePush(); refresh().catch(() => {}); };
  es.addEventListener('clip', e => {
    const clip = JSON.parse(e.data);
    state.clips.unshift(clip); renderLists();
    const msg = clip.parent ? `${clip.from} sang on your canon` : `${clip.from} sent you a clip`;
    toast(msg, 'Sing on it', () => openDub(clip.id));
    notify(msg, clip);
  });
  es.addEventListener('presence', e => { state.online = new Set(JSON.parse(e.data).online); refreshUsers(); });
}
async function refreshUsers() { state.users = await api('/api/users'); renderContacts(); }

// ---------- notifications ----------
let swReg = null;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then(r => swReg = r).catch(() => {});
navigator.serviceWorker && navigator.serviceWorker.addEventListener('message', e => e.data && e.data.open && openDub(e.data.open));
const b64uToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
state.push = false;
async function subscribePush() {
  try {
    const reg = swReg || await navigator.serviceWorker.ready;
    if (!reg.pushManager) return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api('/api/push/key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) });
    }
    await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ user: state.me, subscription: sub.toJSON() }) });
    state.push = true;
  } catch (e) { console.warn('push subscribe failed', e); }
}
// Fallback when push isn't available: notify from the open (background) tab.
function notify(body, clip) {
  if (state.push || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  const opts = { body: 'Tap to sing on it now', tag: clip.id, icon: 'icon.svg', data: { clip: clip.id, url: `/?clip=${clip.id}` } };
  if (swReg) swReg.showNotification(body, opts); else new Notification(body, opts).onclick = () => { window.focus(); openDub(clip.id); };
}
function setupNotifButton() {
  const b = $('#notif-btn'), hint = $('#ios-hint');
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent), standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  hint.hidden = !(ios && !standalone && !('PushManager' in window));
  if (!('Notification' in window)) return b.hidden = true;
  if (Notification.permission === 'granted') { b.hidden = true; return subscribePush(); }
  b.hidden = Notification.permission === 'denied';
  b.onclick = async () => { if (await Notification.requestPermission() === 'granted') { b.hidden = true; subscribePush(); } };
}

// ---------- save to phone ----------
// Opens the iPhone share sheet with the audio file (Save to Files, GarageBand, Messages…), or downloads it on a computer.
const fileName = c => `Canonizer - ${(c.title || (c.voices || []).join(' + ') || 'clip').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w .,'()+-]/g, '').trim() || 'clip'}.wav`;
async function shareFile(btn, file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); btn.textContent = btn.dataset.label; return; }
    catch (e) {
      if (e.name === 'AbortError') { btn.textContent = btn.dataset.label; return; }
      // iPhone only opens the sheet straight after a tap: the file is ready now, so ask for one more tap.
      btn.textContent = 'Tap to save'; btn.onclick = () => shareFile(btn, file); return;
    }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000); btn.textContent = btn.dataset.label;
}
async function saveClip(btn, c) {
  btn.dataset.label = btn.dataset.label || btn.textContent; btn.textContent = '…';
  try {
    const r = await fetch(`/api/clips/${c.id}/audio`); if (!r.ok) throw new Error('This clip has expired');
    await shareFile(btn, new File([await r.blob()], fileName(c), { type: 'audio/wav' }));
  } catch (e) { btn.textContent = btn.dataset.label; toast('Could not save: ' + e.message); }
}

// ---------- lists ----------
function li(html) { const l = document.createElement('li'); l.innerHTML = html; return l; }
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function renderLists() {
  const inbox = $('#inbox'), sent = $('#sent'); inbox.innerHTML = sent.innerHTML = '';
  const mine = state.clips.filter(c => c.to === state.me), out = state.clips.filter(c => c.from === state.me);
  if (!mine.length) inbox.append(Object.assign(li('Nothing yet. When someone sends you a clip it shows up here.'), { className: 'empty' }));
  for (const c of mine) {
    const l = li(`<div class="grow"><b>${esc(c.title || (c.parent ? 'Canon' : 'Clip'))}</b> from ${esc(c.from)}<small>${c.voices.length} voice${c.voices.length > 1 ? 's' : ''}: ${esc(c.voices.join(', '))} · ${fmt(c.duration)} · ${ago(c.createdAt)}</small></div><button class="ghost save" title="Save to phone">⤓</button><button class="primary">Sing on it</button>`);
    if (!state.seen.has(c.id)) l.classList.add('new');
    l.querySelector('.primary').onclick = () => openDub(c.id);
    l.querySelector('.save').onclick = e => saveClip(e.currentTarget, c);
    inbox.append(l);
  }
  if (!out.length) sent.append(Object.assign(li('Record something and send it.'), { className: 'empty' }));
  for (const c of out) {
    const l = li(`<div class="grow"><b>${esc(c.title || (c.parent ? 'Canon' : 'Clip'))}</b> ${c.to ? 'to ' + esc(c.to) : 'shared as a link'}<small>${c.voices.length} voice${c.voices.length > 1 ? 's' : ''} · ${fmt(c.duration)} · ${ago(c.createdAt)}</small></div><button class="ghost save" title="Save to phone">⤓</button><button class="ghost play">▶</button>`);
    l.querySelector('.save').onclick = e => saveClip(e.currentTarget, c);
    l.querySelector('.play').onclick = async e => { await ensureAudio(); const b = e.target; if (player) { stopPlay(); b.textContent = '▶'; return; } b.textContent = '■'; play(await loadClip(c.id), () => b.textContent = '▶'); };
    sent.append(l);
  }
}

// ---------- record a new clip ----------
let recTimer = null;
$('#rec-btn').onclick = async () => {
  const btn = $('#rec-btn');
  if (btn.classList.contains('on')) return finishRecording();
  try { await ensureAudio(true); } catch (e) { return toast('Microphone blocked: ' + e.message); }
  stopPlay(); startCapture(); btn.classList.add('on');
  const t0 = audio.ctx.currentTime; btn.t0 = t0;
  recTimer = setInterval(() => { const s = audio.ctx.currentTime - t0; $('#rec-time').textContent = '● ' + fmt(s); if (s > MAX_SECONDS) finishRecording(); }, 200);
};
function finishRecording() {
  const btn = $('#rec-btn'); clearInterval(recTimer); btn.classList.remove('on'); $('#rec-time').textContent = 'Tap to record';
  const samples = normalize(stopCapture(btn.t0));
  if (samples.length < audio.ctx.sampleRate * 0.3) return toast('That was too short');
  openSend({ samples });
}

// ---------- send screen ----------
let pending = null; // { samples } or { orig, voice, parent }
function currentMix() {
  if (!pending.voice) return pending.samples;
  const sr = audio.ctx.sampleRate;
  const shift = Math.round((pending.latency + Number($('#nudge').value) / 1000) * sr);
  return mix(pending.orig, pending.voice, shift, $('#g-orig').value / 100, $('#g-new').value / 100);
}
function openSend(p) {
  pending = p; pending.to = p.parentClip ? p.parentClip.from : null;
  $('#mix-controls').hidden = !p.voice;
  $('#send-heading').textContent = p.voice ? `Your canon with ${p.parentClip.voices.join(', ')}` : 'Send your clip';
  $('#send-title').value = p.parentClip ? p.parentClip.title || '' : '';
  $('#nudge').value = 0; $('#nudge-val').textContent = '0 ms';
  $('#link-ready').hidden = true; $('#send-link').hidden = false; $('#send-link').disabled = false;
  updateDur(); renderContacts(); show('v-send'); refreshUsers();
}
function updateDur() { $('#send-dur').textContent = fmt(currentMix().length / audio.ctx.sampleRate); }
function renderContacts() {
  if (!pending) return;
  const ul = $('#contacts'); ul.innerHTML = '';
  const others = state.users.filter(u => u.name !== state.me);
  if (!others.length) ul.append(Object.assign(li('No one else has joined yet. Use Send as link below to invite someone.'), { className: 'empty' }));
  for (const u of others) {
    const l = li(`<span class="dot ${state.online.has(u.name) ? 'on' : ''}"></span><div class="grow">${esc(u.name)}</div>`);
    if (pending.to === u.name) l.classList.add('sel');
    l.onclick = () => { pending.to = u.name; renderContacts(); };
    ul.append(l);
  }
  $('#send-go').disabled = !pending.to;
  $('#send-go').textContent = pending.to ? `Send to ${pending.to}` : 'Pick someone';
}
$('#nudge').oninput = e => { $('#nudge-val').textContent = `${e.target.value} ms`; };
['#nudge', '#g-orig', '#g-new'].forEach(s => $(s).onchange = () => { updateDur(); if (player) $('#send-play').click(), $('#send-play').click(); });
$('#send-play').onclick = () => {
  const b = $('#send-play');
  if (player) { stopPlay(); b.textContent = '▶ Listen'; return; }
  b.textContent = '■ Stop'; play(currentMix(), () => b.textContent = '▶ Listen');
};
$('#send-save').onclick = e => {
  const btn = e.currentTarget; btn.dataset.label = btn.dataset.label || btn.textContent;
  const small = downsample(currentMix(), audio.ctx.sampleRate);
  const c = { title: $('#send-title').value, voices: pending.parentClip ? [...pending.parentClip.voices, state.me] : [state.me] };
  shareFile(btn, new File([encodeWav(small.samples, small.rate)], fileName(c), { type: 'audio/wav' }));
};
$('#send-cancel').onclick = () => { stopPlay(); pending = null; show('v-home'); };
async function upload(asLink) {
  const samples = currentMix(), sr = audio.ctx.sampleRate;
  const q = new URLSearchParams({ from: state.me, title: $('#send-title').value, duration: (samples.length / sr).toFixed(1) });
  if (asLink) q.set('link', '1'); else q.set('to', pending.to);
  if (pending.parentClip) { q.set('parent', pending.parentClip.id); q.set('voices', pending.parentClip.voices.join(',')); }
  const small = downsample(samples, sr);
  const clip = await api('/api/clips?' + q, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: encodeWav(small.samples, small.rate) });
  state.clips.unshift(clip); renderLists(); return clip;
}
$('#send-go').onclick = async () => {
  stopPlay(); const b = $('#send-go'); b.disabled = true; b.textContent = 'Sending…';
  try { const clip = await upload(false); toast(`Sent to ${clip.to}`); pending = null; show('v-home'); }
  catch (e) { toast(e.message.includes('Canonizer') ? e.message : 'Send failed: ' + e.message); b.disabled = false; refreshUsers(); }
};
// Upload first, then a fresh tap opens the share sheet (iPhone only allows it straight after a tap).
$('#send-link').onclick = async () => {
  stopPlay(); const b = $('#send-link'); b.disabled = true; b.textContent = 'Preparing link…';
  try {
    const clip = await upload(true);
    const link = `${location.origin}/?clip=${clip.id}`;
    $('#link-url').value = link; b.hidden = true; $('#link-ready').hidden = false;
    $('#link-share').hidden = !navigator.share;
    $('#link-share').onclick = () => navigator.share({ title: 'Canonizer', text: `${state.me} sent you a song to sing on 🎤`, url: link }).catch(() => {});
  } catch (e) { console.error(e); toast('Could not make a link: ' + e.message); b.disabled = false; }
  b.textContent = '🔗 Send as link (Messages, WhatsApp…)';
};
$('#link-copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#link-url').value); toast('Link copied'); }
  catch { $('#link-url').select(); document.execCommand('copy'); toast('Link copied'); }
};
$('#link-done').onclick = () => { pending = null; show('v-home'); };

// ---------- overdub ----------
let dub = null;
async function openDub(id) {
  stopPlay();
  let clip = state.clips.find(c => c.id === id);
  if (!clip) { try { clip = await api(`/api/clips/${id}`); } catch (e) { history.replaceState(null, '', '/'); return toast(e.message || 'Clip not found'); } }
  state.seen.add(id); localStorage.setItem('canon.seen', JSON.stringify([...state.seen])); renderLists();
  dub = { clip, orig: null }; $('#toast').hidden = true;
  $('#dub-heading').textContent = clip.from === state.me ? `Your clip${clip.title ? ' “' + clip.title + '”' : ''}` : `${clip.from} sent ${clip.title ? '“' + clip.title + '”' : 'you a clip'}`;
  $('#dub-voices').textContent = `${fmt(clip.duration)} · voices so far: ${clip.voices.join(', ')}`;
  $('#dub-bar').style.width = '0'; $('#dub-go').textContent = '🎤 Sing on it'; $('#dub-listen').textContent = '▶ Listen first';
  show('v-dub'); history.replaceState(null, '', '/');
}
async function dubAudio() { await ensureAudio($('#headphones').checked); if (!dub.orig) dub.orig = await loadClip(dub.clip.id); }
$('#dub-listen').onclick = async () => {
  const b = $('#dub-listen');
  if (player && !dub.recording) { stopPlay(); b.textContent = '▶ Listen first'; return; }
  try { await dubAudio(); } catch (e) { return toast('Audio problem: ' + e.message); }
  b.textContent = '■ Stop'; const s = play(dub.orig, () => b.textContent = '▶ Listen first'); progress(s, dub.orig.length);
};
function progress(src, len) {
  const c = audio.ctx, t0 = c.currentTime, dur = len / c.sampleRate;
  const tick = () => { if (player !== src && !dub.recording) return; $('#dub-bar').style.width = Math.min(100, (c.currentTime - t0) / dur * 100) + '%'; requestAnimationFrame(tick); };
  tick();
}
$('#dub-go').onclick = async () => {
  const b = $('#dub-go');
  if (dub.recording) return finishDub();
  try { await dubAudio(); } catch (e) { return toast('Microphone blocked: ' + e.message); }
  stopPlay();
  const c = audio.ctx, buf = c.createBuffer(1, dub.orig.length, c.sampleRate); buf.copyToChannel(dub.orig, 0);
  const src = c.createBufferSource(); src.buffer = buf; src.connect(c.destination);
  startCapture();
  const t0 = c.currentTime + 0.15; // schedule playback slightly ahead so capture is guaranteed running
  src.start(t0); dub.t0 = t0; dub.recording = true; dub.src = src;
  b.textContent = '■ Stop'; progress(src, dub.orig.length);
  // Keep recording past the end of the original until Stop (up to the 3-minute cap).
  dub.timer = setInterval(() => { const s = Math.max(0, c.currentTime - t0); b.textContent = `■ Stop (${fmt(s)})`; if (s > MAX_SECONDS) finishDub(); }, 250);
};
function finishDub() {
  clearInterval(dub.timer); try { dub.src.stop(); } catch {}
  dub.recording = false;
  const voice = normalize(stopCapture(dub.t0));
  $('#dub-go').textContent = '🎤 Sing on it';
  openSend({ orig: dub.orig, voice, latency: latencyEstimate(), parentClip: dub.clip });
}
$('#dub-back').onclick = () => { if (dub && dub.recording) { clearInterval(dub.timer); try { dub.src.stop(); } catch {} stopCapture(0); dub.recording = false; } stopPlay(); show('v-home'); };

// ---------- boot ----------
let stopMeters = [];
async function enter() {
  $('#me').textContent = state.me + ' ▾'; $('#me').hidden = false; show('v-home'); setupNotifButton(); connectEvents(); await refresh();
  const id = new URLSearchParams(location.search).get('clip'); if (id) openDub(id);
}
// meters start once audio is live
const origEnsure = ensureAudio;
ensureAudio = async (...a) => { const r = await origEnsure(...a); if (!stopMeters.length) stopMeters = [meter($('#meter')), meter($('#meter2'))]; return r; };
// Tap your name to switch to another one. Notifications on this phone move to the new name.
$('#me').onclick = () => {
  if (!confirm(`You're “${state.me}”. Switch to a different name on this phone?`)) return;
  localStorage.removeItem('canon.me'); localStorage.removeItem('canon.seen'); location.href = '/';
};
$('#login-form').onsubmit = async e => {
  e.preventDefault();
  try { const u = await api('/api/login', { method: 'POST', body: JSON.stringify({ name: $('#login-name').value }) }); state.me = u.name; localStorage.setItem('canon.me', u.name); enter(); }
  catch (err) { toast(err.message); }
};
if (state.me) api('/api/login', { method: 'POST', body: JSON.stringify({ name: state.me }) }).then(enter).catch(() => show('v-login'));
else {
  show('v-login');
  const id = new URLSearchParams(location.search).get('clip');
  if (id) api(`/api/clips/${id}`).then(c => { $('#login-lead').textContent = `${c.from} sent you a song to sing on. Type your name to join in.`; $('#login-form button').textContent = 'Sing on it'; }).catch(() => {});
}
setInterval(renderLists, 60000);
// Coming back to the app: refresh contacts and inbox in case the server restarted while we were away.
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.me) refresh().catch(() => {}); });
