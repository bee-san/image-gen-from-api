// Pure logic for Plotter. No DOM access in here, so it runs under `node --test` too.

export const API_BASE = 'https://openrouter.ai/api/v1';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const UNIT_PX = { px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 };

// Tried in order when nothing is saved: vector models that need no reference image.
const PREFERRED_MODELS = ['recraft/recraft-v4.1-vector', 'recraft/recraft-v4-vector'];

// The three models to reach for first. Each slot lists ids newest-first so the
// pick survives a model being renamed or retired.
const TOP_PICKS = [
  { why: 'Best for SVG — returns real vector code', ids: ['recraft/recraft-v4.1-vector', 'recraft/recraft-v4-vector'] },
  {
    why: "Google's best all-rounder for pictures and edits",
    ids: ['google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image', 'google/gemini-3.1-flash-image', 'google/gemini-2.5-flash-image'],
  },
  {
    why: 'Best at text, layouts and following detailed prompts',
    ids: ['openai/gpt-image-2.6-sunburst', 'openai/gpt-image-2.5-sunburst', 'openai/gpt-image-2', 'openai/gpt-5-image'],
  },
];

/* ---------- model catalogue ---------- */

/** Catalogue entries this app lists: every image model except Anthropic's, which does not make images. */
export function isListedModel(raw) {
  return Boolean(raw?.id) && !/^anthropic\//i.test(String(raw.id));
}

/** The recommended models that are currently available, as [{ model, why }]. */
export function topPicks(models) {
  const byId = new Map(models.map((m) => [m.id, m]));
  const picks = [];
  for (const slot of TOP_PICKS) {
    const id = slot.ids.find((candidate) => byId.has(candidate));
    if (id) picks.push({ model: byId.get(id), why: slot.why });
  }
  return picks;
}

/** Flatten an entry of GET /images/models into what the UI needs. */
export function describeModel(raw) {
  const sp = raw.supported_parameters || {};
  const enumOf = (key) =>
    sp[key]?.type === 'enum' && Array.isArray(sp[key].values) ? sp[key].values.map(String) : [];
  const fullName = String(raw.name || raw.id);
  const split = fullName.indexOf(': ');
  const formats = enumOf('output_format');
  const refs = sp.input_references;
  return {
    id: String(raw.id),
    name: split > 0 ? fullName.slice(split + 2) : fullName,
    vendor: split > 0 ? fullName.slice(0, split) : String(raw.id).split('/')[0],
    description: String(raw.description || ''),
    created: Number(raw.created) || 0,
    free: String(raw.id).endsWith(':free'),
    formats,
    svg: formats.includes('svg'),
    refs: refs
      ? {
          min: Number(refs.min) || 0,
          max: refs.type === 'boolean' ? 1 : Number(refs.max) || 0,
          minEdge: Number(refs.min_edge) || 0,
          maxPixels: Number(refs.max_pixels) || 0,
        }
      : null,
    streaming: Boolean(raw.supports_streaming),
    params: {
      aspect_ratio: enumOf('aspect_ratio'),
      resolution: enumOf('resolution'),
      quality: enumOf('quality'),
      background: enumOf('background'),
      seed: Boolean(sp.seed),
      size: Boolean(sp.size),
    },
  };
}

/** Vector models first, newest first within each group. */
export function sortModels(models) {
  return [...models].sort(
    (a, b) => Number(b.svg) - Number(a.svg) || b.created - a.created || a.name.localeCompare(b.name),
  );
}

export function pickDefaultModel(models, savedId) {
  const byId = new Map(models.map((m) => [m.id, m]));
  if (savedId && byId.has(savedId)) return byId.get(savedId);
  for (const id of PREFERRED_MODELS) if (byId.has(id)) return byId.get(id);
  return models.find((m) => m.svg && !(m.refs?.min > 0)) || models.find((m) => m.svg) || models[0] || null;
}

export function filterModels(models, query, { svgOnly = false } = {}) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((m) => {
    if (svgOnly && !m.svg) return false;
    const haystack = `${m.name} ${m.vendor} ${m.id}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

/* ---------- requests ---------- */

/** 'auto' prefers SVG, then PNG; returns null when the model has no format switch. */
export function resolveFormat(model, choice = 'auto') {
  if (choice && choice !== 'auto') return model.formats.includes(choice) ? choice : resolveFormat(model);
  if (model.formats.includes('svg')) return 'svg';
  if (model.formats.includes('png')) return 'png';
  return null;
}

/** Body for POST /images. Only sends parameters the model advertises. */
export function buildImageRequest({ model, prompt, options = {}, references = [], stream = false }) {
  const body = { model: model.id, prompt };
  for (const key of ['aspect_ratio', 'resolution', 'quality', 'background']) {
    const value = options[key];
    if (value && model.params[key].includes(value)) body[key] = value;
  }
  const target = options.target;
  if (target?.width && target?.height) {
    // An exact size wins over the aspect and resolution menus.
    delete body.aspect_ratio;
    delete body.resolution;
    if (model.params.size) body.size = `${target.width}x${target.height}`;
    else {
      const ratio = closestAspect(target.width, target.height, model.params.aspect_ratio);
      const tier = resolutionFor(Math.max(target.width, target.height), model.params.resolution);
      if (ratio) body.aspect_ratio = ratio;
      if (tier) body.resolution = tier;
    }
  }
  let format = resolveFormat(model, options.format);
  if (body.background === 'transparent' && format === 'jpeg') {
    format = ['png', 'webp'].find((f) => model.formats.includes(f)) || format;
  }
  if (format) body.output_format = format;
  const seed = String(options.seed ?? '').trim();
  if (model.params.seed && /^\d{1,10}$/.test(seed)) body.seed = Number(seed);
  const refs = references.slice(0, model.refs?.max ?? 0);
  if (refs.length) {
    body.input_references = refs.map((url) => ({ type: 'image_url', image_url: { url } }));
  }
  if (stream && model.streaming) body.stream = true;
  return body;
}

/** Join a chain of prompts into one natural-language prompt. */
export function joinPrompts(parts) {
  const clean = parts.map((p) => String(p || '').trim()).filter(Boolean);
  return clean
    .map((p, i) => (i < clean.length - 1 && !/[.!?…:;,]$/.test(p) ? `${p}.` : p))
    .join(' ');
}

/* ---------- sizes ---------- */

/** Units for an exact output size, with how many of each fit in an inch. */
export const SIZE_UNITS = { px: 0, in: 1, cm: 2.54, mm: 25.4 };
export const MAX_SIDE_PX = 16384;
const RESOLUTION_PX = { 512: 512, 768: 768, '1K': 1024, '1.5K': 1536, '2K': 2048, '2.5K': 2560, '3.5K': 3584, '4K': 4096, '8K': 8192 };

export const SIZE_PRESETS = [
  { id: 'square', label: 'Square 1024 px', width: 1024, height: 1024, unit: 'px' },
  { id: 'icon', label: 'App icon 512 px', width: 512, height: 512, unit: 'px' },
  { id: 'hd', label: 'Full HD 1920 × 1080 px', width: 1920, height: 1080, unit: 'px' },
  { id: 'og', label: 'Social card 1200 × 630 px', width: 1200, height: 630, unit: 'px' },
  { id: 'portrait', label: 'Portrait post 1080 × 1350 px', width: 1080, height: 1350, unit: 'px' },
  { id: 'a4', label: 'A4 210 × 297 mm', width: 210, height: 297, unit: 'mm', dpi: 300 },
  { id: 'letter', label: 'US Letter 8.5 × 11 in', width: 8.5, height: 11, unit: 'in', dpi: 300 },
  { id: 'card', label: 'Business card 3.5 × 2 in', width: 3.5, height: 2, unit: 'in', dpi: 300 },
  { id: 'tcg-us', label: 'Trading card, US size 63 × 88 mm', width: 63, height: 88, unit: 'mm', dpi: 300 },
  { id: 'tcg-jp', label: 'Trading card, Japan size 59 × 86 mm', width: 59, height: 86, unit: 'mm', dpi: 300 },
  { id: 'poster', label: 'Poster 18 × 24 in', width: 18, height: 24, unit: 'in', dpi: 150 },
];

/**
 * Turn a size in px, in, cm or mm into whole pixels.
 * Returns { width, height } or { error } when the numbers cannot work.
 */
export function sizeToPixels({ width, height, unit = 'px', dpi = 300 } = {}) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0)) return { error: 'Enter a width and a height.' };
  if (!(unit in SIZE_UNITS)) return { error: 'Pick a unit.' };
  const perInch = SIZE_UNITS[unit];
  const density = Number(dpi);
  if (perInch && !(density >= 10 && density <= 2400)) return { error: 'DPI must be between 10 and 2400.' };
  const scale = perInch ? density / perInch : 1;
  const px = { width: Math.round(w * scale), height: Math.round(h * scale) };
  if (px.width < 1 || px.height < 1) return { error: 'That is smaller than one pixel.' };
  if (px.width > MAX_SIDE_PX || px.height > MAX_SIDE_PX) return { error: `Each side can be at most ${MAX_SIDE_PX} px.` };
  return px;
}

function ratioValue(text) {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(text));
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : 0;
}

/** The supported aspect ratio closest to width:height, or null. */
export function closestAspect(width, height, values = []) {
  const want = Math.log(width / height);
  let best = null;
  let bestDiff = Infinity;
  for (const value of values) {
    const r = ratioValue(value);
    if (!r) continue;
    const diff = Math.abs(Math.log(r) - want);
    if (diff < bestDiff) [best, bestDiff] = [value, diff];
  }
  return best;
}

/** The smallest supported resolution tier that covers `edge` pixels, else the largest. */
export function resolutionFor(edge, values = []) {
  const known = values.filter((v) => RESOLUTION_PX[v]).sort((a, b) => RESOLUTION_PX[a] - RESOLUTION_PX[b]);
  return known.find((v) => RESOLUTION_PX[v] >= edge) || known.at(-1) || null;
}

/** Where to draw a (w, h) image inside a (W, H) box so it fits without cropping. */
export function fitContain(width, height, boxWidth, boxHeight) {
  const scale = Math.min(boxWidth / width, boxHeight / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return { x: Math.round((boxWidth - w) / 2), y: Math.round((boxHeight - h) / 2), width: w, height: h };
}

/** Format a size for people: "3.5 × 2 in", "1024 × 1024 px". */
export function formatSize({ width, height, unit = 'px' }) {
  const n = (v) => String(Math.round(Number(v) * 1000) / 1000);
  return `${n(width)} × ${n(height)} ${unit}`;
}

/** SVG width/height attribute for a size: plain numbers for px, units otherwise. */
export function svgLength(value, unit) {
  const n = String(Math.round(Number(value) * 10000) / 10000);
  return unit === 'px' ? n : `${n}${unit}`;
}

let crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Record a DPI in a PNG (its pHYs chunk), so print software knows the physical size. */
export function setPngDpi(bytes, dpi) {
  const isPng = bytes.length > 33 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[12] === 0x49 && bytes[13] === 0x48;
  if (!isPng || !(dpi > 0)) return bytes;
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4);
  view.setUint32(8, ppm);
  view.setUint32(12, ppm);
  chunk[16] = 1;
  view.setUint32(17, crc32(chunk.subarray(4, 17)));
  // Drop any pHYs already there, then put ours straight after IHDR.
  const parts = [bytes.subarray(0, 33), chunk];
  let i = 33;
  while (i + 12 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + i).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
    if (type !== 'pHYs') parts.push(bytes.subarray(i, i + 12 + len));
    i += 12 + len;
  }
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/* ---------- clarifying questions ---------- */

// A fast, cheap chat model writes the questions; the second id is a fallback.
export const QUESTION_MODELS = ['~deepseek/deepseek-flash-latest', 'deepseek/deepseek-v4.1-flash'];
export const MAX_QUESTIONS = 3;

/** Body for POST /chat/completions that asks for a few clarifying questions. */
export function buildQuestionRequest(prompt, { editing = false } = {}) {
  const system = [
    'You help someone write a prompt for an AI image generator.',
    editing
      ? 'They are describing a change to an image they already have. Ask only about details of that change.'
      : 'Read their prompt and find the important visual details it leaves open, such as colours, art style, background, composition, mood, or exact text to show.',
    `Ask at most ${MAX_QUESTIONS} short questions, the ones that matter most. Never ask about something the prompt already states. If the prompt is already specific, ask fewer, or none.`,
    'Give each question a one or two word label and 2 to 4 short suggested answers.',
    'Reply with JSON only, in this shape: {"questions":[{"label":"Colours","question":"What colour palette?","options":["Warm oranges","Cool blues","Black and white"]}]}',
  ].join(' ');
  return {
    models: QUESTION_MODELS,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    response_format: { type: 'json_object' },
    reasoning: { effort: 'none' },
    temperature: 0.4,
    max_tokens: 600,
  };
}

/** Read the model's reply into at most MAX_QUESTIONS clean questions. Throws when it is not JSON. */
export function parseQuestions(content) {
  const text = String(content ?? '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The question model did not reply with JSON.');
  const json = JSON.parse(text.slice(start, end + 1));
  const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const questions = [];
  for (const item of Array.isArray(json.questions) ? json.questions : []) {
    const question = clean(item?.question, 160);
    if (!question) continue;
    const options = (Array.isArray(item.options) ? item.options : []).map((o) => clean(o, 60)).filter(Boolean).slice(0, 4);
    questions.push({ label: clean(item.label, 30).replace(/[:.]+$/, '') || 'Detail', question, options });
    if (questions.length === MAX_QUESTIONS) break;
  }
  return questions;
}

/** Fold the answers into the prompt as plain extra sentences. */
export function applyAnswers(prompt, answered) {
  const extras = answered
    .map((item) => ({ label: item.label, answer: String(item.answer || '').trim() }))
    .filter((item) => item.answer)
    .map((item) => `${item.label}: ${item.answer}`);
  return joinPrompts([prompt, ...extras]);
}

/* ---------- responses ---------- */

export function b64ToBytes(b64) {
  let s = String(b64 || '').trim();
  if (s.startsWith('data:')) s = s.slice(s.indexOf(',') + 1);
  s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function bytesToText(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

/** Work out the image type from its first bytes. */
export function sniffMediaType(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length > 11 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  const head = bytesToText(b.subarray(0, 65536)).replace(/^﻿/, '').trimStart();
  if (head.startsWith('<') && /<svg[\s>]/.test(head)) return 'image/svg+xml';
  return null;
}

function cleanMediaType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  return type === 'image/jpg' ? 'image/jpeg' : type;
}

/** Normalise one image entry ({b64_json|url, media_type}) from the API. */
export function parseImageEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const declared = cleanMediaType(entry.media_type);
  if (entry.b64_json) {
    const bytes = b64ToBytes(entry.b64_json);
    return { bytes, mediaType: sniffMediaType(bytes) || declared || 'image/png' };
  }
  if (entry.url) return { url: String(entry.url), mediaType: declared || null };
  return null;
}

/** Normalise the JSON body of a buffered POST /images response. */
export function parseImageResult(json) {
  const items = (Array.isArray(json?.data) ? json.data : []).map(parseImageEntry).filter(Boolean);
  return { items, usage: json?.usage || null };
}

/** Turn an error response into something a person can act on. */
export function describeApiError(status, body, retryAfter) {
  const err = body && typeof body === 'object' ? body.error : null;
  const meta = (err && typeof err === 'object' && err.metadata) || {};
  let message = typeof err === 'string' ? err : String(err?.message || '');
  const raw = typeof meta.raw === 'string' ? meta.raw : '';
  if (raw && raw !== message) message = message ? `${message} — ${raw}` : raw;
  let title = `Request failed (HTTP ${status})`;
  let hint = '';
  let retryable = false;
  if (status === 400) {
    title = 'The model rejected this request';
    hint = 'Check the options. Not every model accepts every setting.';
  } else if (status === 401) {
    title = 'API key not accepted';
    hint = 'Check the key, or create a new one at openrouter.ai/settings/keys.';
  } else if (status === 402) {
    title = 'Not enough credits';
    retryable = meta.limit_source === 'openrouter_in_flight_budget';
    hint = retryable
      ? 'Earlier requests are still settling. Wait a moment and retry.'
      : 'Add credits at openrouter.ai/settings/credits.';
  } else if (status === 403) {
    title = 'Request not allowed';
    hint = meta.limit_source === 'openrouter_key_limit'
      ? "This key's spending limit is used up."
      : 'The key may be restricted, or the prompt was flagged by moderation.';
  } else if (status === 404) {
    title = 'Model not available';
    hint = 'It may have been retired or is blocked by your privacy settings. Pick another model.';
  } else if (status === 408 || status === 504 || status === 524) {
    title = 'The request timed out';
    retryable = true;
  } else if (status === 413) {
    title = 'Reference image too large';
    hint = 'Attach a smaller image.';
  } else if (status === 429) {
    title = 'Rate limited';
    retryable = true;
    hint = retryAfter ? `Try again in ${retryAfter}s.` : 'Wait a moment and retry.';
  } else if (status >= 500) {
    title = 'The provider could not generate this image';
    retryable = true;
    hint = 'Failed generations are not billed. Retry, or pick another model.';
  }
  return { status, title, message, hint, retryable };
}

/**
 * Incremental parser for the server-sent events of a streamed generation.
 * Calls onEvent with each decoded `data:` payload; ignores comments and [DONE].
 */
export function createSseParser(onEvent) {
  let buffer = '';
  let scanned = 0;
  let count = 0;
  const handle = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    count++;
    onEvent(event);
  };
  return {
    push(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n', scanned)) >= 0) {
        handle(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        scanned = 0;
      }
      scanned = buffer.length;
    },
    flush() {
      if (buffer) handle(buffer);
      buffer = '';
      scanned = 0;
    },
    get count() {
      return count;
    },
  };
}

/* ---------- SVG source ---------- */

/** Locate the root <svg ...> open tag, skipping the prolog, doctype and comments. */
function rootTag(svg) {
  let i = 0;
  for (;;) {
    while (i < svg.length && /\s/.test(svg[i])) i++;
    let close = null;
    if (svg.startsWith('<?', i)) close = '?>';
    else if (svg.startsWith('<!--', i)) close = '-->';
    else if (svg.startsWith('<!', i)) close = '>';
    if (!close) break;
    const end = svg.indexOf(close, i);
    if (end < 0) return null;
    i = end + close.length;
  }
  if (!/^<svg[\s>/]/.test(svg.slice(i, i + 5))) return null;
  let quote = null;
  for (let j = i + 4; j < svg.length; j++) {
    const c = svg[j];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return { start: i, end: j + 1, text: svg.slice(i, j + 1) };
  }
  return null;
}

function parseAttrs(tagText) {
  const attrs = new Map();
  const re = /([^\s=<>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tagText))) attrs.set(m[1], m[2] ?? m[3] ?? '');
  return attrs;
}

function rewriteRoot(svg, mutate) {
  const tag = rootTag(svg);
  if (!tag) return svg;
  const attrs = parseAttrs(tag.text);
  mutate(attrs);
  let out = '<svg';
  for (const [name, value] of attrs) {
    out += value.includes('"') ? ` ${name}='${value}'` : ` ${name}="${value}"`;
  }
  out += /\/\s*>$/.test(tag.text) ? '/>' : '>';
  return svg.slice(0, tag.start) + out + svg.slice(tag.end);
}

function toPx(value) {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(String(value ?? ''));
  if (!m) return 0;
  const unit = m[2].toLowerCase() || 'px';
  const px = Number(m[1]) * (UNIT_PX[unit] || 0);
  return px > 0 && Number.isFinite(px) ? px : 0;
}

function parseViewBox(value) {
  const parts = String(value ?? '').trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts[2] > 0 && parts[3] > 0 ? parts : null;
}

/**
 * Make SVG source loadable as a standalone image: strip a BOM and stray
 * whitespace, and add the namespace declarations an <img> needs.
 * Returns null when there is no root <svg> element.
 */
export function normalizeSvg(text) {
  const svg = String(text ?? '').replace(/^﻿/, '').trim();
  const tag = rootTag(svg);
  if (!tag) return null;
  const attrs = parseAttrs(tag.text);
  const needsNs = !attrs.has('xmlns');
  const needsXlink = !attrs.has('xmlns:xlink') && /\sxlink:[a-z]+\s*=/.test(svg);
  if (!needsNs && !needsXlink) return svg;
  return rewriteRoot(svg, (a) => {
    if (needsNs) a.set('xmlns', SVG_NS);
    if (needsXlink) a.set('xmlns:xlink', XLINK_NS);
  });
}

/** Intrinsic size in CSS pixels, from width/height and falling back to the viewBox. */
export function svgDimensions(svg) {
  const tag = rootTag(String(svg ?? ''));
  if (!tag) return null;
  const attrs = parseAttrs(tag.text);
  const viewBox = parseViewBox(attrs.get('viewBox'));
  let width = toPx(attrs.get('width'));
  let height = toPx(attrs.get('height'));
  if (viewBox) {
    if (width && !height) height = (width * viewBox[3]) / viewBox[2];
    else if (height && !width) width = (height * viewBox[2]) / viewBox[3];
    else if (!width && !height) [width, height] = [viewBox[2], viewBox[3]];
  }
  return { width: width || 300, height: height || 150, viewBox };
}

/** The same drawing with explicit pixel width/height, so it rasterises at that size. */
export function sizedSvg(svg, width, height) {
  const dims = svgDimensions(svg);
  if (!dims) return svg;
  return rewriteRoot(svg, (attrs) => {
    if (!dims.viewBox) attrs.set('viewBox', `0 0 ${dims.width} ${dims.height}`);
    attrs.set('width', String(width));
    attrs.set('height', String(height));
  });
}

/** Scale (w, h) so the longer edge equals `edge`. */
export function fitWithin(width, height, edge) {
  const scale = edge / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Pixel size for a reference image: longer edge at most `maxEdge`, shorter edge
 * at least the model's minimum, total pixels within the model's maximum.
 */
export function referenceSize(width, height, { minEdge = 0, maxPixels = 0 } = {}, maxEdge = 1536) {
  let scale = Math.min(1, maxEdge / Math.max(width, height));
  if (maxPixels && width * height * scale * scale > maxPixels) {
    scale = Math.sqrt(maxPixels / (width * height));
  }
  if (minEdge && Math.min(width, height) * scale < minEdge) {
    scale = minEdge / Math.min(width, height);
  }
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/* ---------- formatting ---------- */

export function slugify(text, max = 48) {
  const slug = String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return slug || 'image';
}

export function extensionFor(mediaType) {
  return (
    { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[
      mediaType
    ] || 'img'
  );
}

export function formatLabel(mediaType) {
  return extensionFor(mediaType).toUpperCase().replace('JPG', 'JPEG').replace('IMG', 'Image');
}

export function formatCost(cost) {
  const n = Number(cost);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n === 0) return '$0';
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3).replace(/0$/, '')}`;
  return `$${n.toPrecision(2).replace(/\.?0+$/, '')}`;
}

export function formatDuration(ms) {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
