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
