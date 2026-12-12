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
  typeFamily,
  looksLikeVision,
  orderModels,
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
    const { status = 200, json = {}, text = null } = handler(call) || {};
    return {
      ok: status >= 200 && status < 300,
      status,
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

  assert.deepStrictEqual([...keys].sort(), ['answer', 'image', 'imageUrl', 'model']);

  const used = new Set(
    [...appJs.matchAll(/_setToken\('([a-zA-Z]+)'/g)].map((m) => m[1]),
  );
  for (const name of used) {
    assert.ok(keys.has(name), `_setToken("${name}") has no matching createToken entry`);
  }
  assert.ok(created.size >= 4, 'expected at least four global tokens');
});

test('manifest: flow cards, api routes and images line up with the code', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const apiJs = fs.readFileSync(path.join(ROOT, 'api.js'), 'utf8');

  const flowCards = [
    ...app.flow.triggers.map((c) => c.id),
    ...app.flow.conditions.map((c) => c.id),
    ...app.flow.actions.map((c) => c.id),
  ];

  for (const id of flowCards) {
    const pattern = new RegExp(`['"]${id}['"]`);
    assert.ok(pattern.test(appJs), `flow card "${id}" is not used in app.js`);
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
  assert.strictEqual(typeFamily('embedding'), null);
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

  assert.deepStrictEqual(status.sources, { chat: 'preferred', image: 'preferred', vision: 'preferred' });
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
  assert.deepStrictEqual(ids, ['ask_ai', 'generate_image', 'describe_image', 'summarize_text', 'translate_text']);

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

  const triggerTokens = (id) => {
    const card = app.flow.triggers.find((c) => c.id === id);
    return (card.tokens || []).map((t) => t.name);
  };
  assert.ok(triggerTokens('ai_answered').includes('source'), 'a trigger cannot tell chat from vision');
  assert.ok(triggerTokens('image_ready').includes('usd'));
  assert.deepStrictEqual(triggerTokens('ai_failed'), ['prompt', 'reason', 'model', 'card']);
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
