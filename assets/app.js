import {
  API_BASE,
  describeModel,
  isListedModel,
  topPicks,
  sortModels,
  pickDefaultModel,
  filterModels,
  buildImageRequest,
  resolveFormat,
  buildQuestionRequest,
  parseQuestions,
  applyAnswers,
  SIZE_UNITS,
  SIZE_PRESETS,
  sizeToPixels,
  fitContain,
  formatSize,
  svgLength,
  setPngDpi,
  joinPrompts,
  parseImageEntry,
  parseImageResult,
  describeApiError,
  createSseParser,
  sniffMediaType,
  b64ToBytes,
  bytesToText,
  normalizeSvg,
  svgDimensions,
  sizedSvg,
  fitWithin,
  referenceSize,
  slugify,
  formatLabel,
  formatCost,
  formatDuration,
  formatBytes,
} from './lib.js';

const SETTINGS_KEY = 'plotter:settings';
const APIKEY_KEY = 'plotter:key';
const MAX_INLINE_REFERENCE = 4 * 1024 * 1024;
const SAMPLE_PROMPTS = [
  'Minimal fox logo, flat geometric shapes, orange and cream',
  'Isometric icon of a tiny greenhouse full of plants',
  'Sticker of a smiling avocado with bold outlines',
  'Line-art pattern of ocean waves in two shades of blue',
];
const FOLLOW_UPS = [
  { value: 'edit', label: 'Edit this image' },
  { value: 'combine', label: 'Combine prompts' },
  { value: 'fresh', label: 'Start fresh' },
];
const OPTION_DEFS = [
  { key: 'format', label: 'Format', values: (m) => (m.formats.length > 1 ? m.formats : []) },
  { key: 'aspect_ratio', label: 'Aspect', values: (m) => m.params.aspect_ratio },
  { key: 'resolution', label: 'Resolution', values: (m) => m.params.resolution },
  { key: 'quality', label: 'Quality', values: (m) => m.params.quality },
  { key: 'background', label: 'Background', values: (m) => m.params.background },
];

const state = {
  apiKey: '',
  remember: true,
  keyInfo: null,
  models: [],
  modelsStatus: 'loading',
  modelId: null,
  extraIds: [],
  multi: false,
  grid: null,
  questions: null,
  asking: false,
  options: { format: 'auto', aspect_ratio: '', resolution: '', quality: '', background: '', seed: '' },
  followUp: 'edit',
  bg: 'grid',
  pngSize: 2048,
  size: { preset: '', width: '', height: '', unit: 'px', dpi: '300' },
  sessions: [],
  sessionId: null,
  svgOnly: false,
  view: 'preview',
  messages: [],
  versions: [],
  currentId: null,
  seq: 0,
  attachments: [],
  pending: null,
  codeFor: null,
  activeOption: 0,
};

/* ---------- small helpers ---------- */

const $ = (id) => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/** Create an element. Text children are always inserted as text, never as HTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

class ApiError extends Error {
  constructor(info) {
    super(info.message || info.title);
    this.info = info;
  }
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The browser could not decode this image.'));
    img.src = url;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the image.'));
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the image.'))), type, quality);
  });
}

function drawToCanvas(source, width, height, matte) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (matte) {
    ctx.fillStyle = matte;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

async function svgToCanvas(svg, width, height, matte) {
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizedSvg(svg, width, height))}`;
  return drawToCanvas(await loadImage(url), width, height, matte);
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

const selectedModel = () => state.models.find((m) => m.id === state.modelId) || null;
/** The primary model plus any extra ones picked for a side-by-side run. */
const selectedModels = () => [state.modelId, ...state.extraIds].map((id) => state.models.find((m) => m.id === id)).filter(Boolean);
const currentVersion = () => state.versions.find((v) => v.id === state.currentId) || null;
const versionById = (id) => state.versions.find((v) => v.id === id) || null;

/* ---------- persistence ---------- */

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (typeof saved.modelId === 'string') state.modelId = saved.modelId;
    if (Array.isArray(saved.extraIds)) state.extraIds = saved.extraIds.filter((id) => typeof id === 'string').slice(0, 5);
    state.multi = Boolean(saved.multi) && state.extraIds.length > 0;
    if (saved.options && typeof saved.options === 'object') {
      for (const key of Object.keys(state.options)) {
        if (typeof saved.options[key] === 'string') state.options[key] = saved.options[key];
      }
    }
    if (FOLLOW_UPS.some((f) => f.value === saved.followUp)) state.followUp = saved.followUp;
    if (['grid', 'light', 'dark'].includes(saved.bg)) state.bg = saved.bg;
    if ([512, 1024, 2048, 4096].includes(saved.pngSize)) state.pngSize = saved.pngSize;
    if (saved.size && typeof saved.size === 'object') {
      for (const key of Object.keys(state.size)) if (typeof saved.size[key] === 'string') state.size[key] = saved.size[key];
      if (!(state.size.unit in SIZE_UNITS)) state.size.unit = 'px';
    }
    state.svgOnly = Boolean(saved.svgOnly);
  } catch {
    /* corrupt or blocked storage: start with defaults */
  }
  try {
    const remembered = localStorage.getItem(APIKEY_KEY);
    state.remember = remembered != null || sessionStorage.getItem(APIKEY_KEY) == null;
    state.apiKey = remembered || sessionStorage.getItem(APIKEY_KEY) || '';
  } catch {
    /* storage blocked: the key lives in memory only */
  }
}

function saveSettings() {
  try {
    const { modelId, extraIds, multi, options, followUp, bg, pngSize, svgOnly, size } = state;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ modelId, extraIds, multi, options, followUp, bg, pngSize, svgOnly, size }));
  } catch {
    /* ignore */
  }
}

function storeKey() {
  try {
    localStorage.removeItem(APIKEY_KEY);
    sessionStorage.removeItem(APIKEY_KEY);
    if (state.apiKey) (state.remember ? localStorage : sessionStorage).setItem(APIKEY_KEY, state.apiKey);
  } catch {
    /* ignore */
  }
}

/** The session (prompts and images) lives in IndexedDB so a reload does not lose paid-for work. */
const sessionStore = {
  db: null,
  open() {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open('plotter', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve((this.db = req.result));
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  },
  get(key) {
    return new Promise((resolve) => {
      if (!this.db) return resolve(null);
      try {
        const req = this.db.transaction('kv').objectStore('kv').get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  },
  set(key, value) {
    if (!this.db) return;
    try {
      this.db.transaction('kv', 'readwrite').objectStore('kv').put(value, key);
    } catch {
      /* quota or private mode: keep working in memory */
    }
  },
  delete(key) {
    if (!this.db) return;
    try {
      this.db.transaction('kv', 'readwrite').objectStore('kv').delete(key);
    } catch {
      /* ignore */
    }
  },
};

/*
 * Sessions. Each tab is one session: its chat, its versions and its draft prompt.
 * IndexedDB holds 'sessions' (the list shown in tabs and under Previous) and
 * 'session:<id>' (the contents). The open session is remembered in localStorage.
 */
const ACTIVE_KEY = 'plotter:active';

function sessionMeta(id = state.sessionId) {
  return state.sessions.find((s) => s.id === id) || null;
}

function sessionTitle() {
  const first = state.messages.find((m) => m.role === 'user')?.text || currentVersion()?.prompt || '';
  return first.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New image';
}

function saveSessionList() {
  sessionStore.set('sessions', state.sessions);
  try {
    localStorage.setItem(ACTIVE_KEY, state.sessionId || '');
  } catch {
    /* ignore */
  }
}

let thumbTimer = 0;
function saveSession() {
  if (!state.sessionId) return;
  sessionStore.set(`session:${state.sessionId}`, {
    seq: state.seq,
    currentId: state.currentId,
    draft: $('prompt').value,
    messages: state.messages.map(({ job, ...message }) => message),
    versions: state.versions.map(({ url, ...version }) => version),
  });
  const meta = sessionMeta();
  if (meta) {
    meta.title = sessionTitle();
    meta.count = state.versions.length;
    meta.updatedAt = Date.now();
    meta.open = true;
  }
  saveSessionList();
  renderTabs();
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(updateThumb, 300);
}

/** A small preview of the current image for the tab and the Previous list. */
async function updateThumb() {
  const meta = sessionMeta();
  const version = currentVersion();
  if (!meta) return;
  if (!version) {
    meta.thumb = '';
  } else {
    try {
      const size = fitWithin(version.width, version.height, 96);
      const canvas =
        version.kind === 'svg'
          ? await svgToCanvas(version.svg, size.width, size.height, '#ffffff')
          : drawToCanvas(await loadImage(version.url), size.width, size.height, '#ffffff');
      meta.thumb = canvas.toDataURL('image/jpeg', 0.8);
    } catch {
      return;
    }
  }
  saveSessionList();
  renderTabs();
}

function clearWorkspace() {
  for (const version of state.versions) URL.revokeObjectURL(version.url);
  for (const attachment of state.attachments) if (attachment.url) URL.revokeObjectURL(attachment.url);
  Object.assign(state, { messages: [], versions: [], attachments: [], currentId: null, seq: 0, codeFor: null, view: 'preview', grid: null, questions: null });
}

async function loadSessionData(id) {
  const saved = await sessionStore.get(`session:${id}`);
  if (!saved || !Array.isArray(saved.versions) || !Array.isArray(saved.messages)) return '';
  for (const version of saved.versions) {
    try {
      attachUrl(version);
      state.versions.push(version);
    } catch {
      /* skip anything that no longer loads */
    }
  }
  const known = new Set(state.versions.map((v) => v.id));
  state.messages = saved.messages.filter((m) => m.role !== 'result' || known.has(m.versionId));
  state.seq = Number(saved.seq) || state.versions.length;
  state.currentId = known.has(saved.currentId) ? saved.currentId : state.versions.at(-1)?.id || null;
  return typeof saved.draft === 'string' ? saved.draft : '';
}

function newSessionMeta() {
  const meta = { id: uid(), title: 'New image', count: 0, thumb: '', createdAt: Date.now(), updatedAt: Date.now(), open: true };
  state.sessions.push(meta);
  return meta;
}

/** Make `id` the session on screen. The one being left is saved first. */
async function openSession(id) {
  if (state.pending) {
    toast('Wait for the image to finish first.');
    return;
  }
  if (id === state.sessionId) {
    closePreviousPanel();
    return;
  }
  saveSession();
  clearWorkspace();
  state.sessionId = id;
  const meta = sessionMeta(id);
  if (meta) meta.open = true;
  const input = $('prompt');
  input.value = '';
  renderAll();
  const draft = await loadSessionData(id);
  input.value = draft;
  autoGrow(input);
  saveSessionList();
  closePreviousPanel();
  renderAll();
  scrollMessagesToEnd();
  input.focus();
}

function newTab() {
  if (state.pending) {
    toast('Wait for the image to finish first.');
    return;
  }
  // An untouched blank tab is reused rather than piling up empty ones.
  const meta = sessionMeta();
  if (meta && !state.messages.length && !state.versions.length && !$('prompt').value.trim()) {
    $('prompt').focus();
    return;
  }
  openSession(newSessionMeta().id);
}

/** Close a tab. The session stays under Previous. */
function closeTab(id) {
  const meta = sessionMeta(id);
  if (!meta) return;
  if (id === state.sessionId && state.pending) {
    toast('Wait for the image to finish first.');
    return;
  }
  const empty = !meta.count && id === state.sessionId && !state.messages.length && !$('prompt').value.trim();
  if (id !== state.sessionId) {
    meta.open = false;
    saveSessionList();
    renderTabs();
    return;
  }
  saveSession();
  meta.open = false;
  if (empty) removeSession(id);
  const next = [...state.sessions].filter((s) => s.open && s.id !== id).sort((x, y) => y.updatedAt - x.updatedAt)[0];
  state.sessionId = null;
  openSession(next ? next.id : newSessionMeta().id);
}

function removeSession(id) {
  state.sessions = state.sessions.filter((s) => s.id !== id);
  sessionStore.delete(`session:${id}`);
  saveSessionList();
}

function deleteSession(id) {
  const meta = sessionMeta(id);
  if (!meta) return;
  if (!confirm(`Delete "${meta.title}" and its ${meta.count || 0} image${meta.count === 1 ? '' : 's'}? This cannot be undone.`)) return;
  if (id === state.sessionId) {
    if (state.pending) {
      toast('Wait for the image to finish first.');
      return;
    }
    removeSession(id);
    clearWorkspace();
    state.sessionId = null;
    const next = [...state.sessions].filter((s) => s.open).sort((x, y) => y.updatedAt - x.updatedAt)[0];
    openSession(next ? next.id : newSessionMeta().id);
  } else {
    removeSession(id);
  }
  renderTabs();
  renderPreviousPanel();
}

async function restoreSessions() {
  await sessionStore.open();
  const list = await sessionStore.get('sessions');
  state.sessions = Array.isArray(list) ? list.filter((s) => s && typeof s.id === 'string') : [];
  if (!state.sessions.length) {
    // Move a single-session save from the previous version of the app into its own tab.
    const legacy = await sessionStore.get('session');
    if (legacy?.versions?.length || legacy?.messages?.length) {
      const meta = newSessionMeta();
      sessionStore.set(`session:${meta.id}`, legacy);
      sessionStore.delete('session');
    }
  }
  let active = '';
  try {
    active = localStorage.getItem(ACTIVE_KEY) || '';
  } catch {
    /* ignore */
  }
  const meta = sessionMeta(active) || [...state.sessions].filter((s) => s.open).sort((x, y) => y.updatedAt - x.updatedAt)[0] || newSessionMeta();
  meta.open = true;
  state.sessionId = meta.id;
  const draft = await loadSessionData(meta.id);
  $('prompt').value = draft;
  autoGrow($('prompt'));
  saveSessionList();
  if (meta.count !== state.versions.length || (!meta.thumb && state.versions.length)) saveSession();
}

function timeAgo(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function thumbOf(meta) {
  return meta.thumb ? h('img', { src: meta.thumb, alt: '' }) : h('span', { class: 'session-thumb-empty', 'aria-hidden': 'true' });
}

function renderTabs() {
  const open = state.sessions.filter((s) => s.open).sort((x, y) => x.createdAt - y.createdAt);
  $('sessionTabs').replaceChildren(
    ...open.map((meta) =>
      h(
        'div',
        { class: 'session-tab', dataset: { active: String(meta.id === state.sessionId) } },
        h(
          'button',
          {
            type: 'button',
            class: 'session-tab-open',
            role: 'tab',
            'aria-selected': String(meta.id === state.sessionId),
            title: meta.title,
            onclick: () => openSession(meta.id),
          },
          thumbOf(meta),
          h('span', { class: 'session-tab-title' }, meta.title),
        ),
        h('button', { type: 'button', class: 'session-tab-close', title: 'Close tab (kept under Previous)', 'aria-label': `Close ${meta.title}`, onclick: () => closeTab(meta.id) }, '×'),
      ),
    ),
  );
  const saved = state.sessions.filter((s) => s.count > 0).length;
  $('previousCount').textContent = saved ? String(saved) : '';
  $('sessionTabs').querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (!$('previousPanel').hidden) renderPreviousPanel();
}

function renderPreviousPanel() {
  const list = [...state.sessions].filter((s) => s.count > 0 || s.id === state.sessionId).sort((x, y) => y.updatedAt - x.updatedAt);
  const rows = list.map((meta) =>
    h(
      'div',
      { class: 'previous-row', dataset: { active: String(meta.id === state.sessionId) } },
      h(
        'button',
        { type: 'button', class: 'previous-open', onclick: () => openSession(meta.id) },
        thumbOf(meta),
        h(
          'span',
          { class: 'previous-text' },
          h('span', { class: 'previous-title' }, meta.title),
          h('span', { class: 'previous-meta' }, `${meta.count || 0} image${meta.count === 1 ? '' : 's'} · ${timeAgo(meta.updatedAt)}${meta.open ? '' : ' · closed'}`),
        ),
      ),
      h('button', { type: 'button', class: 'btn btn-quiet previous-delete', title: 'Delete this session', 'aria-label': `Delete ${meta.title}`, onclick: () => deleteSession(meta.id) }, 'Delete'),
    ),
  );
  $('previousPanel').replaceChildren(
    h('p', { class: 'label', style: 'padding: 6px 8px 2px' }, 'Previous sessions'),
    ...(rows.length ? rows : [h('p', { class: 'previous-empty' }, 'Nothing saved yet. Every tab you work in is kept here.')]),
  );
}

function openPreviousPanel() {
  renderPreviousPanel();
  $('previousPanel').hidden = false;
  $('previousButton').setAttribute('aria-expanded', 'true');
  $('previousPanel').querySelector('.previous-open')?.focus();
}

function closePreviousPanel() {
  if ($('previousPanel').hidden) return;
  $('previousPanel').hidden = true;
  $('previousButton').setAttribute('aria-expanded', 'false');
}

/* ---------- versions ---------- */

function attachUrl(version) {
  if (version.kind === 'svg') {
    // A copy with explicit pixel size, so <img> always knows the aspect ratio.
    const size = fitWithin(version.width, version.height, 2048);
    const sized = sizedSvg(version.svg, size.width, size.height);
    version.url = URL.createObjectURL(new Blob([sized], { type: 'image/svg+xml' }));
  } else {
    version.url = URL.createObjectURL(version.blob);
  }
}

function svgParseError(svg) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const error = doc.querySelector('parsererror');
  if (error) {
    const text = (error.textContent || 'Invalid XML').replace(/\s+/g, ' ');
    return text.replace(/^.*?following errors:/, '').replace(/Below is a rendering.*$/, '').trim().slice(0, 200);
  }
  return doc.documentElement?.localName === 'svg' ? '' : 'The root element is not <svg>.';
}

function addVersion(fields) {
  const version = { id: uid(), n: ++state.seq, createdAt: Date.now(), ...fields };
  attachUrl(version);
  state.versions.push(version);
  state.currentId = version.id;
  state.codeFor = null;
  return version;
}

function svgVersionFields(text) {
  const svg = normalizeSvg(text);
  if (!svg) throw new Error('The response did not contain an <svg> document.');
  const problem = svgParseError(svg);
  if (problem) throw new Error(`The SVG is not well-formed: ${problem}`);
  const dims = svgDimensions(svg);
  return {
    kind: 'svg',
    mediaType: 'image/svg+xml',
    svg,
    width: Math.round(dims.width * 100) / 100,
    height: Math.round(dims.height * 100) / 100,
    bytes: new Blob([svg]).size,
  };
}

async function rasterVersionFields(bytes, mediaType) {
  const blob = new Blob([bytes], { type: mediaType });
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return { kind: 'raster', mediaType, blob, width: img.naturalWidth, height: img.naturalHeight, bytes: blob.size };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const isSvgFile = (file) => file.type === 'image/svg+xml' || /\.svg$/i.test(file.name || '');

/** Open a file from disk as a new version, ready to be edited with the next prompt. */
async function importFile(file) {
  if (state.pending || !file) return;
  try {
    let fields;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = sniffMediaType(bytes) || file.type;
    if (type === 'image/svg+xml' || isSvgFile(file)) fields = svgVersionFields(bytesToText(bytes));
    else {
      try {
        fields = await rasterVersionFields(bytes, type || 'application/octet-stream');
      } catch {
        throw new Error('this browser cannot display that file. Import an SVG or an image.');
      }
    }
    const name = (file.name || 'imported image').replace(/\.[a-z0-9]+$/i, '');
    const version = addVersion({ ...fields, prompt: name, lineage: [], modelId: null, modelName: '', cost: null, ms: 0, source: 'import' });
    state.messages.push({ id: uid(), role: 'note', text: `Imported ${file.name || 'an image'}` }, { id: uid(), role: 'result', versionId: version.id });
    state.followUp = 'edit';
    state.view = 'preview';
    saveSettings();
    saveSession();
    renderAll();
    scrollMessagesToEnd();
    $('prompt').focus();
  } catch (error) {
    toast(`Could not import: ${error.message}`);
  }
}

function selectVersion(id) {
  if (!versionById(id) || (id === state.currentId && !state.grid)) return;
  state.grid = null;
  state.currentId = id;
  state.codeFor = null;
  saveSession();
  renderAll();
}

function fileBase(version) {
  return `${slugify(version.lineage?.[0] || version.prompt)}-v${version.n}`;
}

/* ---------- API ---------- */

async function loadModels() {
  state.modelsStatus = 'loading';
  renderModelButton();
  try {
    const res = await fetch(`${API_BASE}/images/models`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    state.models = sortModels((json.data || []).filter(isListedModel).map(describeModel));
    if (!state.models.length) throw new Error('empty list');
    state.modelsStatus = 'ready';
    state.extraIds = state.extraIds.filter((id) => id !== state.modelId && state.models.some((m) => m.id === id));
    setModel(pickDefaultModel(state.models, state.modelId).id);
  } catch {
    state.modelsStatus = 'error';
    renderModelButton();
    renderModelList();
  }
}

async function fetchKeyInfo(key) {
  const res = await fetch(`${API_BASE}/key`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(describeApiError(res.status, body));
  }
  return (await res.json()).data || {};
}

async function refreshKeyInfo() {
  if (!state.apiKey) return;
  const key = state.apiKey;
  try {
    const info = await fetchKeyInfo(key);
    if (key === state.apiKey) state.keyInfo = info;
  } catch {
    /* the chip just shows less detail */
  }
  renderKeyChip();
}

async function readImageStream(res, onPartial) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let completed = null;
  let failure = null;
  let raw = '';
  const parser = createSseParser((event) => {
    if (event.type === 'error' || event.error) failure = event.error || {};
    else if (event.type === 'image_generation.partial_image' && event.b64_json) onPartial(event.b64_json);
    else if (event.type === 'image_generation.completed') completed = event;
  });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    if (parser.count === 0) raw += chunk;
    else raw = '';
    parser.push(chunk);
    if (failure) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  parser.flush();
  if (failure) {
    throw new ApiError({
      title: 'Generation failed',
      message: String(failure.message || 'The provider reported an error.'),
      hint: 'Failed generations are not billed. Retry, or pick another model.',
      retryable: true,
    });
  }
  if (completed) return { entry: parseImageEntry(completed), usage: completed.usage || null };
  if (parser.count === 0 && raw.trim()) {
    // Some endpoints answer a stream request with one plain JSON body.
    const parsed = parseImageResult(JSON.parse(raw));
    return { entry: parsed.items[0] || null, usage: parsed.usage };
  }
  return { entry: null, usage: null };
}

async function requestImage(body, signal, onPartial) {
  let res;
  try {
    res = await fetch(`${API_BASE}/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError({
      title: "Couldn't reach OpenRouter",
      message: '',
      hint: 'Check your connection, or whether a content blocker is stopping requests to openrouter.ai.',
      retryable: true,
    });
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    throw new ApiError(describeApiError(res.status, payload, res.headers.get('Retry-After')));
  }
  const type = res.headers.get('Content-Type') || '';
  if (type.includes('text/event-stream') && res.body) return readImageStream(res, onPartial);
  const json = await res.json();
  if (json?.error) throw new ApiError(describeApiError(res.status, json));
  const parsed = parseImageResult(json);
  return { entry: parsed.items[0] || null, usage: parsed.usage };
}

/* ---------- references ---------- */

async function versionReference(version, limits) {
  const size = referenceSize(version.width, version.height, limits || {});
  if (version.kind === 'svg') {
    return (await svgToCanvas(version.svg, size.width, size.height, '#ffffff')).toDataURL('image/png');
  }
  return blobReference(version.blob, version, limits);
}

async function blobReference(blob, dims, limits) {
  // Not something the browser can draw: send it untouched and let the model decide.
  if (!dims.width || !dims.height) return blobToDataUrl(blob);
  const size = referenceSize(dims.width, dims.height, limits || {});
  const untouched = size.width === dims.width && size.height === dims.height;
  if (untouched && blob.size <= MAX_INLINE_REFERENCE && /^image\/(png|jpeg|webp)$/.test(blob.type)) {
    return blobToDataUrl(blob);
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    if (blob.type === 'image/png') return drawToCanvas(img, size.width, size.height).toDataURL('image/png');
    return drawToCanvas(img, size.width, size.height, '#ffffff').toDataURL('image/jpeg', 0.92);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function addFiles(files) {
  const model = selectedModel();
  const max = model?.refs?.max ?? 0;
  if (!max) {
    toast(model ? `${model.name} does not take reference images.` : 'Pick a model first.');
    return;
  }
  for (const file of files) {
    if (state.attachments.length >= max) {
      toast(`${model.name} takes at most ${max} reference image${max === 1 ? '' : 's'}.`);
      break;
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      state.attachments.push({
        id: uid(),
        blob: file,
        name: file.name || 'image',
        url,
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
    } catch {
      // Any file type is allowed; ones the browser cannot preview go to the model as they are.
      URL.revokeObjectURL(url);
      state.attachments.push({ id: uid(), blob: file, name: file.name || 'file', url: null, width: 0, height: 0 });
    }
  }
  renderComposer();
}

function removeAttachment(id) {
  const index = state.attachments.findIndex((a) => a.id === id);
  if (index < 0) return;
  if (state.attachments[index].url) URL.revokeObjectURL(state.attachments[index].url);
  state.attachments.splice(index, 1);
  renderComposer();
}

async function thumbnail(attachment) {
  if (!attachment.url) throw new Error('no preview');
  const size = fitWithin(attachment.width, attachment.height, 96);
  const img = await loadImage(attachment.url);
  return drawToCanvas(img, size.width, size.height, '#ffffff').toDataURL('image/jpeg', 0.8);
}

/* ---------- generating ---------- */

/** What the next prompt will do with the image on screen. */
function effectiveMode(model = selectedModel()) {
  if (!currentVersion()) return 'fresh';
  if (state.followUp === 'edit' && !(model?.refs?.max > 0)) return 'combine';
  return state.followUp;
}

function composerProblem() {
  const model = selectedModel();
  if (state.modelsStatus === 'loading') return 'Loading models…';
  if (!model) return 'Models could not be loaded.';
  if (state.extraIds.length) return '';
  const needed = model.refs?.min || 0;
  const have = state.attachments.length + (effectiveMode(model) === 'edit' ? 1 : 0);
  if (needed > have) {
    return `${model.name} needs ${needed === 1 ? 'a reference image' : `${needed} reference images`}. Attach one.`;
  }
  return '';
}

async function submitPrompt() {
  if (state.pending) return;
  const input = $('prompt');
  const text = input.value.trim();
  if (!text) {
    input.focus();
    return;
  }
  if (!state.apiKey) {
    openKeyDialog('Add your OpenRouter key to generate.');
    return;
  }
  if (composerProblem()) {
    renderComposer();
    return;
  }
  const mode = effectiveMode();
  const attachments = state.attachments;
  const thumbs = [];
  for (const attachment of attachments) {
    try {
      thumbs.push(await thumbnail(attachment));
    } catch {
      /* the request still goes out; only the chat preview is missing */
    }
  }
  const job = { text, mode, baseId: mode === 'fresh' ? null : state.currentId, attachments, modelIds: selectedModels().map((m) => m.id), target: currentTarget() };
  state.attachments = [];
  state.questions = null;
  input.value = '';
  autoGrow(input);
  state.messages.push({
    id: uid(),
    role: 'user',
    text,
    thumbs,
    note: mode === 'edit' ? `Editing v${currentVersion().n}` : mode === 'combine' ? 'Combined with earlier prompts' : '',
  });
  await runJob(job);
}

/** One model's share of a job: build the request, call the API, store the version. */
async function runOne(job, model, batch) {
  const base = job.baseId ? versionById(job.baseId) : null;
  let mode = base ? job.mode : 'fresh';
  if (mode === 'edit' && !(model.refs?.max > 0)) mode = 'combine';
  const lineage = mode === 'fresh' ? [job.text] : [...(base.lineage || [base.prompt]), job.text];
  const prompt = mode === 'combine' ? joinPrompts(lineage) : job.text;
  const started = Date.now();
  const references = [];
  if (mode === 'edit') references.push(await versionReference(base, model.refs));
  for (const attachment of job.attachments) references.push(await blobReference(attachment.blob, attachment, model.refs));
  if ((model.refs?.min || 0) > references.length) throw new Error('This model needs a reference image. Attach one, or edit an existing image.');
  const target = job.target || null;
  const body = buildImageRequest({ model, prompt, options: { ...state.options, target: target?.px }, references, stream: true });
  const onPartial = batch.id ? () => {} : showPartial;
  const { entry, usage } = await requestImage(body, batch.controller.signal, onPartial);
  if (!entry) throw new Error('The model finished without returning an image.');
  if (!entry.bytes) throw new Error(`The image came back as a link instead of inline data: ${entry.url}`);
  let fields =
    entry.mediaType === 'image/svg+xml'
      ? svgVersionFields(bytesToText(entry.bytes))
      : await rasterVersionFields(entry.bytes, entry.mediaType);
  if (target && fields.kind === 'svg') {
    // Write the exact size into the SVG itself, in the unit that was asked for.
    fields = svgVersionFields(sizedSvg(fields.svg, svgLength(target.width, target.unit), svgLength(target.height, target.unit)));
  }
  const version = addVersion({
    ...fields,
    target,
    prompt,
    lineage,
    modelId: model.id,
    modelName: model.name,
    batchId: batch.id,
    cost: typeof usage?.cost === 'number' ? usage.cost : null,
    ms: Date.now() - started,
    source: 'model',
  });
  state.messages.push({ id: uid(), role: 'result', versionId: version.id });
}

/** Run a prompt on every chosen model at once. Several models share a batch and show as a grid. */
async function runJob(job) {
  let models = job.modelIds.map((id) => state.models.find((m) => m.id === id)).filter(Boolean);
  if (!models.length) models = [selectedModel()];
  const batch = { id: models.length > 1 ? uid() : null, controller: new AbortController() };
  state.pending = {
    controller: batch.controller,
    startedAt: Date.now(),
    batchId: batch.id,
    models,
    done: new Set(),
    modelName: models.length > 1 ? `${models.length} models` : models[0].name,
    partialUrl: null,
  };
  state.grid = batch.id;
  state.view = 'preview';
  renderAll();
  scrollMessagesToEnd();
  const ticker = setInterval(tick, 250);

  const failures = [];
  await Promise.all(
    models.map(async (model) => {
      try {
        await runOne(job, model, batch);
      } catch (error) {
        failures.push({ model, error });
      }
      state.pending.done.add(model.id);
      if (batch.id) {
        renderAll();
        scrollMessagesToEnd();
      }
    }),
  );

  if (failures.some((f) => f.error.name === 'AbortError')) {
    state.messages.push({ id: uid(), role: 'note', text: 'Cancelled.' });
  }
  for (const { model, error } of failures) {
    if (error.name === 'AbortError') continue;
    const info = error instanceof ApiError ? error.info : { title: 'Something went wrong', message: error.message, hint: '' };
    const title = batch.id ? `${model.name}: ${info.title}` : info.title;
    state.messages.push({ id: uid(), role: 'error', ...info, title, text: job.text, job: { ...job, modelIds: [model.id] } });
  }
  if (!failures.length) for (const attachment of job.attachments) if (attachment.url) URL.revokeObjectURL(attachment.url);
  if (batch.id) {
    const made = state.versions.filter((v) => v.batchId === batch.id);
    if (made.length < 2) state.grid = null;
    if (made.length) state.currentId = made[0].id;
  }
  clearInterval(ticker);
  if (state.pending?.partialUrl) URL.revokeObjectURL(state.pending.partialUrl);
  state.pending = null;
  saveSession();
  renderAll();
  scrollMessagesToEnd();
  refreshKeyInfo();
}

/* ---------- clarifying questions ---------- */

async function askQuestions() {
  if (state.asking || state.pending) return;
  const text = $('prompt').value.trim();
  if (!text) {
    toast('Write a prompt first, then I can ask about what it leaves open.');
    $('prompt').focus();
    return;
  }
  if (!state.apiKey) {
    openKeyDialog('Add your OpenRouter key first.');
    return;
  }
  state.asking = true;
  state.questions = null;
  renderComposer();
  try {
    const res = await fetch(`${API_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildQuestionRequest(text, { editing: effectiveMode() !== 'fresh' })),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.error) {
      const info = describeApiError(res.ok ? 500 : res.status, json);
      throw new Error(`${info.title}${info.message ? `: ${info.message}` : ''}`);
    }
    const items = parseQuestions(json?.choices?.[0]?.message?.content);
    if (!items.length) toast('Your prompt is already specific. Nothing to ask.');
    else state.questions = { prompt: text, items: items.map((item) => ({ ...item, answer: '' })) };
  } catch (error) {
    toast(`Could not get questions. ${error.message}`);
  } finally {
    state.asking = false;
    renderComposer();
  }
}

function useAnswers() {
  if (!state.questions) return;
  const input = $('prompt');
  input.value = applyAnswers(input.value.trim() || state.questions.prompt, state.questions.items);
  state.questions = null;
  autoGrow(input);
  renderComposer();
  input.focus();
}

function renderQuestions() {
  const box = $('questions');
  box.hidden = !state.questions;
  if (!state.questions) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(
    h('p', { class: 'label' }, 'A few details, so the model does not guess'),
    ...state.questions.items.map((item) =>
      h(
        'div',
        { class: 'question' },
        h('p', { class: 'question-text' }, item.question),
        h(
          'div',
          { class: 'question-options' },
          item.options.map((option) =>
            h(
              'button',
              {
                type: 'button',
                class: 'chip',
                'aria-pressed': String(item.answer === option),
                onclick: () => {
                  item.answer = item.answer === option ? '' : option;
                  renderQuestions();
                },
              },
              option,
            ),
          ),
          h('input', {
            type: 'text',
            class: 'question-own',
            placeholder: 'Or type your own',
            'aria-label': `${item.question} Your own answer`,
            value: item.options.includes(item.answer) ? '' : item.answer,
            oninput: (event) => {
              item.answer = event.target.value;
              for (const chip of event.target.parentElement.querySelectorAll('.chip')) chip.setAttribute('aria-pressed', 'false');
            },
            onkeydown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                useAnswers();
              }
            },
          }),
        ),
      ),
    ),
    h(
      'div',
      { class: 'question-actions' },
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { state.questions = null; renderComposer(); } }, 'Skip'),
      h('button', { type: 'button', class: 'btn btn-primary', onclick: useAnswers }, 'Add to prompt'),
    ),
  );
}

function showPartial(b64) {
  if (!state.pending) return;
  try {
    const bytes = b64ToBytes(b64);
    const url = URL.createObjectURL(new Blob([bytes], { type: sniffMediaType(bytes) || 'image/png' }));
    if (state.pending.partialUrl) URL.revokeObjectURL(state.pending.partialUrl);
    state.pending.partialUrl = url;
    renderStage();
  } catch {
    /* a broken preview frame is not worth failing the request for */
  }
}

function retry(message) {
  if (state.pending) return;
  state.messages = state.messages.filter((m) => m.id !== message.id);
  if (message.job) {
    runJob(message.job);
    return;
  }
  // After a reload the original request is gone; hand the prompt back instead.
  const input = $('prompt');
  input.value = message.text || '';
  autoGrow(input);
  input.focus();
  saveSession();
  renderMessages();
}

function tick() {
  if (!state.pending) return;
  const text = formatDuration(Date.now() - state.pending.startedAt);
  for (const el of document.querySelectorAll('[data-elapsed]')) el.textContent = text;
}

/* ---------- rendering: key ---------- */

function renderKeyChip() {
  const chip = $('keyButton');
  if (!state.apiKey) {
    chip.dataset.state = 'missing';
    $('keyLabel').textContent = 'Add API key';
    return;
  }
  chip.dataset.state = 'ok';
  const remaining = state.keyInfo?.limit_remaining;
  let label = `Key ··${state.apiKey.slice(-4)}`;
  if (typeof remaining === 'number') label += ` · ${formatCost(Math.max(0, remaining))} left`;
  $('keyLabel').textContent = label;
}

function openKeyDialog(note = '') {
  $('keyInput').value = state.apiKey;
  $('keyInput').type = 'password';
  $('keyToggle').textContent = 'Show';
  $('keyToggle').setAttribute('aria-pressed', 'false');
  $('keyRemember').checked = state.remember;
  $('keyForget').hidden = !state.apiKey;
  setKeyStatus(note, '');
  const dialog = $('keyDialog');
  if (!dialog.open) dialog.showModal();
  $('keyInput').focus();
}

function setKeyStatus(text, tone) {
  const el = $('keyStatus');
  el.textContent = text;
  el.dataset.tone = tone || '';
}

async function saveKey() {
  const key = $('keyInput').value.trim();
  if (!key) {
    setKeyStatus('Paste your OpenRouter API key.', 'error');
    return;
  }
  $('keySave').disabled = true;
  setKeyStatus('Checking with OpenRouter…', '');
  let info = null;
  let unverified = false;
  try {
    info = await fetchKeyInfo(key);
  } catch (error) {
    if (error instanceof ApiError && (error.info.status === 401 || error.info.status === 403)) {
      $('keySave').disabled = false;
      setKeyStatus("OpenRouter didn't accept this key. Check that you copied all of it.", 'error');
      return;
    }
    unverified = true;
  }
  $('keySave').disabled = false;
  state.apiKey = key;
  state.remember = $('keyRemember').checked;
  state.keyInfo = info;
  storeKey();
  $('keyDialog').close();
  renderKeyChip();
  renderComposer();
  toast(unverified ? 'Key saved. OpenRouter could not be reached to verify it.' : 'Key saved.');
  $('prompt').focus();
}

function forgetKey() {
  state.apiKey = '';
  state.keyInfo = null;
  storeKey();
  $('keyDialog').close();
  renderKeyChip();
  renderComposer();
  toast('Key removed from this browser.');
}

/* ---------- rendering: model ---------- */

function modelBadges(model, { star = true } = {}) {
  const badges = [];
  if (star && topPicks(state.models).some((pick) => pick.model.id === model.id)) badges.push(h('span', { class: 'badge badge-top' }, '★ Top pick'));
  badges.push(h('span', { class: `badge ${model.svg ? 'badge-svg' : ''}` }, model.svg ? 'SVG' : 'Raster'));
  if (model.refs?.min > 0) badges.push(h('span', { class: 'badge' }, 'Needs ref'));
  else if (model.refs?.max > 0) badges.push(h('span', { class: 'badge' }, 'Edits'));
  if (model.free) badges.push(h('span', { class: 'badge' }, 'Free'));
  return badges;
}

function renderModelButton() {
  const model = selectedModel();
  const button = $('modelButton');
  button.disabled = state.modelsStatus === 'loading';
  if (state.modelsStatus === 'error') {
    $('modelButtonName').textContent = "Couldn't load models";
    $('modelButtonMeta').textContent = 'Click to retry';
    $('modelButtonBadges').replaceChildren();
    return;
  }
  const several = selectedModels();
  if (several.length > 1) {
    $('modelButtonName').textContent = `${several.length} models, side by side`;
    $('modelButtonMeta').textContent = several.map((m) => m.name).join(', ');
    $('modelButtonBadges').replaceChildren();
    return;
  }
  $('modelButtonName').textContent = model ? model.name : 'Loading models…';
  $('modelButtonMeta').textContent = model ? `${model.vendor} · ${model.id}` : '';
  $('modelButtonBadges').replaceChildren(...(model ? modelBadges(model) : []));
}

/** Rows of the dropdown: the top picks first (when not searching), then every model. */
function visibleModels() {
  const query = $('modelSearch').value.trim();
  const rows = filterModels(state.models, query, { svgOnly: state.svgOnly }).map((model) => ({
    model,
    group: model.svg ? 'Vector · returns SVG code' : 'Raster · returns pixels',
  }));
  if (query) return rows;
  const picks = topPicks(state.models)
    .filter((pick) => !state.svgOnly || pick.model.svg)
    .map((pick) => ({ ...pick, group: 'Top picks · start here' }));
  return [...picks, ...rows];
}

function renderModelList() {
  const list = $('modelList');
  const models = visibleModels();
  state.activeOption = Math.min(state.activeOption, Math.max(0, models.length - 1));
  if (!models.length) {
    list.replaceChildren(h('p', { class: 'model-empty' }, state.models.length ? 'No models match.' : 'No models loaded.'));
    return;
  }
  const rows = [];
  let group = null;
  models.forEach((row, index) => {
    const { model } = row;
    if (row.group !== group) {
      group = row.group;
      rows.push(h('div', { class: 'model-group', role: 'presentation' }, group));
    }
    rows.push(
      h(
        'button',
        {
          type: 'button',
          class: `model-option${index === state.activeOption ? ' is-active' : ''}${row.why ? ' is-pick' : ''}`,
          role: 'option',
          id: `model-option-${index}`,
          'aria-selected': String(model.id === state.modelId || state.extraIds.includes(model.id)),
          title: model.description.slice(0, 300),
          onclick: () => chooseModel(model.id),
        },
        h('span', { class: 'model-option-text' }, h('span', { class: 'model-option-name' }, model.name), h('span', { class: 'model-option-id' }, row.why || model.id)),
        h('span', { class: 'badges' }, modelBadges(model, { star: !row.why })),
      ),
    );
  });
  list.replaceChildren(...rows);
  $('modelSearch').setAttribute('aria-activedescendant', `model-option-${state.activeOption}`);
}

function openModelPanel() {
  if (state.modelsStatus === 'error') {
    loadModels();
    return;
  }
  $('modelPanel').hidden = false;
  $('modelButton').setAttribute('aria-expanded', 'true');
  $('modelSearch').value = '';
  $('svgOnly').checked = state.svgOnly;
  $('multiPick').checked = state.multi;
  state.activeOption = Math.max(0, visibleModels().findIndex((row) => row.model.id === state.modelId));
  renderModelList();
  $('modelSearch').focus();
  $('modelList').querySelector('.is-active')?.scrollIntoView({ block: 'center' });
}

function closeModelPanel() {
  if ($('modelPanel').hidden) return;
  $('modelPanel').hidden = true;
  $('modelButton').setAttribute('aria-expanded', 'false');
}

/** A click in the dropdown: pick one model, or add and remove models when picking several. */
function chooseModel(id) {
  if (!state.multi) {
    setModel(id);
    closeModelPanel();
    return;
  }
  const chosen = [state.modelId, ...state.extraIds];
  if (chosen.includes(id)) {
    if (chosen.length === 1) return;
    const rest = chosen.filter((other) => other !== id);
    state.extraIds = rest.slice(1);
    setModel(rest[0]);
  } else if (chosen.length >= 6) {
    toast('Six models at once is the limit.');
  } else {
    state.extraIds.push(id);
    setModel(state.modelId);
  }
  renderModelList();
}

function setModel(id) {
  state.modelId = id;
  state.extraIds = state.extraIds.filter((other) => other !== id);
  const model = selectedModel();
  if (model) {
    // Drop option values the new model does not offer.
    if (state.options.format !== 'auto' && !model.formats.includes(state.options.format)) state.options.format = 'auto';
    for (const key of ['aspect_ratio', 'resolution', 'quality', 'background']) {
      if (!model.params[key].includes(state.options[key])) state.options[key] = '';
    }
    const max = model.refs?.max ?? 0;
    for (const extra of state.attachments.splice(max)) if (extra.url) URL.revokeObjectURL(extra.url);
  }
  saveSettings();
  renderModelButton();
  renderOptions();
  renderComposer();
}

/** The exact size asked for, or null: { width, height, unit, dpi, px: { width, height } }. */
function currentTarget() {
  const { width, height, unit, dpi } = state.size;
  if (!width && !height) return null;
  const px = sizeToPixels({ width, height, unit, dpi });
  if (px.error) return null;
  return { width: Number(width), height: Number(height), unit, dpi: Number(dpi) || 300, px };
}

function sizeHint(model) {
  const { width, height, unit, dpi } = state.size;
  if (!width && !height) return { text: 'Any size. The model picks, guided by Aspect above.', tone: '' };
  const px = sizeToPixels({ width, height, unit, dpi });
  if (px.error) return { text: px.error, tone: 'error' };
  const pixels = `${px.width} × ${px.height} px`;
  const how = model?.params.size
    ? 'Sent to the model as an exact size.'
    : 'The model gets the nearest shape it supports; downloads come out at exactly this size.';
  return { text: `${unit === 'px' ? '' : '= '}${pixels}. ${how}`, tone: '' };
}

function renderSizeField(model) {
  const size = state.size;
  const update = (patch) => {
    Object.assign(state.size, patch);
    saveSettings();
    const hint = sizeHint(selectedModel());
    const el = document.querySelector('.size-hint');
    if (el) {
      el.textContent = hint.text;
      el.dataset.tone = hint.tone;
    }
    const dpiWrap = document.querySelector('.size-dpi');
    if (dpiWrap) dpiWrap.hidden = state.size.unit === 'px';
    renderCanvasBar();
  };
  const numberInput = (key, label) =>
    h('input', {
      type: 'text',
      inputMode: 'decimal',
      placeholder: key === 'width' ? 'Width' : 'Height',
      'aria-label': label,
      value: size[key],
      oninput: (event) => {
        const clean = event.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 8);
        event.target.value = clean;
        document.querySelector('.size-preset').value = '';
        update({ [key]: clean, preset: '' });
      },
    });
  const preset = h(
    'select',
    {
      class: 'size-preset',
      'aria-label': 'Size preset',
      onchange: (event) => {
        const found = SIZE_PRESETS.find((p) => p.id === event.target.value);
        if (event.target.value === 'any') Object.assign(state.size, { preset: '', width: '', height: '' });
        else if (found) Object.assign(state.size, { preset: found.id, width: String(found.width), height: String(found.height), unit: found.unit, dpi: String(found.dpi || state.size.dpi || 300) });
        saveSettings();
        renderOptions();
        renderCanvasBar();
      },
    },
    h('option', { value: '' }, size.width || size.height ? 'Custom size' : 'Any size'),
    h('option', { value: 'any' }, 'Any size (let the model choose)'),
    SIZE_PRESETS.map((p) => h('option', { value: p.id }, p.label)),
  );
  preset.value = SIZE_PRESETS.some((p) => p.id === size.preset) ? size.preset : '';
  const unit = h(
    'select',
    { 'aria-label': 'Unit', onchange: (event) => update({ unit: event.target.value, preset: '' }) },
    h('option', { value: 'px' }, 'px'),
    h('option', { value: 'in' }, 'in'),
    h('option', { value: 'cm' }, 'cm'),
    h('option', { value: 'mm' }, 'mm'),
  );
  unit.value = size.unit;
  const dpi = h(
    'label',
    { class: 'size-dpi', hidden: size.unit === 'px', title: 'Dots per inch: how many pixels each inch becomes. 300 for print, 150 for posters, 72 to 96 for screens.' },
    h('input', {
      type: 'text',
      inputMode: 'numeric',
      'aria-label': 'DPI',
      value: size.dpi,
      oninput: (event) => {
        event.target.value = event.target.value.replace(/\D/g, '').slice(0, 4);
        update({ dpi: event.target.value, preset: '' });
      },
    }),
    ' dpi',
  );
  const hint = sizeHint(model);
  return h(
    'div',
    { class: 'size-field' },
    h('span', { class: 'size-head' }, 'Exact size'),
    h('div', { class: 'size-row' }, preset, numberInput('width', 'Width'), h('span', { class: 'size-times' }, '×'), numberInput('height', 'Height'), unit, dpi),
    h('p', { class: 'size-hint', dataset: { tone: hint.tone } }, hint.text),
  );
}

function renderOptions() {
  const model = selectedModel();
  const box = $('options');
  if (!model) {
    box.replaceChildren();
    return;
  }
  const controls = [];
  for (const def of OPTION_DEFS) {
    const values = def.values(model);
    if (!values.length) continue;
    const fallback = def.key === 'format' ? 'auto' : '';
    const autoLabel = def.key === 'format' ? `Auto (${(resolveFormat(model) || '').toUpperCase()})` : 'Default';
    const select = h(
      'select',
      {
        onchange: (event) => {
          state.options[def.key] = event.target.value;
          saveSettings();
        },
      },
      h('option', { value: fallback }, autoLabel),
      values.map((value) => h('option', { value }, def.key === 'format' ? value.toUpperCase() : value)),
    );
    select.value = state.options[def.key] || fallback;
    controls.push(h('label', { class: 'option' }, h('span', {}, def.label), select));
  }
  controls.push(renderSizeField(model));
  if (model.params.seed) {
    controls.push(
      h(
        'label',
        { class: 'option' },
        h('span', {}, 'Seed'),
        h('input', {
          type: 'text',
          inputMode: 'numeric',
          placeholder: 'Random',
          maxLength: 10,
          value: state.options.seed,
          oninput: (event) => {
            state.options.seed = event.target.value.replace(/\D/g, '');
            event.target.value = state.options.seed;
            saveSettings();
          },
        }),
      ),
    );
  }
  box.replaceChildren(...controls);
}

/* ---------- rendering: chat ---------- */

function versionMeta(version) {
  const parts = [formatLabel(version.mediaType)];
  if (version.target) {
    parts.push(formatSize(version.target) + (version.target.unit === 'px' ? '' : ` @ ${version.target.dpi} dpi`));
  } else parts.push(`${Math.round(version.width)} × ${Math.round(version.height)}`);
  if (version.source === 'manual') parts.push('edited by hand');
  else if (version.source === 'import') parts.push('imported');
  else parts.push(version.modelName);
  if (version.ms) parts.push(formatDuration(version.ms));
  if (typeof version.cost === 'number') parts.push(formatCost(version.cost));
  return parts.join(' · ');
}

function renderMessage(message) {
  if (message.role === 'user') {
    return h(
      'div',
      { class: 'msg msg-user' },
      message.thumbs?.length ? h('div', { class: 'msg-thumbs' }, message.thumbs.map((src) => h('img', { src, alt: 'Reference image' }))) : null,
      h('p', { class: 'msg-text' }, message.text),
      message.note ? h('p', { class: 'msg-note' }, message.note) : null,
    );
  }
  if (message.role === 'result') {
    const version = versionById(message.versionId);
    if (!version) return null;
    return h(
      'button',
      {
        type: 'button',
        class: `msg msg-result${version.id === state.currentId ? ' is-current' : ''}`,
        title: 'Show this version',
        onclick: () => selectVersion(version.id),
      },
      h('img', { class: 'msg-result-thumb', src: version.url, alt: '' }),
      h('span', { class: 'msg-result-text' }, h('span', { class: 'msg-result-title' }, `Version ${version.n}`), h('span', { class: 'msg-result-meta' }, versionMeta(version))),
    );
  }
  if (message.role === 'error') {
    return h(
      'div',
      { class: 'msg msg-error', role: 'alert' },
      h('p', { class: 'msg-error-title' }, message.title),
      message.message ? h('p', { class: 'msg-error-body' }, message.message) : null,
      message.hint ? h('p', { class: 'msg-error-hint' }, message.hint) : null,
      h('button', { type: 'button', class: 'btn', onclick: () => retry(message) }, message.job ? 'Retry' : 'Edit prompt'),
    );
  }
  return h('p', { class: 'msg msg-note-line' }, message.text);
}

function renderMessages() {
  const box = $('messages');
  const rows = state.messages.map(renderMessage);
  if (state.pending) {
    rows.push(
      h(
        'div',
        { class: 'msg msg-pending' },
        h('span', { class: 'pulse', 'aria-hidden': 'true' }),
        h('span', { class: 'msg-pending-text' }, `Generating with ${state.pending.modelName} · `, h('span', { dataset: { elapsed: '' } }, formatDuration(Date.now() - state.pending.startedAt))),
        h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => state.pending?.controller.abort() }, 'Cancel'),
      ),
    );
  }
  if (!rows.length) {
    rows.push(h('p', { class: 'messages-empty' }, 'Your prompts and each generated version appear here. Follow-up messages refine the image on the right.'));
  }
  box.replaceChildren(...rows);
}

function scrollMessagesToEnd() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const model = selectedModel();
  const version = currentVersion();
  const mode = effectiveMode(model);

  const followUp = $('followUp');
  followUp.hidden = !version;
  if (version) {
    const canEdit = model?.refs?.max > 0;
    const blind = !canEdit && version.source === 'import';
    const hints = {
      edit: `Sends version ${version.n} to the model as a reference, with your prompt as the instruction.`,
      combine: 'Generates again from every prompt in this thread joined into one.',
      fresh: 'Ignores the current image and starts a new thread.',
    };
    followUp.replaceChildren(
      h(
        'div',
        { class: 'segmented', role: 'radiogroup', 'aria-label': 'What the next prompt does' },
        FOLLOW_UPS.map((item) =>
          h(
            'button',
            {
              type: 'button',
              role: 'radio',
              'aria-checked': String(mode === item.value),
              disabled: item.value === 'edit' && !canEdit,
              title: item.value === 'edit' && !canEdit ? `${model?.name || 'This model'} does not take reference images` : null,
              onclick: () => {
                state.followUp = item.value;
                saveSettings();
                renderComposer();
              },
            },
            item.label,
          ),
        ),
      ),
      h('p', { class: 'followup-hint', dataset: { tone: blind ? 'error' : '' } }, blind ? `${model?.name || 'This model'} cannot see your imported image. Pick a model marked Edits to change it with a prompt.` : hints[mode]),
    );
  }

  const attachments = $('attachments');
  attachments.hidden = !state.attachments.length;
  attachments.replaceChildren(
    ...state.attachments.map((attachment) =>
      h(
        'div',
        { class: 'attachment' },
        attachment.url ? h('img', { src: attachment.url, alt: attachment.name }) : h('span', { class: 'attachment-file', title: attachment.name }, (attachment.name.split('.').pop() || 'file').slice(0, 4)),
        h('button', { type: 'button', class: 'attachment-remove', 'aria-label': `Remove ${attachment.name}`, onclick: () => removeAttachment(attachment.id) }, '×'),
      ),
    ),
  );

  $('attach').hidden = !(model?.refs?.max > 0);
  $('prompt').placeholder = version && mode !== 'fresh' ? 'Describe what to change…' : 'Describe the image you want…';

  const hint = $('composerHint');
  const problem = composerProblem();
  hint.dataset.tone = '';
  if (!state.apiKey) {
    hint.replaceChildren(h('button', { type: 'button', class: 'link', onclick: () => openKeyDialog() }, 'Add your API key'), ' to generate');
  } else if (problem) {
    hint.textContent = problem;
    hint.dataset.tone = model ? 'error' : '';
  } else {
    hint.textContent = '';
  }
  renderQuestions();
  $('askButton').disabled = state.asking || Boolean(state.pending);
  $('askButton').textContent = state.asking ? 'Thinking…' : 'Ask me first';
  $('send').disabled = Boolean(state.pending) || !model;
  $('send').textContent = state.pending ? 'Generating…' : version && mode !== 'fresh' ? 'Refine' : 'Generate';
}

function autoGrow(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight + 2, 220)}px`;
}

/* ---------- rendering: canvas ---------- */

function emptyStage() {
  const steps = [
    ['1', state.apiKey ? 'API key added' : 'Add your OpenRouter API key', !state.apiKey ? () => openKeyDialog() : null],
    ['2', 'Pick a model. The three top picks lead the list, and SVG ones return vector code', null],
    ['3', 'Describe an image, then refine it with follow-ups', null],
  ];
  return h(
    'div',
    { class: 'stage-empty' },
    h('h1', {}, 'Describe it. Get an SVG.'),
    h(
      'ol',
      { class: 'steps' },
      steps.map(([n, text, action]) =>
        h('li', {}, h('span', { class: 'step-n', 'aria-hidden': 'true' }, n), action ? h('button', { type: 'button', class: 'link', onclick: action }, text) : h('span', {}, text)),
      ),
    ),
    h('p', { class: 'import-line' }, 'Already have one? ', h('button', { type: 'button', class: 'link', onclick: () => $('importInput').click() }, 'Import an SVG'), ' and edit it with prompts.'),
    h('p', { class: 'label' }, 'Try one'),
    h(
      'div',
      { class: 'samples' },
      SAMPLE_PROMPTS.map((sample) =>
        h(
          'button',
          {
            type: 'button',
            class: 'sample',
            onclick: () => {
              const input = $('prompt');
              input.value = sample;
              autoGrow(input);
              input.focus();
            },
          },
          sample,
        ),
      ),
    ),
  );
}

function renderStage() {
  const stage = $('stage');
  const version = currentVersion();
  stage.dataset.bg = state.bg;
  stage.classList.toggle('is-busy', Boolean(state.pending));
  const children = [];
  const tiles = state.grid ? state.versions.filter((v) => v.batchId === state.grid) : [];
  const waiting = state.pending?.batchId && state.pending.batchId === state.grid ? state.pending.models.filter((m) => !state.pending.done.has(m.id)) : [];
  const src = state.pending?.partialUrl || version?.url;
  if (tiles.length + waiting.length > 1) {
    children.push(
      h(
        'div',
        { class: 'grid' },
        tiles.map((item) =>
          h(
            'button',
            { type: 'button', class: 'tile', title: 'Open this one', onclick: () => selectVersion(item.id) },
            h('img', { src: item.url, alt: `${item.modelName}: ${item.prompt}` }),
            h('span', { class: 'tile-caption' }, h('strong', {}, item.modelName), ` · ${formatLabel(item.mediaType)}${typeof item.cost === 'number' ? ` · ${formatCost(item.cost)}` : ''}`),
          ),
        ),
        waiting.map((model) => h('div', { class: 'tile is-waiting' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }), h('span', { class: 'tile-caption' }, h('strong', {}, model.name)))),
      ),
    );
  } else if (src) {
    children.push(h('div', { class: 'stage-inner' }, h('img', { class: 'art', src, alt: version?.prompt || 'Preview of the image being generated' })));
  } else if (!state.pending) {
    children.push(emptyStage());
  }
  if (state.pending) {
    children.push(
      h('div', { class: 'scanline', 'aria-hidden': 'true' }),
      h('div', { class: 'stage-status' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }), 'Generating · ', h('span', { dataset: { elapsed: '' } }, formatDuration(Date.now() - state.pending.startedAt))),
    );
  }
  stage.replaceChildren(...children);
}

function renderCode() {
  const version = currentVersion();
  const text = $('codeText');
  const empty = $('codeEmpty');
  const isSvg = version?.kind === 'svg';
  text.hidden = !isSvg;
  empty.hidden = isSvg;
  if (!isSvg) {
    empty.textContent = version
      ? `Version ${version.n} is a ${formatLabel(version.mediaType)} image, so there is no code to show. Models marked SVG return vector code you can read, edit and download.`
      : 'SVG code appears here once you generate with a model marked SVG.';
    $('codeInfo').textContent = '';
    $('codeError').textContent = '';
    $('codeApply').disabled = true;
    $('codeRevert').disabled = true;
    state.codeFor = null;
    return;
  }
  if (state.codeFor !== version.id) {
    text.value = version.svg;
    state.codeFor = version.id;
    $('codeError').textContent = '';
  }
  updateCodeBar();
}

function updateCodeBar() {
  const version = currentVersion();
  if (version?.kind !== 'svg') return;
  const dirty = $('codeText').value !== version.svg;
  $('codeApply').disabled = !dirty;
  $('codeRevert').disabled = !dirty;
  $('codeInfo').textContent = `${formatBytes(new Blob([$('codeText').value]).size)}${dirty ? ' · edited' : ''}`;
}

function applyCode() {
  const base = currentVersion();
  if (base?.kind !== 'svg') return;
  let fields;
  try {
    fields = svgVersionFields($('codeText').value);
  } catch (error) {
    $('codeError').textContent = error.message;
    return;
  }
  const version = addVersion({ ...fields, prompt: base.prompt, lineage: base.lineage, modelId: base.modelId, modelName: base.modelName, cost: null, ms: 0, source: 'manual' });
  state.messages.push({ id: uid(), role: 'result', versionId: version.id });
  saveSession();
  renderAll();
  scrollMessagesToEnd();
  toast(`Saved your edit as version ${version.n}.`);
}

function renderVersions() {
  const strip = $('versions');
  strip.hidden = !state.versions.length;
  const version = currentVersion();
  strip.replaceChildren(
    h('p', { class: 'versions-caption' }, version ? `v${version.n} · ${versionMeta(version)} · ${formatBytes(version.bytes)}` : ''),
    h(
      'div',
      { class: 'versions-row', role: 'listbox', 'aria-label': 'Versions' },
      state.versions.map((item) =>
        h(
          'button',
          {
            type: 'button',
            class: 'version',
            role: 'option',
            'aria-selected': String(item.id === state.currentId),
            title: `Version ${item.n}: ${item.prompt}`.slice(0, 200),
            onclick: () => selectVersion(item.id),
          },
          h('img', { src: item.url, alt: '' }),
          h('span', { class: 'version-n' }, `v${item.n}`),
        ),
      ),
    ),
  );
  strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderCanvasBar() {
  const version = currentVersion();
  const isSvg = version?.kind === 'svg';
  const showCode = state.view === 'code';
  $('tabPreview').setAttribute('aria-selected', String(!showCode));
  $('tabCode').setAttribute('aria-selected', String(showCode));
  $('stage').hidden = showCode;
  $('codeView').hidden = !showCode;
  $('swatches').hidden = showCode;
  for (const swatch of document.querySelectorAll('.swatch')) {
    swatch.setAttribute('aria-pressed', String(swatch.dataset.bg === state.bg));
  }
  $('copyCode').disabled = !isSvg;
  $('downloadSvg').disabled = !isSvg;
  $('downloadPng').disabled = !version;
  const exact = $('pngExact');
  exact.hidden = !version?.target;
  if (version?.target) {
    exact.textContent = `Exact ${version.target.px.width} × ${version.target.px.height} px`;
    $('pngSize').value = 'exact';
  } else {
    $('pngSize').value = String(state.pngSize);
  }
  $('pngSize').disabled = !version || (!isSvg && !version.target);
  const noCode = version && !isSvg ? 'This version is a raster image. Pick a model marked SVG for code.' : '';
  $('copyCode').title = noCode;
  $('downloadSvg').title = noCode;
  $('pngSize').title = version && !isSvg ? 'Raster images download at their original size.' : '';
  const inBatch = version?.batchId && state.versions.filter((v) => v.batchId === version.batchId).length > 1;
  $('showGrid').hidden = !inBatch || Boolean(state.grid) || showCode;
}

function renderAll() {
  renderTabs();
  renderKeyChip();
  renderModelButton();
  renderMessages();
  renderComposer();
  renderCanvasBar();
  renderStage();
  if (state.view === 'code') renderCode();
  renderVersions();
}

/* ---------- downloads ---------- */

/** PNG at exactly the requested pixels, the image fitted inside without cropping, with its DPI recorded. */
async function exactPng(version) {
  const { px, unit, dpi } = version.target;
  const fit = fitContain(version.width, version.height, px.width, px.height);
  let source;
  if (version.kind === 'svg') {
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizedSvg(version.svg, fit.width, fit.height))}`;
    source = await loadImage(url);
  } else {
    source = await loadImage(version.url);
  }
  const canvas = document.createElement('canvas');
  canvas.width = px.width;
  canvas.height = px.height;
  canvas.getContext('2d').drawImage(source, fit.x, fit.y, fit.width, fit.height);
  const blob = await canvasToBlob(canvas);
  const bytes = setPngDpi(new Uint8Array(await blob.arrayBuffer()), unit === 'px' ? 72 : dpi);
  return new Blob([bytes], { type: 'image/png' });
}

async function downloadPng() {
  const version = currentVersion();
  if (!version) return;
  try {
    let blob;
    if ($('pngSize').value === 'exact' && version.target) {
      blob = await exactPng(version);
    } else if (version.kind === 'svg') {
      const size = fitWithin(version.width, version.height, Number($('pngSize').value) || state.pngSize);
      blob = await canvasToBlob(await svgToCanvas(version.svg, size.width, size.height));
    } else if (version.mediaType === 'image/png') {
      blob = version.blob;
    } else {
      const img = await loadImage(version.url);
      blob = await canvasToBlob(drawToCanvas(img, img.naturalWidth, img.naturalHeight));
    }
    saveBlob(blob, `${fileBase(version)}.png`);
  } catch (error) {
    toast(`PNG export failed: ${error.message}`);
  }
}

function downloadSvg() {
  const version = currentVersion();
  if (version?.kind !== 'svg') return;
  saveBlob(new Blob([version.svg], { type: 'image/svg+xml' }), `${fileBase(version)}.svg`);
}

async function copyCode() {
  const version = currentVersion();
  if (version?.kind !== 'svg') return;
  try {
    await navigator.clipboard.writeText(version.svg);
    toast('SVG code copied.');
  } catch {
    toast('Copying was blocked. Open the Code tab and copy from there.');
  }
}

/* ---------- events ---------- */

function bindEvents() {
  $('keyButton').addEventListener('click', () => openKeyDialog());
  $('keyCancel').addEventListener('click', () => $('keyDialog').close());
  $('keyForget').addEventListener('click', forgetKey);
  $('keyToggle').addEventListener('click', () => {
    const reveal = $('keyInput').type === 'password';
    $('keyInput').type = reveal ? 'text' : 'password';
    $('keyToggle').textContent = reveal ? 'Hide' : 'Show';
    $('keyToggle').setAttribute('aria-pressed', String(reveal));
  });
  $('keyForm').addEventListener('submit', (event) => {
    event.preventDefault();
    saveKey();
  });
  $('newTab').addEventListener('click', newTab);
  $('previousButton').addEventListener('click', () => ($('previousPanel').hidden ? openPreviousPanel() : closePreviousPanel()));

  $('modelButton').addEventListener('click', () => ($('modelPanel').hidden ? openModelPanel() : closeModelPanel()));
  $('modelSearch').addEventListener('input', () => {
    state.activeOption = 0;
    renderModelList();
  });
  $('svgOnly').addEventListener('change', (event) => {
    state.svgOnly = event.target.checked;
    state.activeOption = 0;
    saveSettings();
    renderModelList();
  });
  $('multiPick').addEventListener('change', (event) => {
    state.multi = event.target.checked;
    if (!state.multi) state.extraIds = [];
    setModel(state.modelId);
    renderModelList();
    if (state.multi) toast('Click each model you want. The same prompt runs on all of them.');
  });
  $('askButton').addEventListener('click', askQuestions);
  $('showGrid').addEventListener('click', () => {
    state.grid = currentVersion()?.batchId || null;
    state.view = 'preview';
    renderAll();
  });
  $('modelSearch').addEventListener('keydown', (event) => {
    const models = visibleModels();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!models.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      state.activeOption = (state.activeOption + step + models.length) % models.length;
      renderModelList();
      $('modelList').querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const model = models[state.activeOption]?.model;
      if (model) {
        chooseModel(model.id);
        if (!state.multi) $('modelButton').focus();
      }
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('modelPanel').hidden) {
      closeModelPanel();
      $('modelButton').focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!$('modelPanel').hidden && !event.target.closest('.model-field')) closeModelPanel();
    if (!$('previousPanel').hidden && !event.target.closest('.previous-field')) closePreviousPanel();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('previousPanel').hidden) {
      closePreviousPanel();
      $('previousButton').focus();
    }
  });
  // Keep the draft prompt with its tab.
  let draftTimer = 0;
  $('prompt').addEventListener('input', () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      saveSession();
    }, 600);
  });

  const prompt = $('prompt');
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    submitPrompt();
  });
  prompt.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submitPrompt();
    }
  });
  prompt.addEventListener('input', () => autoGrow(prompt));
  prompt.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    const svg = files.find(isSvgFile);
    if (svg) {
      event.preventDefault();
      importFile(svg);
    } else if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  });
  $('importButton').addEventListener('click', () => $('importInput').click());
  $('importInput').addEventListener('change', (event) => {
    importFile(event.target.files[0]);
    event.target.value = '';
  });
  // Dropping a file on the image side imports it; an SVG dropped anywhere is imported too.
  document.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    const files = [...(event.dataTransfer?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    const svg = files.find(isSvgFile);
    if (svg) importFile(svg);
    else if (event.target.closest?.('#chat')) addFiles(files);
    else importFile(files[0]);
  });
  $('attach').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (event) => {
    addFiles([...event.target.files]);
    event.target.value = '';
  });

  $('tabPreview').addEventListener('click', () => {
    state.view = 'preview';
    renderCanvasBar();
  });
  $('tabCode').addEventListener('click', () => {
    state.view = 'code';
    renderCanvasBar();
    renderCode();
  });
  for (const swatch of document.querySelectorAll('.swatch')) {
    swatch.addEventListener('click', () => {
      state.bg = swatch.dataset.bg;
      saveSettings();
      renderCanvasBar();
      renderStage();
    });
  }
  $('pngSize').addEventListener('change', (event) => {
    if (event.target.value === 'exact') return;
    state.pngSize = Number(event.target.value);
    saveSettings();
  });
  $('downloadPng').addEventListener('click', downloadPng);
  $('downloadSvg').addEventListener('click', downloadSvg);
  $('copyCode').addEventListener('click', copyCode);
  $('codeText').addEventListener('input', () => {
    $('codeError').textContent = '';
    updateCodeBar();
  });
  $('codeApply').addEventListener('click', applyCode);
  $('codeRevert').addEventListener('click', () => {
    state.codeFor = null;
    renderCode();
  });
}

async function init() {
  loadSettings();
  bindEvents();
  renderAll();
  renderOptions();
  await restoreSessions();
  renderAll();
  scrollMessagesToEnd();
  loadModels();
  refreshKeyInfo();
}

init();
