'use strict';

/**
 * Device behaviour without a Homey runtime: the status tile must mirror the
 * snapshot, fire its trigger exactly on a zone change, and reset on a press.
 */

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// device.js talks to the `homey` module, which only exists on a real Homey.
const Base = class {
  registerCapabilityListener() {}
  log() {}
  error() {}
  getName() { return 'test'; }
};
class FakeDriver {}
const FakeHomey = { Device: Base, Driver: FakeDriver, App: class {} };

const originalLoad = Module._load;
Module._load = function patched(request, ...rest) {
  if (request === 'homey') return FakeHomey;
  return originalLoad.call(this, request, ...rest);
};

const DeviceClass = require('../drivers/aimlapi-status/device');

function harness(snapshot = {}) {
  const store = {};
  const fired = [];
  let reset = 0;

  const state = {
    ready: true,
    usd: 0,
    calls: 0,
    limit: 0,
    lastAnswer: '',
    ...snapshot,
  };

  const device = Object.create(DeviceClass.prototype);
  device.homey = {
    app: {
      statusSnapshot: () => ({ ...state }),
      resetSpendToday: async () => { reset += 1; },
    },
    flow: {
      getDeviceTriggerCard: () => ({
        trigger: async (dev, tokens, state2) => { fired.push({ tokens, state: state2 }); },
      }),
    },
    setInterval: () => 1,
    clearInterval: () => {},
  };
  device.setCapabilityValue = async (capability, value) => { store[capability] = value; };
  device.getCapabilityValue = (capability) => store[capability];
  device.hasCapability = () => true;

  return { device, store, fired, state, resetCount: () => reset };
}

test('device: mirrors the snapshot onto the capabilities', async () => {
  const h = harness({ ready: false, usd: 1.2345678, calls: 7, limit: 10, lastAnswer: 'hallo' });

  await h.device.applyStatus();

  assert.strictEqual(h.store.aimlapi_ready, false);
  assert.strictEqual(h.store.aimlapi_spend_today, 1.234568);
  assert.strictEqual(h.store.aimlapi_calls_today, 7);
  assert.strictEqual(h.store.aimlapi_budget, 'ok');
  assert.strictEqual(h.store.aimlapi_last_answer, 'hallo');
});

test('device: an empty answer becomes a dash so the tile is never blank', async () => {
  const h = harness({ lastAnswer: '' });

  await h.device.applyStatus();

  assert.strictEqual(h.store.aimlapi_last_answer, '-');
});

test('device: the trigger fires only when the budget zone actually changes', async () => {
  const h = harness({ usd: 0, limit: 10 });

  await h.device.applyStatus();
  assert.strictEqual(h.fired.length, 0, 'the first sync must not fire');

  h.state.usd = 2;
  await h.device.applyStatus();
  assert.strictEqual(h.fired.length, 0, 'still within budget');

  h.state.usd = 8;
  await h.device.applyStatus();
  assert.deepStrictEqual(h.fired[0].tokens, { state: 'near' });

  h.state.usd = 11;
  await h.device.applyStatus();
  assert.deepStrictEqual(h.fired[1].tokens, { state: 'over' });

  h.state.usd = 12;
  await h.device.applyStatus();
  assert.strictEqual(h.fired.length, 2, 'staying in the same zone is silent');
});

test('device: without a limit the state is off and nothing fires', async () => {
  const h = harness({ usd: 50, limit: 0 });

  await h.device.applyStatus();

  assert.strictEqual(h.store.aimlapi_budget, 'off');
  assert.strictEqual(h.fired.length, 0);
});

test('device: unchanged values are not written again', async () => {
  const h = harness({ usd: 1, calls: 2, lastAnswer: 'x' });
  let writes = 0;
  const original = h.device.setCapabilityValue;
  h.device.setCapabilityValue = async (...args) => { writes += 1; return original(...args); };

  await h.device.applyStatus();
  const afterFirst = writes;
  await h.device.applyStatus();

  assert.strictEqual(writes, afterFirst, 'a second identical sync wrote again');
});

test('device: a failing capability write does not stop the others', async () => {
  const h = harness({ usd: 3, calls: 4, limit: 10 });
  const original = h.device.setCapabilityValue;
  h.device.setCapabilityValue = async (capability, value) => {
    if (capability === 'aimlapi_ready') throw new Error('boom');
    return original(capability, value);
  };

  await h.device.applyStatus();

  assert.strictEqual(h.store.aimlapi_calls_today, 4);
  assert.strictEqual(h.store.aimlapi_budget, 'ok');
});

test('device: the reset button clears the day and repaints the tile', async () => {
  const h = harness({ usd: 4, calls: 9, limit: 10 });
  let listener = null;
  h.device.registerCapabilityListener = (capability, handler) => {
    assert.strictEqual(capability, 'button.reset');
    listener = handler;
  };

  await h.device.onInit();
  assert.strictEqual(h.resetCount(), 0);

  h.state.usd = 0;
  h.state.calls = 0;
  await listener();

  assert.strictEqual(h.resetCount(), 1);
  assert.strictEqual(h.store.aimlapi_spend_today, 0);
  assert.strictEqual(h.store.aimlapi_calls_today, 0);
});

test('device: onUninit clears the sync interval', async () => {
  const h = harness();
  let cleared = null;
  h.device.homey.setInterval = () => 42;
  h.device.homey.clearInterval = (id) => { cleared = id; };

  await h.device.onInit();
  await h.device.onUninit();

  assert.strictEqual(cleared, 42);
});

test('driver: onPair omits empty capabilities and avoids duplicate ids', async () => {
  const DriverClass = require('../drivers/aimlapi-status/driver');
  const driver = Object.create(DriverClass.prototype);
  driver.homey = {
    __: () => 'AIMLAPI-status',
    manifest: { version: '2.1.2' },
  };
  // Simulate first tile deleted while status-2 still exists.
  driver.getDevices = () => [{ getData: () => ({ id: 'status-2' }) }];

  let handler = null;
  await driver.onPair({ setHandler: (name, fn) => { if (name === 'list_devices') handler = fn; } });

  const first = await handler();
  assert.strictEqual(first.length, 1);
  assert.strictEqual(first[0].data.id, 'status');
  assert.strictEqual('capabilities' in first[0], false, 'capabilities must not override driver.compose.json');

  driver.getDevices = () => [
    { getData: () => ({ id: 'status' }) },
    { getData: () => ({ id: 'status-2' }) },
  ];
  const third = await handler();
  assert.strictEqual(third[0].data.id, 'status-3');
});

test('app: statusSnapshot unwraps last_answer objects and parsers handle edge cases', () => {
  const AppClass = require('../app');
  const app = Object.create(AppClass.prototype);
  app._client = { isConfigured: true };
  const settings = {
    spend_limit: 5,
    last_answer: { prompt: 'hi', answer: 'Hallo wereld', model: 'openai/gpt-4o-mini', at: '2026-01-01T00:00:00Z' },
  };
  app.homey = {
    settings: { get: (k) => settings[k] },
    clock: { getTimezone: () => 'Europe/Brussels' },
  };

  const snap = app.statusSnapshot();
  assert.strictEqual(snap.lastAnswer, 'Hallo wereld');

  const { parseYesNo, parseNumber } = AppClass._parsers;
  assert.strictEqual(parseYesNo('zeker niet'), false);
  assert.strictEqual(parseYesNo('zeker'), true);
  assert.strictEqual(parseNumber('1.234.567'), 1234567);
  assert.strictEqual(parseNumber('1,234,567'), 1234567);
  assert.strictEqual(parseNumber('€ 1.234,50'), 1234.5);
});

test('pair view: initializes when global Homey is injected without calling onHomeyReady and creates device', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'drivers', 'aimlapi-status', 'pair', 'add.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'add.html script block missing');

  const elements = {};
  for (const id of ['title', 'intro', 'li1', 'li2', 'li3', 'note', 'add']) {
    elements[id] = {
      id,
      textContent: '',
      disabled: id === 'add',
      listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
    };
  }

  let createdDevice = null;
  let doneCalled = false;
  const fakeHomey = {
    __: (key) => (key === 'pair.title' ? 'AIMLAPI-status' : key),
    setTitle: () => {},
    emit: async (event) => {
      assert.strictEqual(event, 'list_devices');
      return [{ name: 'AIMLAPI-status 2.1.2', data: { id: 'status' }, settings: {} }];
    },
    createDevice: async (dev) => { createdDevice = dev; },
    done: () => { doneCalled = true; },
  };

  // Note: no Homey.ready() or Homey.getLanguage(), and onHomeyReady is NOT called by the host.
  const fn = new Function('window', 'document', 'navigator', 'Homey', scriptMatch[1]);
  fn({}, { getElementById: (id) => elements[id] }, { language: 'nl-BE' }, fakeHomey);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(elements.title.textContent, 'AIMLAPI-status');
  assert.strictEqual(elements.add.disabled, false, 'Add button should be enabled after list_devices resolves');

  elements.add.listeners.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepStrictEqual(createdDevice, { name: 'AIMLAPI-status 2.1.2', data: { id: 'status' }, settings: {} });
  assert.strictEqual(doneCalled, true);
});

test('api: settings test endpoints record spend, use saved model defaults, and sync global tokens', async () => {
  const api = require('../api');
  const tokens = {};
  const settings = { default_model: 'google/gemini-2.5-flash' };
  const spendLog = [];
  let askedModel = null;

  const homey = {
    settings: {
      get: (k) => settings[k],
      set: (k, v) => { settings[k] = v; },
    },
    app: {
      client: {
        chat: async ({ model }) => {
          askedModel = model;
          return { text: ' Test antwoord ', model: model || 'openai/gpt-4o-mini', usd: 0.0012, usage: { total_tokens: 10 } };
        },
      },
      _recordSpend: async (usd, kind) => { spendLog.push({ usd, kind }); },
      _setToken: async (name, value) => { tokens[name] = value; },
    },
  };

  const res = await api.chat({ homey, body: { prompt: 'Hallo?' } });
  assert.strictEqual(askedModel, 'google/gemini-2.5-flash');
  assert.strictEqual(res.text, ' Test antwoord ');
  assert.deepStrictEqual(spendLog, [{ usd: 0.0012, kind: 'chat' }]);
  assert.strictEqual(settings.last_answer.answer, 'Test antwoord');
  assert.strictEqual(tokens.answer, 'Test antwoord');
  assert.strictEqual(tokens.model, 'google/gemini-2.5-flash');
});
