import test from 'node:test';
import assert from 'node:assert/strict';
import * as lib from '../assets/lib.js';

const rawVector = {
  id: 'recraft/recraft-v4.1-vector',
  name: 'Recraft: Recraft V4.1 Vector',
  created: 1778707392,
  supported_parameters: {
    aspect_ratio: { type: 'enum', values: ['1:1', '16:9', 'auto'] },
    output_format: { type: 'enum', values: ['svg'] },
    input_references: { type: 'range', min: 0, max: 1, min_edge: 256 },
  },
  supports_streaming: false,
};
const rawRaster = {
  id: 'openai/gpt-image-2',
  name: 'OpenAI: GPT Image 2',
  created: 1782264714,
  supported_parameters: {
    aspect_ratio: { type: 'enum', values: ['1:1', '3:2'] },
    output_format: { type: 'enum', values: ['png', 'jpeg', 'webp'] },
    background: { type: 'enum', values: ['auto', 'transparent', 'opaque'] },
    quality: { type: 'enum', values: ['auto', 'low', 'high'] },
    input_references: { type: 'range', min: 0, max: 16 },
    seed: { type: 'boolean' },
  },
  supports_streaming: true,
};
const rawBare = { id: 'recraft/recraft-v2', name: 'Recraft: Recraft V2', created: 1796334893, supported_parameters: {} };
const rawNeedsRef = {
  id: 'recraft/recraft-v4-styles-vector',
  name: 'Recraft: Recraft V4 Styles Vector',
  created: 1787742635,
  supported_parameters: {
    output_format: { type: 'enum', values: ['svg'] },
    input_references: { type: 'range', min: 1, max: 10, min_edge: 256 },
  },
};

const vector = lib.describeModel(rawVector);
const raster = lib.describeModel(rawRaster);
const bare = lib.describeModel(rawBare);
const needsRef = lib.describeModel(rawNeedsRef);

test('describeModel flattens capabilities', () => {
  assert.equal(vector.name, 'Recraft V4.1 Vector');
  assert.equal(vector.vendor, 'Recraft');
  assert.equal(vector.svg, true);
  assert.deepEqual(vector.refs, { min: 0, max: 1, minEdge: 256, maxPixels: 0 });
  assert.equal(raster.svg, false);
  assert.equal(raster.streaming, true);
  assert.equal(raster.params.seed, true);
  assert.equal(bare.refs, null);
  assert.deepEqual(bare.formats, []);
});

test('sortModels puts vector models first, newest first', () => {
  const sorted = lib.sortModels([bare, raster, vector, needsRef]).map((m) => m.id);
  assert.deepEqual(sorted, [needsRef.id, vector.id, bare.id, raster.id]);
});

test('pickDefaultModel prefers saved, then a vector model without required references', () => {
  const all = lib.sortModels([bare, raster, vector, needsRef]);
  assert.equal(lib.pickDefaultModel(all, raster.id).id, raster.id);
  assert.equal(lib.pickDefaultModel(all, 'gone/model').id, vector.id);
  assert.equal(lib.pickDefaultModel([needsRef, raster], null).id, needsRef.id);
  assert.equal(lib.pickDefaultModel([raster, bare], null).id, raster.id);
  assert.equal(lib.pickDefaultModel([], null), null);
});

test('filterModels matches every word and honours svgOnly', () => {
  const all = [bare, raster, vector, needsRef];
  assert.deepEqual(lib.filterModels(all, 'recraft vector').map((m) => m.id), [vector.id, needsRef.id]);
  assert.deepEqual(lib.filterModels(all, 'GPT').map((m) => m.id), [raster.id]);
  assert.equal(lib.filterModels(all, '', { svgOnly: true }).length, 2);
});

test('buildImageRequest prefers SVG and only sends supported options', () => {
  const body = lib.buildImageRequest({
    model: vector,
    prompt: 'a fox',
    options: { format: 'auto', aspect_ratio: '16:9', quality: 'high', background: 'transparent', seed: '7' },
  });
  assert.deepEqual(body, {
    model: vector.id,
    prompt: 'a fox',
    aspect_ratio: '16:9',
    output_format: 'svg',
  });
});

test('buildImageRequest handles raster models, seeds, references and streaming', () => {
  const body = lib.buildImageRequest({
    model: raster,
    prompt: 'a fox',
    options: { format: 'jpeg', background: 'transparent', aspect_ratio: '9:16', seed: '42' },
    references: ['data:image/png;base64,AAAA'],
    stream: true,
  });
  assert.equal(body.output_format, 'png', 'transparent background needs an alpha format');
  assert.equal(body.aspect_ratio, undefined, 'unsupported ratio is dropped');
  assert.equal(body.seed, 42);
  assert.equal(body.stream, true);
  assert.deepEqual(body.input_references, [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ]);

  const plain = lib.buildImageRequest({ model: bare, prompt: 'x', references: ['data:,'], stream: true });
  assert.deepEqual(plain, { model: bare.id, prompt: 'x' });

  const clipped = lib.buildImageRequest({ model: vector, prompt: 'x', references: ['a', 'b', 'c'] });
  assert.equal(clipped.input_references.length, 1);
});

test('resolveFormat falls back when the saved choice is unsupported', () => {
  assert.equal(lib.resolveFormat(raster, 'auto'), 'png');
  assert.equal(lib.resolveFormat(raster, 'webp'), 'webp');
  assert.equal(lib.resolveFormat(raster, 'svg'), 'png');
  assert.equal(lib.resolveFormat(vector, 'png'), 'svg');
  assert.equal(lib.resolveFormat(bare, 'auto'), null);
});

test('joinPrompts builds one natural prompt', () => {
  assert.equal(lib.joinPrompts(['A fox logo', 'make it blue', ' add a crown ']), 'A fox logo. make it blue. add a crown');
  assert.equal(lib.joinPrompts(['Done.', '', 'More!']), 'Done. More!');
});

const SVG = '<svg viewBox="0 0 10 20"><rect width="10" height="20"/></svg>';
const b64 = (text) => Buffer.from(text).toString('base64');

test('base64 helpers round-trip', () => {
  const bytes = lib.b64ToBytes(b64('héllo ✓'));
  assert.equal(lib.bytesToText(bytes), 'héllo ✓');
  assert.equal(lib.bytesToB64(bytes), b64('héllo ✓'));
  assert.equal(lib.bytesToText(lib.b64ToBytes(`data:text/plain;base64,${b64('x')}`)), 'x');
  const big = new Uint8Array(100000).map((_, i) => i % 251);
  assert.deepEqual(lib.b64ToBytes(lib.bytesToB64(big)), big);
});

test('sniffMediaType recognises formats by content', () => {
  assert.equal(lib.sniffMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])), 'image/png');
  assert.equal(lib.sniffMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(lib.sniffMediaType(new TextEncoder().encode('GIF89a...')), 'image/gif');
  assert.equal(lib.sniffMediaType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(lib.sniffMediaType(new TextEncoder().encode(`<?xml version="1.0"?>\n${SVG}`)), 'image/svg+xml');
  assert.equal(lib.sniffMediaType(new TextEncoder().encode('﻿  ' + SVG)), 'image/svg+xml');
  assert.equal(lib.sniffMediaType(new TextEncoder().encode('hello world')), null);
});

test('parseImageResult trusts the bytes over the declared type', () => {
  const result = lib.parseImageResult({
    data: [
      { b64_json: b64(SVG), media_type: 'image/png' },
      { url: 'https://example.com/a.png', media_type: 'image/PNG; charset=x' },
      {},
    ],
    usage: { cost: 0.04 },
  });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].mediaType, 'image/svg+xml');
  assert.equal(lib.bytesToText(result.items[0].bytes), SVG);
  assert.deepEqual(result.items[1], { url: 'https://example.com/a.png', mediaType: 'image/png' });
  assert.equal(result.usage.cost, 0.04);
  assert.deepEqual(lib.parseImageResult(null), { items: [], usage: null });
});

test('describeApiError explains common failures', () => {
  const unauthorized = lib.describeApiError(401, { error: { message: 'User not found.', code: 401 } });
  assert.equal(unauthorized.title, 'API key not accepted');
  assert.equal(unauthorized.message, 'User not found.');
  assert.equal(unauthorized.retryable, false);

  const budget = lib.describeApiError(402, { error: { message: 'x', metadata: { limit_source: 'openrouter_in_flight_budget' } } });
  assert.equal(budget.retryable, true);

  const limited = lib.describeApiError(429, { error: { message: 'slow down' } }, '12');
  assert.match(limited.hint, /12s/);

  const upstream = lib.describeApiError(502, { error: { message: 'Provider returned error', metadata: { raw: 'boom' } } });
  assert.equal(upstream.message, 'Provider returned error — boom');
  assert.equal(upstream.retryable, true);

  assert.equal(lib.describeApiError(500, null).message, '');
  assert.equal(lib.describeApiError(418, 'nope').title, 'Request failed (HTTP 418)');
});

test('createSseParser reassembles events split across chunks', () => {
  const events = [];
  const parser = lib.createSseParser((e) => events.push(e));
  const stream =
    ': OPENROUTER PROCESSING\n\n' +
    'data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"AAAA"}\n\n' +
    'data: not json\n' +
    'data: {"type":"image_generation.completed","b64_json":"BBBB","media_type":"image/png"}\r\n\r\n' +
    'data: [DONE]';
  for (let i = 0; i < stream.length; i += 7) parser.push(stream.slice(i, i + 7));
  parser.flush();
  assert.deepEqual(events.map((e) => e.type), ['image_generation.partial_image', 'image_generation.completed']);
  assert.equal(events[1].b64_json, 'BBBB');
  assert.equal(parser.count, 2);
});

test('createSseParser handles a final event without a trailing newline', () => {
  const events = [];
  const parser = lib.createSseParser((e) => events.push(e));
  parser.push('data: {"type":"error","error":{"message":"bad"}}');
  assert.equal(events.length, 0);
  parser.flush();
  assert.equal(events[0].error.message, 'bad');
});

test('normalizeSvg adds missing namespaces and leaves good SVG alone', () => {
  const fixed = lib.normalizeSvg(`﻿  ${SVG}\n`);
  assert.equal(fixed, '<svg viewBox="0 0 10 20" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="20"/></svg>');
  assert.equal(lib.normalizeSvg(fixed), fixed);

  const withLink = lib.normalizeSvg('<svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="#a"/></svg>');
  assert.match(withLink, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);

  const prolog = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by <svg> robots -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>';
  assert.equal(lib.normalizeSvg(prolog), prolog);

  assert.equal(lib.normalizeSvg('<p>not an image</p>'), null);
  assert.equal(lib.normalizeSvg(''), null);
  assert.equal(lib.normalizeSvg('<svg width="1"'), null);
});

test('svgDimensions reads width/height, units and viewBox', () => {
  assert.deepEqual(lib.svgDimensions(SVG), { width: 10, height: 20, viewBox: [0, 0, 10, 20] });
  assert.deepEqual(lib.svgDimensions('<svg width="2in" height="72pt"></svg>'), { width: 192, height: 96, viewBox: null });
  const half = lib.svgDimensions('<svg width="100" viewBox="0 0 50 25"></svg>');
  assert.equal(half.height, 50);
  const percent = lib.svgDimensions('<svg width="100%" height="100%" viewBox="0,0,640,480"></svg>');
  assert.deepEqual([percent.width, percent.height], [640, 480]);
  assert.deepEqual(lib.svgDimensions('<svg></svg>'), { width: 300, height: 150, viewBox: null });
  assert.equal(lib.svgDimensions('nope'), null);
  const quoted = lib.svgDimensions(`<svg data-note='a > b' width="8" height="4"></svg>`);
  assert.deepEqual([quoted.width, quoted.height], [8, 4]);
});

test('sizedSvg sets pixel size and keeps the drawing scalable', () => {
  assert.equal(
    lib.sizedSvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><g/></svg>', 100, 200),
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="200" viewBox="0 0 10 20"><g/></svg>',
  );
  assert.equal(
    lib.sizedSvg('<svg viewBox="0 0 4 4" width="100%"/>', 64, 64),
    '<svg viewBox="0 0 4 4" width="64" height="64"/>',
  );
  assert.equal(lib.sizedSvg(`<svg font-family='"Inter"' viewBox="0 0 1 1"></svg>`, 2, 2), `<svg font-family='"Inter"' viewBox="0 0 1 1" width="2" height="2"></svg>`);
});

test('fitWithin and referenceSize respect limits', () => {
  assert.deepEqual(lib.fitWithin(10, 20, 2048), { width: 1024, height: 2048 });
  assert.deepEqual(lib.fitWithin(4000, 1000, 1000), { width: 1000, height: 250 });
  assert.deepEqual(lib.referenceSize(4096, 2048), { width: 1536, height: 768 });
  assert.deepEqual(lib.referenceSize(800, 600), { width: 800, height: 600 });
  assert.deepEqual(lib.referenceSize(100, 50, { minEdge: 256 }), { width: 512, height: 256 });
  assert.deepEqual(lib.referenceSize(2000, 2000, { maxPixels: 1000000 }), { width: 1000, height: 1000 });
});

test('formatting helpers', () => {
  assert.equal(lib.slugify('A Fox Logo — flat, géométrique!'), 'a-fox-logo-flat-geometrique');
  assert.equal(lib.slugify('???'), 'image');
  assert.equal(lib.slugify('a'.repeat(60) + ' b').length, 48);
  assert.equal(lib.extensionFor('image/svg+xml'), 'svg');
  assert.equal(lib.formatLabel('image/jpeg'), 'JPEG');
  assert.equal(lib.formatLabel('image/svg+xml'), 'SVG');
  assert.equal(lib.formatCost(0.04), '$0.04');
  assert.equal(lib.formatCost(0.0412), '$0.041');
  assert.equal(lib.formatCost(0.0031), '$0.0031');
  assert.equal(lib.formatCost(1.5), '$1.50');
  assert.equal(lib.formatCost(0), '$0');
  assert.equal(lib.formatCost(undefined), '');
  assert.equal(lib.formatDuration(3200), '3.2s');
  assert.equal(lib.formatDuration(42400), '42s');
  assert.equal(lib.formatDuration(94000), '1m 34s');
  assert.equal(lib.formatBytes(512), '512 B');
  assert.equal(lib.formatBytes(2048), '2.0 KB');
  assert.equal(lib.formatBytes(3 * 1024 * 1024), '3.0 MB');
});

test('topPicks returns the available recommendations in order', () => {
  const google = lib.describeModel({ id: 'google/gemini-3-pro-image', name: 'Google: Nano Banana Pro', supported_parameters: {} });
  const picks = lib.topPicks([raster, google, vector, bare]);
  assert.deepEqual(picks.map((p) => p.model.id), [vector.id, google.id, raster.id]);
  assert.match(picks[0].why, /SVG/);
  assert.deepEqual(lib.topPicks([bare]), []);
});

test('isListedModel leaves out Anthropic entries', () => {
  assert.equal(lib.isListedModel({ id: 'anthropic/claude-image' }), false);
  assert.equal(lib.isListedModel({ id: 'google/gemini-3-pro-image' }), true);
  assert.equal(lib.isListedModel({}), false);
});

test('buildQuestionRequest asks DeepSeek Flash for a few questions as JSON', () => {
  const body = lib.buildQuestionRequest('a fox logo');
  assert.match(body.models[0], /deepseek.*flash/);
  assert.equal(body.messages[1].content, 'a fox logo');
  assert.match(body.messages[0].content, /at most 3/);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(lib.buildQuestionRequest('bluer', { editing: true }).messages[0].content, /already have/);
});

test('parseQuestions caps and cleans the reply', () => {
  const reply = '```json\n' + JSON.stringify({
    questions: [
      { label: 'Colours:', question: ' What   palette? ', options: ['Warm', 'Cool', '', 'Mono', 'Neon', 'Extra'] },
      { question: 'Which style?' },
      { label: 'Empty', question: '' },
      { label: 'Background', question: 'Background?', options: 'none' },
      { label: 'Fourth', question: 'Too many?' },
    ],
  }) + '\n```';
  const questions = lib.parseQuestions(reply);
  assert.equal(questions.length, 3);
  assert.deepEqual(questions[0], { label: 'Colours', question: 'What palette?', options: ['Warm', 'Cool', 'Mono', 'Neon'] });
  assert.deepEqual(questions[1], { label: 'Detail', question: 'Which style?', options: [] });
  assert.equal(questions[2].label, 'Background');
  assert.deepEqual(lib.parseQuestions('{"questions":[]}'), []);
  assert.throws(() => lib.parseQuestions('Sorry, no.'));
});

test('applyAnswers appends only answered questions', () => {
  const out = lib.applyAnswers('A fox logo', [
    { label: 'Colours', answer: 'Warm oranges' },
    { label: 'Style', answer: '  ' },
    { label: 'Background', answer: 'Transparent' },
  ]);
  assert.equal(out, 'A fox logo. Colours: Warm oranges. Background: Transparent');
  assert.equal(lib.applyAnswers('A fox logo', []), 'A fox logo');
});

test('sizeToPixels converts units at the chosen DPI', () => {
  assert.deepEqual(lib.sizeToPixels({ width: 1200, height: 630, unit: 'px' }), { width: 1200, height: 630 });
  assert.deepEqual(lib.sizeToPixels({ width: 3.5, height: 2, unit: 'in', dpi: 300 }), { width: 1050, height: 600 });
  assert.deepEqual(lib.sizeToPixels({ width: 210, height: 297, unit: 'mm', dpi: 300 }), { width: 2480, height: 3508 });
  assert.deepEqual(lib.sizeToPixels({ width: '10', height: '5', unit: 'cm', dpi: '254' }), { width: 1000, height: 500 });
  assert.match(lib.sizeToPixels({ width: '', height: 5 }).error, /width/);
  assert.match(lib.sizeToPixels({ width: 100, height: 100, unit: 'in', dpi: 300 }).error, /16384/);
  assert.match(lib.sizeToPixels({ width: 1, height: 1, unit: 'in', dpi: 0 }).error, /DPI/);
});

test('closestAspect and resolutionFor pick the nearest supported values', () => {
  const ratios = ['1:1', '16:9', '9:16', '4:3', '3:4', '2.35:1', 'auto'];
  assert.equal(lib.closestAspect(1200, 630, ratios), '16:9');
  assert.equal(lib.closestAspect(2480, 3508, ratios), '3:4');
  assert.equal(lib.closestAspect(3000, 1280, ratios), '2.35:1');
  assert.equal(lib.closestAspect(1, 1, ['auto']), null);
  assert.equal(lib.resolutionFor(1200, ['1K', '2K', '4K']), '2K');
  assert.equal(lib.resolutionFor(1024, ['4K', '1K']), '1K');
  assert.equal(lib.resolutionFor(9000, ['1K', '2K']), '2K');
  assert.equal(lib.resolutionFor(500, []), null);
});

test('buildImageRequest turns an exact size into what the model supports', () => {
  const sized = lib.describeModel({ ...rawRaster, supported_parameters: { ...rawRaster.supported_parameters, size: { type: 'boolean' } } });
  const target = { width: 1200, height: 630 };
  assert.equal(lib.buildImageRequest({ model: sized, prompt: 'x', options: { aspect_ratio: '1:1', target } }).size, '1200x630');
  assert.equal(lib.buildImageRequest({ model: sized, prompt: 'x', options: { aspect_ratio: '1:1', target } }).aspect_ratio, undefined);
  const tiers = lib.describeModel({ ...rawVector, supported_parameters: { ...rawVector.supported_parameters, resolution: { type: 'enum', values: ['1K', '2K'] } } });
  const body = lib.buildImageRequest({ model: tiers, prompt: 'x', options: { aspect_ratio: '1:1', target } });
  assert.equal(body.aspect_ratio, '16:9');
  assert.equal(body.resolution, '2K');
  assert.equal(body.size, undefined);
});

test('fitContain, formatSize and svgLength', () => {
  assert.deepEqual(lib.fitContain(200, 100, 1000, 1000), { x: 0, y: 250, width: 1000, height: 500 });
  assert.equal(lib.formatSize({ width: 3.5, height: 2, unit: 'in' }), '3.5 × 2 in');
  assert.equal(lib.svgLength(3.5, 'in'), '3.5in');
  assert.equal(lib.svgLength(1200, 'px'), '1200');
  const sized = lib.sizedSvg('<svg viewBox="0 0 10 5"/>', lib.svgLength(3.5, 'in'), lib.svgLength(2, 'in'));
  assert.equal(sized, '<svg viewBox="0 0 10 5" width="3.5in" height="2in"/>');
  assert.deepEqual([lib.svgDimensions(sized).width, lib.svgDimensions(sized).height], [336, 192]);
});

test('setPngDpi writes a valid pHYs chunk after IHDR', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP8z8Dwn4GBgYGJAQoAHxcCAr7cPbUAAAAASUVORK5CYII=', 'base64');
  const out = lib.setPngDpi(new Uint8Array(png), 300);
  assert.equal(out.length, png.length + 21);
  assert.equal(Buffer.from(out.subarray(37, 41)).toString(), 'pHYs');
  const view = new DataView(out.buffer);
  assert.equal(view.getUint32(41), 11811);
  assert.equal(out[49], 1);
  assert.equal(view.getUint32(50), 0x78a53f76, 'CRC matches zlib');
  const again = lib.setPngDpi(out, 72);
  assert.equal(again.length, out.length, 'replaces rather than duplicates');
  assert.equal(new DataView(again.buffer).getUint32(41), 2835);
  assert.deepEqual(lib.setPngDpi(new Uint8Array([1, 2, 3]), 300), new Uint8Array([1, 2, 3]));
});

test('trading card presets cover US and Japan sizes', () => {
  const us = lib.SIZE_PRESETS.find((p) => p.id === 'tcg-us');
  const jp = lib.SIZE_PRESETS.find((p) => p.id === 'tcg-jp');
  assert.deepEqual(lib.sizeToPixels(us), { width: 744, height: 1039 });
  assert.deepEqual(lib.sizeToPixels(jp), { width: 697, height: 1016 });
});
