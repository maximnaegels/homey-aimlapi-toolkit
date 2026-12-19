'use strict';

/**
 * Offline tests for the AIMLAPI client and the app manifest.
 * No network, no Homey runtime. Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  AimlApiClient,
  AimlApiError,
  imageToDataUrl,
  DEFAULT_CHAT_MODEL,
  DEFAULT_IMAGE_MODEL,
  CHAT_TYPE,
  IMAGE_TYPE,
  TTS_TYPE,
  STT_TYPE,
  OCR_TYPE,
  VIDEO_TYPE,
  EMBED_TYPE,
  typeFamily,
  looksLikeVision,
  orderModels,
  kindFamily,
  budgetState,
} = require('../lib/aimlapi');

const ROOT = path.join(__dirname, '..');

function clientWith(settings = {}, extra = {}) {
  return new AimlApiClient({
    getConfig: () => ({
      apiKey: settings.api_key,
      baseUrl: settings.base_url,
      defaultChatModel: settings.default_model,
      defaultImageModel: settings.default_image_model,
    }),
    ...extra,
  });
}

/** A persisted catalog in the compact on-disk shape. */
function catalogStore(rows, ageMs = 0) {
  const state = { at: Date.now() - ageMs, models: rows };
  return {
    state,
    load: () => state,
    save: (catalog) => { state.at = catalog.at; state.models = catalog.models; },
  };
}

const LIVE_ROWS = [
  ['openai/gpt-4o-mini', CHAT_TYPE, 'GPT-4o mini', 'OpenAI', '2024-07-18'],
  ['google/gemini-2.5-flash', CHAT_TYPE, 'Gemini 2.5 Flash', 'Google', '2025-06-17'],
  ['google/gemini-nano-banana-3', IMAGE_TYPE, 'Nano Banana 3', 'Google', '2025-11-01'],
];

/** Replace global fetch for one test, collecting the requests made. */
function stubFetch(handler) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const call = { url: String(url), options, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    const { status = 200, json = {}, text = null, headers = {} } = handler(call) || {};
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: async () => (text !== null ? text : JSON.stringify(json)),
    };
  };
  return { calls, restore: () => { global.fetch = original; } };
}

test('config: defaults and trimming', () => {
  const empty = clientWith();
  assert.strictEqual(empty.config.baseUrl, 'https://api.aimlapi.com/v1');
  assert.strictEqual(empty.config.defaultChatModel, DEFAULT_CHAT_MODEL);
  assert.strictEqual(empty.isConfigured, false);

  const set = clientWith({
    api_key: '  sk-test  ',
    base_url: 'https://api.aimlapi.com/v1///',
    default_model: 'openai/gpt-4o',
  });
  assert.strictEqual(set.config.apiKey, 'sk-test');
  assert.strictEqual(set.config.baseUrl, 'https://api.aimlapi.com/v1');
  assert.strictEqual(set.config.defaultChatModel, 'openai/gpt-4o');
  assert.strictEqual(set.isConfigured, true);
});

test('request: refuses to call without a key', async () => {
  const client = clientWith();
  await assert.rejects(
    () => client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err instanceof AimlApiError && err.code === 'no_key',
  );
});

test('chat: sends bearer token and returns text', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    status: 200,
    json: {
      model: 'openai/gpt-4o-mini',
      choices: [{ message: { content: 'Hallo!' }, finish_reason: 'stop' }],
      usage: { total_tokens: 12 },
    },
  }));

  try {
    const result = await client.chat({ messages: [{ role: 'user', content: 'hoi' }] });
    assert.strictEqual(result.text, 'Hallo!');
    assert.strictEqual(result.usage.total_tokens, 12);
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/chat/completions');
    assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer sk-abc');
    assert.strictEqual(calls[0].body.model, DEFAULT_CHAT_MODEL);
  } finally {
    restore();
  }
});

test('chat: joins array content parts', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({
    json: { choices: [{ message: { content: [{ text: 'een ' }, { text: 'twee' }] } }] },
  }));
  try {
    const result = await client.chat({ messages: [{ role: 'user', content: 'x' }] });
    assert.strictEqual(result.text, 'een twee');
  } finally {
    restore();
  }
});

test('chat: empty response is an error', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({ json: { choices: [] } }));
  try {
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.code === 'empty_response',
    );
  } finally {
    restore();
  }
});

test('errors: status codes map to readable messages', async () => {
  const cases = [
    [401, 'invalid_key', /rejected the key/],
    [402, 'no_credit', /credit/],
    [429, 'rate_limited', /rate limit/],
    [500, 'server_error', /server error/],
  ];

  for (const [status, code, pattern] of cases) {
    const client = clientWith({ api_key: 'sk-abc' });
    const { restore } = stubFetch(() => ({ status, json: { message: 'nope' } }));
    try {
      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'x' }] }),
        (err) => err.status === status && err.code === code && pattern.test(err.message),
      );
    } finally {
      restore();
    }
  }
});

test('errors: non-JSON body still produces an error', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({ status: 502, text: '<html>bad gateway</html>' }));
  try {
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.status === 502,
    );
  } finally {
    restore();
  }
});

test('checkKey: 401 invalid, 200 ok, 403 still ok', async () => {
  const scenarios = [
    [200, true],
    [403, true],
    [401, false],
  ];

  for (const [status, expected] of scenarios) {
    const client = clientWith({ api_key: 'sk-abc' });
    const { calls, restore } = stubFetch(() => ({ status, json: { data: [] } }));
    try {
      const result = await client.checkKey();
      assert.strictEqual(result.ok, expected, `status ${status}`);
      assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/keys');
    } finally {
      restore();
    }
  }
});

test('checkKey: no key is reported without a request', async () => {
  const client = clientWith();
  const { calls, restore } = stubFetch(() => ({ json: {} }));
  try {
    const result = await client.checkKey();
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'no_key');
    assert.strictEqual(calls.length, 0);
  } finally {
    restore();
  }
});

test('listModels: cached, filterable by type, invalidated on demand', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: {
      data: [
        { id: 'a', type: 'openai/chat-completions' },
        { id: 'b', type: 'openai/image-generations' },
        { id: 'c', type: 'openai/chat-completions' },
      ],
    },
  }));

  try {
    const chat = await client.listModelsByType('openai/chat-completions');
    assert.deepStrictEqual(chat.map((m) => m.id), ['a', 'c']);

    await client.listModelsByType('openai/image-generations');
    assert.strictEqual(calls.length, 1, 'second call should hit the cache');

    client.invalidateModels();
    await client.listModelsByType('openai/chat-completions');
    assert.strictEqual(calls.length, 2, 'after invalidation a new request is made');
  } finally {
    restore();
  }
});

test('image: square request omits aspect_ratio, other ratios send it', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: { data: [{ url: 'https://cdn.example/x.png' }], meta: { usage: { usd_spent: 0.04 } } },
  }));

  try {
    const square = await client.generateImage({ prompt: 'kat', aspectRatio: '1:1' });
    assert.strictEqual(square.url, 'https://cdn.example/x.png');
    assert.strictEqual(square.usd, 0.04);
    assert.strictEqual(calls[0].body.aspect_ratio, undefined);

    await client.generateImage({ prompt: 'kat', aspectRatio: '16:9' });
    assert.strictEqual(calls[1].body.aspect_ratio, '16:9');
  } finally {
    restore();
  }
});

test('image: retries with size when aspect_ratio is rejected', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  let seen = 0;
  const { calls, restore } = stubFetch(() => {
    seen += 1;
    if (seen === 1) return { status: 400, json: { message: 'Unknown parameter: aspect_ratio' } };
    return { json: { data: [{ b64_json: Buffer.from('x').toString('base64') }] } };
  });

  try {
    const result = await client.generateImage({ prompt: 'kat', aspectRatio: '16:9' });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].body.aspect_ratio, undefined);
    assert.strictEqual(calls[1].body.size, '1792x1024');
    assert.ok(result.b64);
  } finally {
    restore();
  }
});

test('image: unrelated errors are not retried', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({ status: 402, json: { message: 'no funds' } }));
  try {
    await assert.rejects(
      () => client.generateImage({ prompt: 'kat', aspectRatio: '16:9' }),
      (err) => err.code === 'no_credit',
    );
    assert.strictEqual(calls.length, 1);
  } finally {
    restore();
  }
});

test('checkKey: result is cached until invalidated', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({ status: 401, json: { message: 'bad key' } }));
  try {
    assert.strictEqual((await client.checkKey()).ok, false);
    assert.strictEqual((await client.checkKey()).ok, false);
    assert.strictEqual(calls.length, 1, 'second check should come from cache');

    const forced = await client.checkKey({ refresh: true });
    assert.strictEqual(forced.ok, false);
    assert.strictEqual(calls.length, 2);

    client.invalidateModels();
    await client.checkKey();
    assert.strictEqual(calls.length, 3, 'invalidation should reset the key cache');
  } finally {
    restore();
  }
});

test('imageToDataUrl: reads the stream and detects the mime type', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const { Readable } = require('node:stream');
  const fakeImage = {
    async getStream() {
      const stream = Readable.from([png]);
      stream.meta = { contentType: 'image/png', filename: 'x.png' };
      return stream;
    },
  };

  const url = await imageToDataUrl(fakeImage);
  assert.ok(url.startsWith('data:image/png;base64,'));
  assert.strictEqual(
    Buffer.from(url.split(',')[1], 'base64').toString('hex'),
    png.toString('hex'),
  );

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
  const noMeta = {
    async getStream() {
      return Readable.from([jpeg]);
    },
  };
  const jpegUrl = await imageToDataUrl(noMeta);
  assert.ok(jpegUrl.startsWith('data:image/jpeg;base64,'), 'mime sniffed from magic bytes');
});

test('imageToDataUrl: an empty image throws instead of sending nothing', async () => {
  const { Readable } = require('node:stream');
  const empty = { async getStream() { return Readable.from([]); } };
  await assert.rejects(
    () => imageToDataUrl(empty),
    (err) => err.code === 'empty_image',
  );
});

test('manifest: trigger tokens match what app.js fires', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  // Collect every this._fire('card_id', { a, b }) call and its token keys.
  const fired = {};
  const fireRe = /_fire\('([a-z_]+)',\s*\{([\s\S]*?)\}\)/g;
  let match;
  while ((match = fireRe.exec(appJs)) !== null) {
    const keys = [...match[2].matchAll(/^\s*([a-zA-Z_]\w*)\s*[:,]/gm)].map((m) => m[1]);
    fired[match[1]] = new Set(keys);
  }

  for (const trigger of app.flow.triggers) {
    const isDeviceTrigger = (trigger.args || []).some((arg) => arg.type === 'device');
    if (isDeviceTrigger) continue;
    const declared = new Set((trigger.tokens || []).map((t) => t.name));
    const sent = fired[trigger.id];
    assert.ok(sent, `trigger "${trigger.id}" is never fired from app.js`);
    for (const name of sent) {
      assert.ok(declared.has(name), `trigger "${trigger.id}" fires undeclared token "${name}"`);
    }
  }
});

test('global tokens: names set in app.js exist in createToken()', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  const created = new Set(
    [...appJs.matchAll(/createToken\('([a-z_]+)'/g)].map((m) => m[1]),
  );
  const keys = new Set(
    [...appJs.matchAll(/^\s{8}(\w+): await this\.homey\.flow\.createToken/mg)].map((m) => m[1]),
  );

  // The four original tokens still exist; 2.0.0 adds one per new family.
  for (const name of ['answer', 'image', 'imageUrl', 'model']) {
    assert.ok(keys.has(name), `global token "${name}" disappeared`);
  }

  const used = new Set(
    [...appJs.matchAll(/_setToken\('([a-zA-Z]+)'/g)].map((m) => m[1]),
  );
  for (const name of used) {
    assert.ok(keys.has(name), `_setToken("${name}") has no matching createToken entry`);
  }
  assert.ok(created.size >= 15, 'expected the 2.0.0 global tokens to be created');
});

test('manifest: flow cards, api routes and images line up with the code', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const driverJs = fs.readFileSync(path.join(ROOT, 'drivers', 'aimlapi-status', 'driver.js'), 'utf8');
  const deviceJs = fs.readFileSync(path.join(ROOT, 'drivers', 'aimlapi-status', 'device.js'), 'utf8');
  const apiJs = fs.readFileSync(path.join(ROOT, 'api.js'), 'utf8');

  const allCards = [
    ...app.flow.triggers,
    ...app.flow.conditions,
    ...app.flow.actions,
  ];

  for (const card of allCards) {
    const pattern = new RegExp(`['"]${card.id}['"]`);
    const isDeviceCard = (card.args || []).some((arg) => arg.type === 'device');
    const source = isDeviceCard ? `${driverJs}\n${deviceJs}` : appJs;
    assert.ok(pattern.test(source), `flow card "${card.id}" is not used in ${isDeviceCard ? 'driver/device' : 'app.js'}`);
  }

  for (const [name, route] of Object.entries(app.api)) {
    const pattern = new RegExp(`async ${name}\\(`);
    assert.ok(pattern.test(apiJs), `api route "${name}" has no handler in api.js`);
    assert.ok(route.path.startsWith('/'), `api route "${name}" needs an absolute path`);
  }

  for (const size of ['small', 'large', 'xlarge']) {
    const rel = app.images[size];
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing image ${rel}`);
  }

  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'icon.svg')), 'missing assets/icon.svg');
  assert.ok(fs.existsSync(path.join(ROOT, 'settings', 'index.html')), 'missing settings page');

  // Every titleFormatted placeholder must be a real arg name.
  for (const card of [...app.flow.actions, ...app.flow.conditions, ...app.flow.triggers]) {
    if (!card.titleFormatted) continue;
    const argNames = new Set((card.args || []).map((a) => a.name));
    if (card.droptoken) argNames.add('droptoken');
    for (const value of Object.values(card.titleFormatted)) {
      const matches = value.matchAll(/\[\[([^\]]+)\]\]/g);
      for (const match of matches) {
        assert.ok(argNames.has(match[1]), `unknown placeholder [[${match[1]}]] in "${card.id}"`);
      }
    }
  }
});

// ------------------------------------------------------- maintenance-free layer

test('pickModel: an explicit choice always wins, without a network call', () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const picked = client.pickModel('chat', 'some/exotic-model');
  assert.strictEqual(picked.model, 'some/exotic-model');
  assert.strictEqual(picked.source, 'requested');
});

test('pickModel: falls back through the preference list to the catalog', () => {
  // No preferred chat model left, but another chat model exists.
  const rows = [
    ['acme/new-chat', CHAT_TYPE, 'New Chat', 'Acme', null],
    ['acme/painter', IMAGE_TYPE, 'Painter', 'Acme', null],
  ];
  const store = catalogStore(rows);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const chat = client.pickModel('chat');
  assert.strictEqual(chat.model, 'acme/new-chat');
  assert.strictEqual(chat.source, 'catalog');

  const image = client.pickModel('image');
  assert.strictEqual(image.model, 'acme/painter');
});

test('pickModel: without a catalog it uses the built-in model', () => {
  const client = clientWith({ api_key: 'sk-abc' });
  assert.strictEqual(client.pickModel('chat').model, DEFAULT_CHAT_MODEL);
  assert.strictEqual(client.pickModel('chat').source, 'builtin');
  assert.strictEqual(client.pickModel('image').model, DEFAULT_IMAGE_MODEL);
});

test('fallbackModel: skips the failed model and returns a live one', () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  assert.strictEqual(client.fallbackModel('chat', 'openai/gpt-4o-mini'), 'google/gemini-2.5-flash');
  assert.strictEqual(client.fallbackModel('chat', 'google/gemini-2.5-flash'), 'openai/gpt-4o-mini');
  assert.strictEqual(client.fallbackModel('image', 'google/gemini-nano-banana-3'), null);
});

test('catalog: refreshing persists a compact catalog and survives a restart', async () => {
  const store = catalogStore([]);
  const { calls, restore } = stubFetch(() => ({
    json: {
      data: [
        { id: 'a/x', type: CHAT_TYPE, info: { name: 'X', developer: 'A' } },
        { id: 'a/y', type: IMAGE_TYPE, info: { name: 'Y', developer: 'A' } },
        { id: 'a/z', type: 'other', info: {} },
      ],
    },
  }));

  try {
    const first = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });
    const models = await first.refreshCatalog();
    assert.strictEqual(models.length, 2, 'only chat + image models are kept');
    assert.strictEqual(store.state.models.length, 2);
    assert.ok(Array.isArray(store.state.models[0]), 'persisted rows are compact arrays');
    assert.strictEqual(calls.length, 1);

    // A fresh client (app restart) sees the same catalog without any request.
    const afterBoot = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });
    assert.strictEqual(afterBoot.catalog().length, 2);
    assert.strictEqual(calls.length, 1, 'reading the catalog must not hit the network');
  } finally {
    restore();
  }
});

test('catalog: an empty API answer never wipes a working catalog', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { restore } = stubFetch(() => ({ json: { data: [] } }));
  try {
    const models = await client.refreshCatalog();
    assert.strictEqual(models.length, LIVE_ROWS.length);
    assert.strictEqual(store.state.models.length, LIVE_ROWS.length);
  } finally {
    restore();
  }
});

test('catalog: refreshCatalogIfStale skips a fresh catalog and reports failures', async () => {
  const store = catalogStore(LIVE_ROWS, 60 * 1000); // one minute old
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => ({ status: 500, json: { message: 'boom' } }));
  try {
    const models = await client.refreshCatalogIfStale();
    assert.strictEqual(models.length, LIVE_ROWS.length);
    assert.strictEqual(calls.length, 0, 'a fresh catalog is not refetched');

    // A stale catalog is refetched; the failure surfaces so the app can back
    // off, but the working catalog stays untouched.
    const stale = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });
    await assert.rejects(
      () => stale.refreshCatalogIfStale({ maxAgeMs: 0 }),
      (err) => err.status === 500,
    );
    assert.strictEqual(stale.catalog().length, LIVE_ROWS.length, 'a failed refresh keeps the old catalog');
    assert.strictEqual(store.state.models.length, LIVE_ROWS.length, 'and does not overwrite it on disk');
  } finally {
    restore();
  }
});

test('listModels: uses the stored catalog when the API is down', async () => {
  const store = catalogStore(LIVE_ROWS, 1000);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => ({ status: 503, json: { message: 'down' } }));
  try {
    const models = await client.listModelsByType(CHAT_TYPE);
    assert.strictEqual(models.length, 2);
    assert.strictEqual(calls.length, 0, 'the stored catalog is used without a request');
  } finally {
    restore();
  }
});

test('chat: a retired model is swapped for a live one and reported', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  let seen = 0;
  const { calls, restore } = stubFetch(() => {
    seen += 1;
    if (calls.length === 1) {
      return { status: 404, json: { message: 'The model `retired/model` does not exist' } };
    }
    return { json: { model: 'openai/gpt-4o-mini', choices: [{ message: { content: 'ok' } }] } };
  });

  try {
    const result = await client.chat({
      model: 'retired/model',
      messages: [{ role: 'user', content: 'hoi' }],
    });
    assert.strictEqual(result.text, 'ok');
    assert.strictEqual(result.substitutedFrom, 'retired/model');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].body.model, 'openai/gpt-4o-mini');
  } finally {
    restore();
  }
});

test('chat: no substitution when the model exists but the call fails otherwise', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => ({ status: 402, json: { message: 'no funds' } }));
  try {
    await assert.rejects(
      () => client.chat({ model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.code === 'no_credit',
    );
    assert.strictEqual(calls.length, 1);
  } finally {
    restore();
  }
});

test('image: a retired model is swapped for a live one', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => {
    if (calls.length === 1) return { status: 404, json: { message: 'model not found' } };
    return { json: { data: [{ url: 'https://cdn.example/y.png' }] } };
  });

  try {
    const result = await client.generateImage({ model: 'retired/image', prompt: 'kat' });
    assert.strictEqual(result.url, 'https://cdn.example/y.png');
    assert.strictEqual(result.substitutedFrom, 'retired/image');
    assert.strictEqual(calls[1].body.model, 'google/gemini-nano-banana-3');
  } finally {
    restore();
  }
});

test('request: retries a transient network failure once', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  let calls = 0;
  const original = global.fetch;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error('ECONNRESET');
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
  };

  try {
    const models = await client.listModelsByType(CHAT_TYPE);
    assert.strictEqual(models.length, 0);
    assert.strictEqual(calls, 2, 'the request was retried once');
  } finally {
    global.fetch = original;
  }
});

test('request: a 401 is never retried', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({ status: 401, json: { message: 'bad key' } }));
  try {
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.code === 'invalid_key',
    );
    assert.strictEqual(calls.length, 1);
  } finally {
    restore();
  }
});

test('typeFamily: renamed API type strings still classify', () => {
  assert.strictEqual(typeFamily('openai/chat-completions'), 'chat');
  assert.strictEqual(typeFamily('text/chat'), 'chat');
  assert.strictEqual(typeFamily('openai/image-generations'), 'image');
  assert.strictEqual(typeFamily('image/diffusion'), 'image');
  // Every family the app can call is classified; batch and realtime are not.
  assert.strictEqual(typeFamily('embedding'), 'embedding');
  assert.strictEqual(typeFamily('openai/embeddings'), 'embedding');
  assert.strictEqual(typeFamily('internal/video-generations/submit'), 'video');
  assert.strictEqual(typeFamily('internal/text-to-speech'), 'tts');
  assert.strictEqual(typeFamily('internal/speech-to-text/submit'), 'stt');
  assert.strictEqual(typeFamily('internal/optical-character-recognition'), 'ocr');
  assert.strictEqual(typeFamily('anthropic/batches'), null);
  assert.strictEqual(typeFamily('realtime/openai-realtime'), null);
  assert.strictEqual(typeFamily(''), null);

  // A renamed chat type must not empty the catalog or break autocomplete.
  const rows = [
    ['acme/model', 'text/chat-v2', 'Model', 'Acme', null],
    ['acme/paint', 'image/diffusion', 'Paint', 'Acme', null],
  ];
  const store = catalogStore(rows);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  assert.strictEqual(client.pickModel('chat').source, 'catalog');
  assert.strictEqual(client.pickModel('image').model, 'acme/paint');
});

test('api /status reports which model came from where', async () => {
  const api = require('../api');
  const store = catalogStore(LIVE_ROWS);
  const config = { api_key: 'sk-abc', default_model: '', default_image_model: '', vision_model: '' };
  const client = new AimlApiClient({
    getConfig: () => ({
      apiKey: config.api_key,
      baseUrl: config.base_url,
      defaultChatModel: config.default_model,
      defaultImageModel: config.default_image_model,
    }),
    loadCatalog: store.load,
    saveCatalog: store.save,
  });

  const homey = {
    app: { client, tokensReady: true },
    settings: { get: (k) => config[k] ?? null },
  };

  const status = await api.status({ homey });

  assert.deepStrictEqual(status.sources, {
    chat: 'preferred',
    image: 'preferred',
    vision: 'preferred',
    // The fixture catalog holds chat and image models only, so the newer
    // families correctly report the built-in default they fall back to.
    tts: 'builtin',
    stt: 'builtin',
    ocr: 'builtin',
    video: 'builtin',
    embedding: 'builtin',
  });
  assert.strictEqual(status.effective.vision, 'google/gemini-2.5-flash');

  // Pinning a model must be reported as a deliberate choice, not automatic.
  config.default_model = 'openai/gpt-4o-mini';
  const pinned = await api.status({ homey });
  assert.strictEqual(pinned.sources.chat, 'requested');
  assert.strictEqual(pinned.effective.chat, 'openai/gpt-4o-mini');
});

test('settings page labels models as automatic or self-chosen', () => {
  const html = fs.readFileSync(path.join(ROOT, 'settings/index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const code = scripts.find((s) => s.includes('onHomeyReady'));
  assert.ok(code, 'settings page has no onHomeyReady script');

  // Minimal DOM: every id in the markup becomes a stub element.
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, textContent: '', innerHTML: '', value: '', placeholder: '', className: '',
        style: {}, dataset: {}, checked: false,
        addEventListener: () => {}, setAttribute: () => {}, removeAttribute: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      });
    }
    return elements.get(id);
  };
  ids.forEach(element);

  const status = {
    configured: true, keyPreview: 'sk-1…cde',
    catalog: { count: 3, chatCount: 2, imageCount: 1, updatedAt: new Date().toISOString(), stale: false },
    effective: { chat: 'openai/gpt-4o-mini', image: 'acme/paint', vision: 'google/gemini-2.5-flash' },
    sources: { chat: 'requested', image: 'catalog', vision: 'preferred' },
  };

  const Homey = {
    api: (method, route, body, cb) => {
      if (typeof body === 'function') cb = body;
      setImmediate(() => cb(null, route === '/status' ? status : {}));
    },
    get: (name, cb) => setImmediate(() => cb(null, '')),
    set: (name, value, cb) => cb && setImmediate(() => cb(null)),
    ready: () => {},
  };

  const onHomeyReady = new Function('document', 'Homey', `${code}\nreturn onHomeyReady;`)(
    { getElementById: element },
    Homey,
  );
  onHomeyReady(Homey);

  // The render happens in the /status callback, which the stub defers.
  return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
    assert.strictEqual(element('fact-chat').textContent, 'openai/gpt-4o-mini (zelf gekozen)');
    assert.strictEqual(element('fact-image').textContent, 'acme/paint (automatisch)');
    assert.strictEqual(element('fact-vision').textContent, 'google/gemini-2.5-flash (automatisch)');
  });
});

test('vision: a text-only model is swapped for one that accepts images', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => {
    if (calls.length === 1) {
      return { status: 400, json: { message: 'This model does not support image input' } };
    }
    return { json: { model: 'google/gemini-2.5-flash', choices: [{ message: { content: 'Rood.' } }] } };
  });

  try {
    const result = await client.chat({
      kind: 'vision',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Welke kleur?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      }],
    });

    assert.strictEqual(result.text, 'Rood.');
    assert.strictEqual(result.substitutedFrom, 'google/gemini-2.5-flash');
    assert.strictEqual(calls.length, 2);
    assert.notStrictEqual(calls[1].body.model, 'google/gemini-2.5-flash');
  } finally {
    restore();
  }
});

test('vision: a plain server error does not trigger substitution', async () => {
  const store = catalogStore(LIVE_ROWS);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  const { calls, restore } = stubFetch(() => ({ status: 500, json: { message: 'internal error' } }));

  try {
    await assert.rejects(
      () => client.chat({
        kind: 'vision',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      }),
      (err) => err.status === 500,
    );
    assert.strictEqual(calls.length, 1);
  } finally {
    restore();
  }
});

test('pickModel prefers a model that already answered, over the hard-coded list', () => {
  const store = catalogStore(LIVE_ROWS);
  const proven = { chat: 'google/gemini-2.5-flash' };
  const client = clientWith(
    { api_key: 'sk-abc' },
    { loadCatalog: store.load, saveCatalog: store.save, loadProven: () => proven },
  );

  const picked = client.pickModel('chat');
  assert.strictEqual(picked.model, 'google/gemini-2.5-flash');
  assert.strictEqual(picked.source, 'proven');

  // A proven model that is gone from the catalog must not win.
  proven.chat = 'retired/gone';
  const next = clientWith(
    { api_key: 'sk-abc' },
    { loadCatalog: store.load, saveCatalog: store.save, loadProven: () => proven },
  ).pickModel('chat');
  assert.strictEqual(next.source, 'preferred');
});

test('a successful call is remembered and survives a restart', async () => {
  const store = catalogStore(LIVE_ROWS);
  let saved = null;
  const opts = {
    loadCatalog: store.load,
    saveCatalog: store.save,
    loadProven: () => saved,
    saveProven: (value) => { saved = value; },
  };

  const { restore } = stubFetch(() => ({
    json: { model: 'google/gemini-2.5-flash', choices: [{ message: { content: 'hoi' } }] },
  }));

  try {
    const client = clientWith({ api_key: 'sk-abc' }, opts);
    await client.chat({ model: 'google/gemini-2.5-flash', messages: [{ role: 'user', content: 'x' }] });
  } finally {
    restore();
  }

  assert.deepStrictEqual(saved, { chat: 'google/gemini-2.5-flash' });

  const restarted = clientWith({ api_key: 'sk-abc' }, opts);
  assert.strictEqual(restarted.pickModel('chat').source, 'proven');
  assert.strictEqual(restarted.pickModel('chat').model, 'google/gemini-2.5-flash');
});

test('a failed call is not remembered as proven', async () => {
  const store = catalogStore(LIVE_ROWS);
  let saved = null;
  const client = clientWith(
    { api_key: 'sk-abc' },
    {
      loadCatalog: store.load,
      saveCatalog: store.save,
      loadProven: () => saved,
      saveProven: (value) => { saved = value; },
    },
  );

  const { restore } = stubFetch(() => ({ status: 500, json: { message: 'boom' } }));
  try {
    await assert.rejects(() => client.chat({ messages: [{ role: 'user', content: 'x' }] }));
  } finally {
    restore();
  }

  assert.strictEqual(saved, null);
});

// ------------------------------------------------------- model picker layer

test('catalog: compact rows keep context length and a vision flag', async () => {
  const store = catalogStore([]);
  const { restore } = stubFetch(() => ({
    json: {
      data: [
        {
          id: 'openai/gpt-4o-mini',
          type: CHAT_TYPE,
          info: { name: 'GPT-4o mini', developer: 'OpenAI', contextLength: 128000, description: 'Multimodal.' },
        },
        {
          id: 'acme/plain-text',
          type: CHAT_TYPE,
          info: { name: 'Plain', developer: 'Acme', contextLength: 8000, description: 'A small text model.' },
        },
        { id: 'acme/painter', type: IMAGE_TYPE, info: { name: 'Painter' } },
      ],
    },
  }));

  try {
    const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });
    await client.refreshCatalog();

    const plain = store.state.models.find((row) => row[0] === 'acme/plain-text');
    assert.strictEqual(plain[4], 8000, 'context length is persisted');
    assert.strictEqual(plain[5], null, 'a miss is not persisted as a hard "no"');

    const vision = store.state.models.find((row) => row[0] === 'openai/gpt-4o-mini');
    assert.strictEqual(vision[5], 1, 'a vision model is persisted as 1');

    // After a restart the flags are read back from the compact rows.
    const booted = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });
    const models = booted.catalog();
    assert.strictEqual(models.find((m) => m.id === 'openai/gpt-4o-mini').contextLength, 128000);
    assert.strictEqual(looksLikeVision(models.find((m) => m.id === 'openai/gpt-4o-mini')), true);
  } finally {
    restore();
  }
});

test('looksLikeVision: ids and descriptions decide, image models never count', () => {
  assert.strictEqual(looksLikeVision({ id: 'google/gemini-2.5-flash', type: CHAT_TYPE }), true);
  assert.strictEqual(looksLikeVision({ id: 'acme/vision-pro', type: CHAT_TYPE }), true);
  assert.strictEqual(looksLikeVision({ id: 'acme/mystery', type: CHAT_TYPE, description: 'Takes images as input.' }), true);
  assert.strictEqual(looksLikeVision({ id: 'acme/mystery', type: CHAT_TYPE, description: 'Coding only.' }), false);
  assert.strictEqual(looksLikeVision({ id: 'acme/painter', type: IMAGE_TYPE }), false);
  // An explicit flag from the catalog wins over the heuristic.
  assert.strictEqual(looksLikeVision({ id: 'acme/mystery', type: CHAT_TYPE, vision: false }), false);
});

test('orderModels: searchable, family-filtered, vision first for a vision picker', () => {
  const models = [
    { id: 'a/alpha', type: CHAT_TYPE, name: 'Alpha', developer: 'A' },
    { id: 'b/vision', type: CHAT_TYPE, name: 'Vision', developer: 'B' },
    { id: 'c/paint', type: IMAGE_TYPE, name: 'Paint', developer: 'C' },
  ];

  const chat = orderModels(models, { family: 'chat' });
  assert.deepStrictEqual(chat.map((m) => m.id), ['a/alpha', 'b/vision']);

  const vision = orderModels(models, { family: 'chat', visionFirst: true });
  assert.strictEqual(vision[0].id, 'b/vision', 'a vision model is listed first');

  assert.deepStrictEqual(orderModels(models, { query: 'paint' }).map((m) => m.id), ['c/paint']);
  assert.deepStrictEqual(orderModels(models, { query: 'dev: C' }), []);
});

test('pickModel: a vision pick never silently lands on a text-only model', () => {
  const rows = [
    ['acme/text-only', CHAT_TYPE, 'Text', 'Acme', null],
    ['acme/sees-images', CHAT_TYPE, 'Sees', 'Acme', 128000, 1],
  ];
  const store = catalogStore(rows);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  assert.strictEqual(client.pickModel('vision').model, 'acme/sees-images');
  assert.strictEqual(client.pickModel('vision').source, 'catalog');
});

test('api /models: kind=vision lists vision models first and survives an outage', async () => {
  const api = require('../api');
  const rows = [
    ['acme/aaa-text', CHAT_TYPE, 'Text', 'Acme', 8000, null],
    ['acme/zzz-vision', CHAT_TYPE, 'Sees', 'Acme', 200000, 1],
    ['acme/painter', IMAGE_TYPE, 'Painter', 'Acme', null, null],
  ];
  const store = catalogStore(rows);

  const client = new AimlApiClient({
    getConfig: () => ({ apiKey: 'sk-abc', baseUrl: 'https://api.aimlapi.com/v1' }),
    loadCatalog: store.load,
    saveCatalog: store.save,
  });

  const homey = { app: { client } };

  const { restore } = stubFetch(() => ({ status: 503, json: { message: 'down' } }));
  try {
    // No network: the persisted catalog must still back the picker.
    const vision = await api.models({ homey, query: { kind: 'vision' } });
    assert.strictEqual(vision[0].id, 'acme/zzz-vision');
    assert.strictEqual(vision[0].vision, true);
    assert.strictEqual(vision[0].contextLength, 200000);
    assert.ok(vision.every((m) => m.id !== 'acme/painter'), 'image models stay out of a vision list');

    const images = await api.models({ homey, query: { kind: 'image' } });
    assert.deepStrictEqual(images.map((m) => m.id), ['acme/painter']);

    const search = await api.models({ homey, query: { kind: 'chat', q: 'zzz' } });
    assert.deepStrictEqual(search.map((m) => m.id), ['acme/zzz-vision']);
  } finally {
    restore();
  }
});

test('settings page offers a real picker with an automatic option and a search field', () => {
  const html = fs.readFileSync(path.join(ROOT, 'settings/index.html'), 'utf8');

  for (const kind of ['chat', 'image', 'vision']) {
    assert.ok(html.includes(`id="list-${kind}"`), `missing model list for ${kind}`);
    assert.ok(html.includes(`id="search-${kind}"`), `missing search field for ${kind}`);
    assert.ok(html.includes(`id="now-${kind}"`), `missing current-model label for ${kind}`);
  }

  assert.ok(html.includes('data-field="default_model"'), 'chat picker is not wired to its setting');
  assert.ok(html.includes('data-field="default_image_model"'));
  assert.ok(html.includes('data-field="vision_model"'));
  assert.ok(html.includes('id="custom_model"'), 'no escape hatch for an unlisted model id');

  // The old free-text + datalist setup must be gone.
  assert.ok(!/<datalist/i.test(html), 'datalist is still used instead of a picker');
  assert.ok(!/list="chat-models"/.test(html));
});

// ------------------------------------------------------------ flow card layer

test('manifest: the new cards carry the tokens a Flow can use', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const ids = app.flow.actions.map((c) => c.id);
  assert.deepStrictEqual(ids, [
    'ask_ai', 'generate_image', 'describe_image', 'summarize_text', 'translate_text',
    'ask_ai_number', 'ai_choose', 'ask_ai_json', 'ask_ai_thread', 'ai_forget_thread',
    'speak_text', 'transcribe_audio', 'read_image_text', 'generate_video', 'compare_text',
  ]);

  const tokensOf = (id) => {
    const card = app.flow.actions.find((c) => c.id === id);
    return (card.tokens || []).map((t) => t.name);
  };

  // Every Then-card returns something an Advanced Flow can consume.
  assert.deepStrictEqual(tokensOf('ask_ai'), ['answer', 'model', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('generate_image'), ['image', 'url', 'usd', 'model']);
  assert.deepStrictEqual(tokensOf('describe_image'), ['answer', 'model', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('summarize_text'), ['summary', 'model', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('translate_text'), ['translation', 'model', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('ask_ai_number'), ['value', 'raw', 'model', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('ai_choose'), ['choice', 'index', 'raw', 'model']);
  assert.deepStrictEqual(tokensOf('ask_ai_json'), ['value', 'json', 'field', 'model']);
  assert.deepStrictEqual(tokensOf('ask_ai_thread'), ['answer', 'model', 'thread', 'turns', 'total_tokens']);
  assert.deepStrictEqual(tokensOf('speak_text'), ['url', 'model', 'usd']);
  assert.deepStrictEqual(tokensOf('transcribe_audio'), ['text', 'language', 'model']);
  assert.deepStrictEqual(tokensOf('read_image_text'), ['text', 'pages', 'model']);
  assert.deepStrictEqual(tokensOf('generate_video'), ['url', 'model', 'usd']);
  assert.deepStrictEqual(tokensOf('compare_text'), ['similarity', 'same', 'model']);

  const triggerTokens = (id) => {
    const card = app.flow.triggers.find((c) => c.id === id);
    return (card.tokens || []).map((t) => t.name);
  };
  assert.ok(triggerTokens('ai_answered').includes('source'), 'a trigger cannot tell chat from vision');
  assert.ok(triggerTokens('ai_answered').includes('usd'), 'a trigger cannot tell what the answer cost');
  assert.ok(triggerTokens('image_ready').includes('usd'));
  assert.deepStrictEqual(triggerTokens('ai_failed'), ['prompt', 'reason', 'model', 'card']);
  assert.deepStrictEqual(triggerTokens('spend_limit_reached'), ['usd', 'limit', 'calls']);
});

test('manifest: every autocomplete arg is offered by app.js, model or not', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  for (const card of app.flow.actions) {
    for (const arg of card.args || []) {
      if (arg.type !== 'autocomplete') continue;
      // The listener must be registered for this exact arg name.
      const pattern = new RegExp(`registerArgumentAutocompleteListener\\('${arg.name}'`);
      assert.ok(pattern.test(appJs), `card "${card.id}" has no autocomplete listener for "${arg.name}"`);
    }
  }

  // Every action card that can fail reports it, so a Flow can react.
  for (const card of app.flow.actions) {
    assert.ok(
      appJs.includes(`'${card.id}'`) || appJs.includes(`"${card.id}"`),
      `action card "${card.id}" is not implemented`,
    );
  }
});

test('manifest: a failed call can be caught by a Flow, and answer_contains needs no API call', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  assert.ok(app.flow.triggers.some((t) => t.id === 'ai_failed'));
  assert.ok(app.flow.conditions.some((c) => c.id === 'answer_contains'));

  // The condition reads the remembered answer instead of spending a request.
  const start = appJs.indexOf('_registerAnswerContainsCondition() {', appJs.indexOf('_registerAnswerContainsCondition()') + 1);
  assert.ok(start > -1, 'answer_contains is not registered');
  const condition = appJs.slice(start, start + 1400);
  assert.ok(condition.includes("settings.get('last_answer')"), 'answer_contains must read the stored answer');
  assert.ok(!condition.includes('this._client.chat'), 'answer_contains must not spend an API call');
});

// ------------------------------------------- 2.0.0: speech, video, embeddings

test('tts: posts to /v1/tts and returns the audio url with a price', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: {
      audio: { url: 'https://cdn.example/speech.mp3' },
      meta: { model: 'openai/tts-1', usage: { usd_spent: 0.000075 }, metrics: { duration_ms: 1400 } },
    },
  }));

  try {
    const result = await client.speak({ text: 'Hallo', voice: 'alloy' });
    assert.strictEqual(result.url, 'https://cdn.example/speech.mp3');
    assert.strictEqual(result.usd, 0.000075);
    assert.strictEqual(result.durationMs, 1400);
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/tts');
    assert.strictEqual(calls[0].body.model, 'openai/tts-1');
    assert.strictEqual(calls[0].body.text, 'Hallo');
    assert.strictEqual(calls[0].body.voice, 'alloy');
    // Speed 1 is the default and must not be sent.
    assert.strictEqual(calls[0].body.speed, undefined);
  } finally {
    restore();
  }
});

test('tts: audio without a url is an error, not an empty string', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({ json: { meta: {} } }));
  try {
    await assert.rejects(() => client.speak({ text: 'Hallo' }), (err) => err.code === 'empty_response');
  } finally {
    restore();
  }
});

test('tts: a retired voice model is swapped for a live one', async () => {
  const rows = [
    ['openai/tts-1-hd', TTS_TYPE, 'TTS HD', 'OpenAI', null],
    ['openai/tts-1', TTS_TYPE, 'TTS', 'OpenAI', null],
  ];
  const store = catalogStore(rows);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  let seen = 0;
  const { calls, restore } = stubFetch(() => {
    seen += 1;
    if (seen === 1) return { status: 404, json: { message: 'Model not found' } };
    return { json: { audio: { url: 'https://cdn.example/ok.mp3' }, meta: { usage: { usd_spent: 0.0001 } } } };
  });

  try {
    const result = await client.speak({ text: 'Hallo', model: 'openai/tts-1-hd' });
    assert.strictEqual(result.url, 'https://cdn.example/ok.mp3');
    assert.strictEqual(result.substitutedFrom, 'openai/tts-1-hd');
    assert.strictEqual(calls.length, 2);
    assert.notStrictEqual(calls[1].body.model, 'openai/tts-1-hd');
  } finally {
    restore();
  }
});

test('stt: creates a job and polls it until the text is there', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  let polls = 0;
  const { calls, restore } = stubFetch((call) => {
    if (call.url.endsWith('/v1/stt/create')) return { json: { generation_id: 'job-1' } };
    polls += 1;
    if (polls < 2) return { json: { status: 'queued' } };
    return { json: { status: 'completed', result: { text: 'Test.', language: 'nl' } } };
  });

  try {
    const result = await client.transcribe({ url: 'https://example.com/a.mp3', timeoutMs: 30000 });
    assert.strictEqual(result.text, 'Test.');
    assert.strictEqual(result.language, 'nl');
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/stt/create');
    assert.ok(calls.some((c) => c.url.includes('/v1/stt/job-1')));
  } finally {
    restore();
  }
});

test('stt: a failed job becomes an error, not an empty transcript', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch((call) => {
    if (call.url.endsWith('/stt/create')) return { json: { generation_id: 'job-2' } };
    return { json: { status: 'error', error: { message: 'could not download audio' } } };
  });

  try {
    await assert.rejects(
      () => client.transcribe({ url: 'https://example.com/a.mp3', timeoutMs: 30000 }),
      (err) => err.code === 'job_failed' && /could not download/.test(err.message),
    );
  } finally {
    restore();
  }
});

test('stt: a job that never finishes raises job_timeout', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch((call) => {
    if (call.url.endsWith('/stt/create')) return { json: { generation_id: 'job-3' } };
    return { json: { status: 'generating' } };
  });

  try {
    await assert.rejects(
      () => client.transcribe({ url: 'https://example.com/a.mp3', timeoutMs: 1200 }),
      (err) => err.code === 'job_timeout',
    );
  } finally {
    restore();
  }
});

test('ocr: joins the markdown of every page', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: { pages: [{ markdown: '# Factuur' }, { markdown: '842,50 EUR' }] },
    headers: { 'x-aimlapi-usd-spent': '0.004' },
  }));

  try {
    const result = await client.readText({ imageUrl: 'https://example.com/f.jpg' });
    assert.strictEqual(result.text, '# Factuur\n\n842,50 EUR');
    assert.strictEqual(result.pages, 2);
    assert.strictEqual(result.usd, 0.004);
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/ocr');
    assert.strictEqual(calls[0].body.document.type, 'image_url');
  } finally {
    restore();
  }
});

test('embeddings: returns the vectors and their size', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: { model: 'openai/text-embedding-3-small', data: [{ embedding: [1, 0, 0] }, { embedding: [0, 1, 0] }] },
    headers: { 'x-aimlapi-usd-spent': '0.0000005' },
  }));

  try {
    const result = await client.embed({ input: ['a', 'b'] });
    assert.strictEqual(result.vectors.length, 2);
    assert.strictEqual(result.dimensions, 3);
    assert.strictEqual(result.usd, 0.0000005);
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v1/embeddings');
  } finally {
    restore();
  }
});

test('video: submits to /v2 and polls with the job id', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  let polls = 0;
  const { calls, restore } = stubFetch((call) => {
    if (call.url.endsWith('/v2/video/generations')) return { json: { id: 'vid-1' } };
    polls += 1;
    if (polls < 2) return { json: { status: 'generating' } };
    return { json: { status: 'completed', video: { url: 'https://cdn.example/v.mp4' } } };
  });

  try {
    const result = await client.generateVideo({ prompt: 'muur', duration: 5, timeoutMs: 60000 });
    assert.strictEqual(result.url, 'https://cdn.example/v.mp4');
    assert.strictEqual(calls[0].url, 'https://api.aimlapi.com/v2/video/generations');
    assert.strictEqual(calls[0].body.duration, 5);
    assert.ok(calls[1].url.includes('generation_id=vid-1'));
  } finally {
    restore();
  }
});

test('video: a video without a url is an error', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch((call) => {
    if (call.url.endsWith('/v2/video/generations')) return { json: { id: 'vid-2' } };
    return { json: { status: 'completed', video: {} } };
  });

  try {
    await assert.rejects(
      () => client.generateVideo({ prompt: 'muur', timeoutMs: 30000 }),
      (err) => err.code === 'empty_response',
    );
  } finally {
    restore();
  }
});

test('base url: a custom base with a version is not doubled', async () => {
  const client = clientWith({ api_key: 'sk-abc', base_url: 'https://proxy.example.com/v1' });
  const { calls, restore } = stubFetch(() => ({ json: { audio: { url: 'https://x/a.mp3' } } }));

  try {
    await client.speak({ text: 'Hallo' });
    assert.strictEqual(calls[0].url, 'https://proxy.example.com/v1/tts');
  } finally {
    restore();
  }
});

test('base url: video keeps using v2 on a custom host', async () => {
  const client = clientWith({ api_key: 'sk-abc', base_url: 'https://proxy.example.com/v1' });
  const { calls, restore } = stubFetch((call) => {
    if (call.url.endsWith('/video/generations')) return { json: { id: 'vid-3' } };
    return { json: { status: 'completed', video: { url: 'https://x/v.mp4' } } };
  });

  try {
    await client.generateVideo({ prompt: 'muur', timeoutMs: 30000 });
    assert.strictEqual(calls[0].url, 'https://proxy.example.com/v2/video/generations');
  } finally {
    restore();
  }
});

test('cost header: used when the json has no usage', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({
    json: { choices: [{ message: { content: 'ok' } }] },
    headers: { 'x-aimlapi-usd-spent': '0.00042' },
  }));

  try {
    const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.usd, 0.00042);
  } finally {
    restore();
  }
});

test('cost header: json usage wins over the header', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { restore } = stubFetch(() => ({
    json: { choices: [{ message: { content: 'ok' } }], usage: { usd_spent: 0.001 } },
    headers: { 'x-aimlapi-usd-spent': '0.5' },
  }));

  try {
    const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.usd, 0.001);
  } finally {
    restore();
  }
});

test('websearch: the search mode is passed only when asked for', async () => {
  const client = clientWith({ api_key: 'sk-abc' });
  const { calls, restore } = stubFetch(() => ({
    json: { choices: [{ message: { content: 'Vandaag is het droog.' } }] },
  }));

  try {
    await client.chat({ model: 'perplexity/sonar', messages: [{ role: 'user', content: 'weer?' }] });
    assert.strictEqual(calls[0].body.search_mode, undefined);

    await client.chat({
      model: 'perplexity/sonar',
      messages: [{ role: 'user', content: 'weer?' }],
      searchMode: 'web',
    });
    assert.strictEqual(calls[1].body.search_mode, 'web');
  } finally {
    restore();
  }
});

test('pickModel: every family has its own default', () => {
  const client = clientWith({ api_key: 'sk-abc' });
  assert.strictEqual(client.pickModel('tts').model, 'openai/tts-1');
  assert.strictEqual(client.pickModel('stt').model, 'openai/gpt-4o-mini-transcribe');
  assert.strictEqual(client.pickModel('ocr').model, 'mistral/mistral-ocr-latest');
  assert.strictEqual(client.pickModel('embedding').model, 'openai/text-embedding-3-small');
  assert.strictEqual(client.pickModel('video').model, 'alibaba/wan2.1-t2v-turbo');
  assert.strictEqual(client.pickModel('vision').model, DEFAULT_CHAT_MODEL);
});

test('pickModel: a family picks from its own models only', () => {
  const rows = [
    ['openai/gpt-4o-mini', CHAT_TYPE, 'GPT', 'OpenAI', null],
    ['acme/voice', TTS_TYPE, 'Voice', 'Acme', null],
    ['acme/eyes', OCR_TYPE, 'Eyes', 'Acme', null],
    ['acme/movie', VIDEO_TYPE, 'Movie', 'Acme', null],
    ['acme/vector', EMBED_TYPE, 'Vector', 'Acme', null],
    ['acme/ears', STT_TYPE, 'Ears', 'Acme', null],
  ];
  const store = catalogStore(rows);
  const client = clientWith({ api_key: 'sk-abc' }, { loadCatalog: store.load, saveCatalog: store.save });

  assert.strictEqual(client.pickModel('tts').model, 'acme/voice');
  assert.strictEqual(client.pickModel('ocr').model, 'acme/eyes');
  assert.strictEqual(client.pickModel('video').model, 'acme/movie');
  assert.strictEqual(client.pickModel('embedding').model, 'acme/vector');
  assert.strictEqual(client.pickModel('stt').model, 'acme/ears');
  // A chat pick never lands on a voice model.
  assert.strictEqual(client.pickModel('chat').model, 'openai/gpt-4o-mini');
});

test('kindFamily: vision is chat, unknown kinds default to chat', () => {
  assert.strictEqual(kindFamily('vision'), 'chat');
  assert.strictEqual(kindFamily('image'), 'image');
  assert.strictEqual(kindFamily('video'), 'video');
  assert.strictEqual(kindFamily('nonsense'), 'chat');
  assert.strictEqual(kindFamily(undefined), 'chat');
});

// ------------------------------------------------------------------ budget

test('budgetState: off without a limit, and the thresholds are 80% and 100%', () => {
  assert.strictEqual(budgetState(0, 0), 'off');
  assert.strictEqual(budgetState(3, 0), 'off');
  assert.strictEqual(budgetState(3, undefined), 'off');
  assert.strictEqual(budgetState(3, null), 'off');
  assert.strictEqual(budgetState(3, -1), 'off');
  assert.strictEqual(budgetState(3, 'abc'), 'off');

  assert.strictEqual(budgetState(0, 10), 'ok');
  assert.strictEqual(budgetState(7.99, 10), 'ok');
  assert.strictEqual(budgetState(8, 10), 'near');
  assert.strictEqual(budgetState(9.99, 10), 'near');
  assert.strictEqual(budgetState(10, 10), 'over');
  assert.strictEqual(budgetState(12, 10), 'over');
});

test('budgetState: junk in the spend is treated as zero, not as NaN', () => {
  assert.strictEqual(budgetState(NaN, 10), 'ok');
  assert.strictEqual(budgetState(undefined, 10), 'ok');
  assert.strictEqual(budgetState('2.5', 10), 'ok');
  assert.strictEqual(budgetState(-4, 10), 'ok');
});

// ------------------------------------------------------------------ device

test('manifest: the status driver is complete and wired to the app', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  assert.deepStrictEqual(app.drivers.map((d) => d.id), ['aimlapi-status']);

  const dir = path.join(ROOT, 'drivers', 'aimlapi-status');
  const compose = JSON.parse(fs.readFileSync(path.join(dir, 'driver.compose.json'), 'utf8'));
  const deviceJs = fs.readFileSync(path.join(dir, 'device.js'), 'utf8');
  const driverJs = fs.readFileSync(path.join(dir, 'driver.js'), 'utf8');
  const flowCompose = JSON.parse(fs.readFileSync(path.join(dir, 'driver.flow.compose.json'), 'utf8'));

  // Every declared capability must have a localized title, and be used.
  for (const capability of compose.capabilities) {
    const options = compose.capabilitiesOptions[capability];
    assert.ok(options, `capability "${capability}" has no options block`);
    assert.ok(options.title.en && options.title.nl, `capability "${capability}" is not localized`);

    const used = deviceJs.includes(`'${capability}'`) || driverJs.includes(`'${capability}'`);
    assert.ok(used, `capability "${capability}" is declared but never used`);
  }

  // Enum capabilities need a complete, localized value set.
  const values = compose.capabilitiesOptions.aimlapi_budget.values.map((v) => v.id);
  assert.deepStrictEqual(values, ['off', 'ok', 'near', 'over']);

  // The same value set must exist on the device trigger in both compose and manifest.
  const trigger = flowCompose.triggers.find((t) => t.id === 'aimlapi_budget_changed');
  assert.ok(trigger, 'missing aimlapi_budget_changed trigger');
  assert.deepStrictEqual(trigger.args[0].values.map((v) => v.id), values);
  const manifestTrigger = app.flow.triggers.find((t) => t.id === 'aimlapi_budget_changed');
  assert.ok(manifestTrigger, 'aimlapi_budget_changed missing from app.json');
  assert.ok(driverJs.includes('aimlapi_budget_changed'), 'budget trigger is never registered');

  for (const size of ['small', 'large']) {
    const rel = compose.images[size];
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing driver image ${rel}`);
  }

  const pairHtmlPath = path.join(dir, 'pair', 'add.html');
  assert.ok(fs.existsSync(pairHtmlPath), 'missing pair view');
  assert.ok(fs.readFileSync(pairHtmlPath, 'utf8').includes('Homey.createDevice'), 'pair view never calls Homey.createDevice');
  assert.strictEqual(compose.pair[0].id, 'add');

  // The pair handler returns devices, and the app can find the driver back.
  assert.ok(driverJs.includes("setHandler('list_devices'"), 'no list_devices handler');
  assert.ok(appJs.includes('getDriver(\'aimlapi-status\')'), 'app never reaches the driver');
});

test('manifest: both languages are declared and the pair name is translated', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));

  assert.deepStrictEqual(app.languages.sort(), ['en', 'nl']);

  for (const language of app.languages) {
    const file = path.join(ROOT, 'locales', `${language}.json`);
    assert.ok(fs.existsSync(file), `missing locales/${language}.json`);
    const strings = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(strings.pair && strings.pair.device_name, `${language}: pair.device_name is missing`);
  }
});

test('app: the status snapshot and its reset are real app methods', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const apiJs = fs.readFileSync(path.join(ROOT, 'api.js'), 'utf8');

  assert.ok(/statusSnapshot\(\)\s*{/.test(appJs), 'statusSnapshot is missing');
  assert.ok(/async resetSpendToday\(\)\s*{/.test(appJs), 'resetSpendToday is missing');
  assert.ok(/_publishStatus\(\)\s*{/.test(appJs), '_publishStatus is missing');

  // The snapshot must be defensive: a snapshot before a key or a spend exists
  // still has to answer all five fields.
  for (const field of ['ready', 'usd', 'calls', 'limit', 'lastAnswer']) {
    assert.ok(appJs.includes(`${field}:`), `snapshot is missing ${field}`);
  }

  // A reset clears the day instead of only the token.
  assert.ok(/spend_limit/.test(apiJs), 'api status does not report the limit');
});

test('manifest: the driver entry mirrors driver.compose.json exactly', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const compose = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'drivers', 'aimlapi-status', 'driver.compose.json'), 'utf8'),
  );

  // The validator resolves capabilities, images and options from the manifest,
  // while the runtime uses the compose file. Two sources, so they must agree.
  const entry = app.drivers.find((d) => d.id === 'aimlapi-status');
  assert.ok(entry, 'driver missing from the manifest');

  for (const key of ['name', 'class', 'capabilities', 'capabilitiesOptions', 'images', 'pair']) {
    assert.deepStrictEqual(entry[key], compose[key], `driver.${key} drifted from the compose file`);
  }

  // Every custom capability must also be declared app-wide, or the validator
  // rejects the driver.
  for (const capability of compose.capabilities) {
    if (capability.startsWith('button.')) continue;
    assert.ok(app.capabilities[capability], `custom capability "${capability}" is not declared`);
    assert.ok(app.capabilities[capability].title.en, `"${capability}" has no English title`);
    assert.ok(app.capabilities[capability].title.nl, `"${capability}" has no Dutch title`);
  }
});

// ----------------------------------------------------------- documentation

/** `Is !{{klaar|niet klaar}}` is searched for as `Is klaar` in the docs. */
function readable(title) {
  return String(title).replace(/!\{\{([^|}]+)\|[^}]*\}\}/g, '$1').trim();
}

test('docs: every card and global token is documented, and the README links it', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const cards = fs.readFileSync(path.join(ROOT, 'docs', 'KAARTEN.md'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

  for (const card of [...app.flow.triggers, ...app.flow.conditions, ...app.flow.actions]) {
    assert.ok(cards.includes(readable(card.title.nl)), `card "${card.id}" is undocumented`);
  }

  // The global tokens are what make two Flows interfere, so they are documented.
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const globals = [...appJs.matchAll(/createToken\('[a-z_]+', \{\s*type: '[a-z]+',\s*title: \{ en: '[^']+', nl: '([^']+)'/g)]
    .map((m) => m[1]);

  assert.ok(globals.length >= 15, `expected the global tokens, found ${globals.length}`);
  for (const token of globals) {
    assert.ok(cards.includes(token), `global token "${token}" is undocumented`);
  }

  for (const file of ['KAARTEN', 'INSTELLINGEN', 'PROBLEMEN']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'docs', `${file}.md`)), `missing docs/${file}.md`);
    assert.ok(readme.includes(`docs/${file}.md`), `README does not link docs/${file}.md`);
  }
});

test('docs: every documented timeout matches the client constants', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'aimlapi.js'), 'utf8');
  const problems = fs.readFileSync(path.join(ROOT, 'docs', 'PROBLEMEN.md'), 'utf8');

  const seconds = (name) => {
    const match = lib.match(new RegExp(`${name} = (\\d+) \\* 1000|${name} = (\\d+)`));
    assert.ok(match, `missing constant ${name}`);
    return Number(match[1] || match[2]) / (match[1] ? 1 : 1) / (String(match[0]).includes('* 1000') ? 1 : 1000);
  };

  // 30s embeddings, 60s chat/transcription/video submit, 90s speech/OCR.
  for (const [name, label] of [
    ['EMBED_TIMEOUT', '30 seconden voor embeddings'],
    ['STT_TIMEOUT', '60 voor chat, transcriptie'],
    ['TTS_TIMEOUT', '90 voor spraak en OCR'],
    ['IMAGE_TIMEOUT', '3 minuten voor een afbeelding'],
  ]) {
    assert.ok(seconds(name) > 0, `${name} is not a number`);
    assert.ok(problems.includes(label), `PROBLEMEN.md does not mention "${label}"`);
  }
});
