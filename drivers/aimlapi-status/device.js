'use strict';

const Homey = require('homey');
const { budgetState } = require('../../lib/aimlapi');

// A tile that repaints on every AI call would be noise; a minute is enough and
// keeps a runaway Flow cheap.
const SYNC_INTERVAL = 60 * 1000;

module.exports = class AimlApiStatusDevice extends Homey.Device {

  async onInit() {
    this._lastBudget = null;

    this.registerCapabilityListener('button.reset', async () => {
      await this.homey.app.resetSpendToday();
      await this.applyStatus();
      return true;
    });

    await this.applyStatus();

    this._timer = this.homey.setInterval(() => {
      this.applyStatus().catch((err) => this.error(`status sync failed: ${err.message}`));
    }, SYNC_INTERVAL);

    this.log(`AIMLAPI status device ready (${this.getName()})`);
  }

  async onUninit() {
    if (this._timer) {
      this.homey.clearInterval(this._timer);
      this._timer = null;
    }
  }

  async onDeleted() {
    await this.onUninit();
  }

  /**
   * Pull one atomic snapshot from the app and mirror it. Values are written
   * only when they actually differ, so Homey's Insights stays meaningful.
   */
  async applyStatus() {
    const snapshot = this.homey.app.statusSnapshot();

    await this._set('aimlapi_ready', snapshot.ready);
    await this._set('aimlapi_spend_today', Number(snapshot.usd.toFixed(6)));
    await this._set('aimlapi_calls_today', snapshot.calls);

    const budget = budgetState(snapshot.usd, snapshot.limit);
    await this._set('aimlapi_budget', budget);

    if (budget !== this._lastBudget) {
      const previous = this._lastBudget === undefined ? null : this._lastBudget;
      this._lastBudget = budget;

      // undefined means "never synced yet": the first paint is not a change.
      if (previous !== null) {
        this.homey.flow
          .getDeviceTriggerCard('aimlapi_budget_changed')
          .trigger(this, { state: budget }, { state: budget })
          .catch((err) => this.error(`budget trigger failed: ${err.message}`));
      }
    }

    await this._set('aimlapi_last_answer', snapshot.lastAnswer || '-');
  }

  async _set(capability, value) {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;

    try {
      await this.setCapabilityValue(capability, value);
    } catch (err) {
      // A capability can be missing on an older paired device: don't let one
      // bad write poison the whole update.
      this.error(`${capability} <- ${value}: ${err.message}`);
    }
  }
};
