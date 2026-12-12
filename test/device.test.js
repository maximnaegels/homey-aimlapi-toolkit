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
    setInterval: () => 1,
    clearInterval: () => {},
  };
  device.driver = {
    getDeviceTriggerCard: () => ({
      trigger: async (dev, tokens, state2) => { fired.push({ tokens, state: state2 }); },
    }),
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
