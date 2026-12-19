'use strict';

const Homey = require('homey');

/**
 * Read-only window on what the app is doing.
 *
 * The app pushes every change here, so nothing polls. One tile shows whether a
 * key is set, what today already cost, how many calls ran and what the limit is
 * doing. The capacity-type capabilities are Insights-enabled, so the history is
 * chartable without extra code.
 */
module.exports = class AimlApiStatusDriver extends Homey.Driver {

  async onInit() {
    this.log('AIMLAPI status driver ready');

    this.homey.flow
      .getDeviceTriggerCard('aimlapi_budget_changed')
      .registerRunListener(async (args, state) => args.state === state.state);
  }

  async onPair(session) {
    session.setHandler('list_devices', async () => {
      const existing = this.getDevices();
      const usedIds = new Set(existing.map((d) => d.getData && d.getData().id).filter(Boolean));
      const base = this.homey.__('pair.device_name');

      let id = 'status';
      let index = 1;
      while (usedIds.has(id)) {
        index += 1;
        id = `status-${index}`;
      }

      // A second tile is allowed, it just gets its own name and data id so the
      // user can put one on a dashboard and keep the other out of sight.
      return [
        {
          name: index > 1 ? `${base} ${index}` : `${base} ${this.homey.manifest.version}`,
          data: { id },
          settings: {},
        },
      ];
    });
  }

  /** Called by the app after any change worth showing. */
  pushStatus() {
    for (const device of this.getDevices()) {
      device
        .applyStatus()
        .catch((err) => this.error(`status push failed: ${err.message}`));
    }
  }
};
