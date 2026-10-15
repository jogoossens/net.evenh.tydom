/* eslint-disable no-console */
/**
 * Tests the shutter, sensor and heater drivers without hardware: runs the compiled device
 * classes against a fake Homey and a fake gateway serving values like those in
 * the recorded Tydom traffic (see replay-traces.js).
 *
 *   npm run build && node tydom-test/driver-tests.js
 */
const Module = require('module');
const path = require('path');

const B = path.join(__dirname, '..', '.homeybuild');
class FakeDevice {
  constructor(data, store = {}, caps, settings = {}) {
    this._data = data;
    this._store = store;
    this._settings = settings;
    this.caps = new Map(caps.map((c) => [c, undefined]));
    this.listeners = {};
    this.available = null;
    this.errors = [];
    this.timers = [];
    this.homey = {
      flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
      // Kept, not run: tests call them when they want the delayed re-read.
      setTimeout: (fn) => this.timers.push(fn),
      __: (key) => key,
    };
    // No real waiting between gateway re-reads.
    this.pause = async () => {};
  }
  getData() {
    return this._data;
  }
  getStoreValue(k) {
    return this._store[k];
  }
  async setStoreValue(k, v) {
    this._store[k] = v;
  }
  getSetting(k) {
    return this._settings[k];
  }
  async addCapability(c) {
    this.caps.set(c, undefined);
  }
  hasCapability(c) {
    return this.caps.has(c);
  }
  async removeCapability(c) {
    this.caps.delete(c);
  }
  getCapabilityValue(c) {
    return this.caps.get(c);
  }
  async setCapabilityValue(c, v) {
    if (!this.caps.has(c)) throw new Error(`no cap ${c}`);
    this.caps.set(c, v);
  }
  async setCapabilityOptions(c, o) {
    this.options = { ...(this.options || {}), [c]: o };
  }
  registerCapabilityListener(c, fn) {
    this.listeners[c] = fn;
  }
  async setAvailable() {
    this.available = true;
  }
  async setUnavailable(r) {
    this.available = r;
  }
  log() {}
  error(...a) {
    this.errors.push(a.join(' '));
  }
}
const orig = Module._resolveFilename;
Module._resolveFilename = function (r, ...a) {
  return r === 'homey' ? 'homey-stub' : orig.call(this, r, ...a);
};
require.cache['homey-stub'] = {
  id: 'homey-stub',
  filename: 'homey-stub',
  loaded: true,
  exports: { Device: FakeDevice, Driver: class {} },
};
const C = require(`${B}/tydom/controller`).default;

// Fake gateway controller serving one endpoint's recorded values (and, optionally,
// the gateway metadata of that endpoint, and how the gateway answers a write).
function fakeController(values, meta = [], product = '', onPut = () => {}) {
  const ee = new (require('events'))();
  ee.ready = true;
  ee.puts = [];
  ee.values = values;
  ee.getDeviceState = async () =>
    Object.entries(values).map(([name, value]) => ({ name, value }));
  ee.putData = async (d, e, name, value) => {
    ee.puts.push({ name, value });
    onPut(name, value);
  };
  ee.updateThermostatMode = async (d, e, value) => {
    ee.puts.push({ name: 'authorization', value });
  };
  ee.updateThermostatTemperature = async (d, e, value) => {
    ee.puts.push({ name: 'setpoint', value });
    onPut('setpoint', value);
  };
  ee.updateThermostatState = async (d, e, on) => {
    ee.puts.push({ name: 'hvacMode', value: on ? 'NORMAL' : 'STOP' });
  };
  ee.getEndpointMeta = () => meta;
  // One endpoint per fake controller: it is a system zone when set up as a Delta 8000 one.
  const endpoint = (d, e) => ({
    id_device: d,
    id_endpoint: e,
    name: 'zone',
    widget_behavior: { tutorial_id: product },
  });
  ee.getEndpointConfig = (d, e) => endpoint(d, e);
  ee.getSystemZones = () =>
    /delta ?8000/i.test(product) ? [endpoint(5, 5), endpoint(7, 7)] : [];
  ee.subscribeTo = (id, fn) => {
    ee.sub = fn;
  };
  ee.removeSubscription = () => {};
  C.find = () => ee;
  return ee;
}
// A Delta 8000 zone as measured on a Tydom Home (2026-10-14): the heat pump's change-over
// input (`signal`) fixes heat/cool; a mode against it stops the system (from a stopped
// system: no change); the matching mode brings the zone back with its own setpoint, unless
// the zone itself is stopped (thermicLevel → back by a setpoint; localMode → by NORMAL).
// `lag`: the zone's authorization doesn't follow (seen even on the written zone).
function delta8000(values, signal, lag = false) {
  /* eslint-disable no-param-reassign -- the fake gateway's state */
  let own = values.setpoint;
  let system = values.authorization;
  let zoneStopped = false;
  return (name, value) => {
    if (name === 'comfortMode') {
      if (value === signal) system = value;
      else if (value === 'STOP' || system !== 'STOP') system = 'STOP';
      if (!lag) values.authorization = system;
    }
    if (name === 'thermicLevel' && value === 'STOP') zoneStopped = true;
    if (name === 'localMode') values.localMode = value;
    const free = system !== 'STOP' && values.localMode === 'NORMAL';
    if (name === 'setpoint' && free) {
      zoneStopped = false;
      own = value;
    }
    const on = free && !zoneStopped;
    values.thermicLevel = on ? null : 'ANTI_FROST';
    values.setpoint = on ? own : 7;
  };
  /* eslint-enable no-param-reassign */
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const results = [];
const check = (label, cond, detail = '') =>
  results.push(
    `${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? `  → ${detail}` : ''}`,
  );

async function run(driver, caps, values, steps) {
  const Klass = require(`${B}/drivers/${driver}/device.js`);
  const ctl = fakeController(values);
  const dev = new Klass(
    { id: 'x', mac: 'M', deviceId: 1, endpointId: 1 },
    {},
    caps,
  );
  await dev.onInit();
  await tick();
  await steps(dev, ctl);
  if (dev.errors.length)
    check(`${driver}: no errors`, false, dev.errors.join('; '));
}
(async () => {
  // Values below are taken from the recorded traces (replay-traces.js output).
  await run(
    'shutter',
    ['windowcoverings_set', 'windowcoverings_state'],
    { position: 98, positionCmd: null, thermicDefect: false },
    async (d, c) => {
      check(
        'shutter: position 98 → 0.98',
        d.caps.get('windowcoverings_set') === 0.98,
        String(d.caps.get('windowcoverings_set')),
      );
      check('shutter: available', d.available === true);
      await d.listeners.windowcoverings_set(0.5);
      check(
        'shutter: set 0.5 → PUT position 50',
        JSON.stringify(c.puts.pop()) === '{"name":"position","value":50}',
      );
      await d.listeners.windowcoverings_state('down');
      check(
        'shutter: down → PUT positionCmd DOWN',
        JSON.stringify(c.puts.pop()) ===
          '{"name":"positionCmd","value":"DOWN"}',
      );
      await d.listeners.windowcoverings_state('idle');
      check(
        'shutter: idle → PUT positionCmd STOP',
        JSON.stringify(c.puts.pop()) ===
          '{"name":"positionCmd","value":"STOP"}',
      );
      await c.sub({ name: 'position', value: 30, validity: 'upToDate' });
      await tick();
      check(
        'shutter: push position 30 → 0.3',
        d.caps.get('windowcoverings_set') === 0.3,
      );
    },
  );
  await run(
    'contact',
    ['alarm_contact', 'alarm_battery'],
    { intrusionDetect: false, openState: 'UNLOCKED', battDefect: false },
    async (d, c) => {
      check(
        'contact: openState UNLOCKED → open',
        d.caps.get('alarm_contact') === true,
      );
      await c.sub({ name: 'openState', value: 'LOCKED', validity: 'upToDate' });
      await tick();
      check('contact: LOCKED → closed', d.caps.get('alarm_contact') === false);
      check('contact: sends nothing', c.puts.length === 0);
    },
  );
  await run(
    'contact',
    ['alarm_contact', 'alarm_battery'],
    { intrusionDetect: true, battDefect: false },
    async (d) => {
      check(
        'contact: intrusionDetect true (no openState) → open',
        d.caps.get('alarm_contact') === true,
      );
    },
  );
  await run(
    'smoke',
    ['alarm_smoke', 'alarm_battery'],
    { techSmokeDefect: false, battDefect: true },
    async (d, c) => {
      check(
        'smoke: no smoke, battery alarm on',
        d.caps.get('alarm_smoke') === false &&
          d.caps.get('alarm_battery') === true,
      );
      await c.sub({
        name: 'techSmokeDefect',
        value: true,
        validity: 'upToDate',
      });
      await tick();
      check('smoke: push → alarm', d.caps.get('alarm_smoke') === true);
      await c.sub({
        name: 'techSmokeDefect',
        value: false,
        validity: 'expired',
      });
      await tick();
      check('smoke: expired value ignored', d.caps.get('alarm_smoke') === true);
    },
  );
  await run(
    'temperature',
    ['measure_temperature', 'alarm_battery'],
    { outTemperature: 13.32, battDefect: false },
    async (d) => {
      check(
        'temperature: 13.32 °C',
        d.caps.get('measure_temperature') === 13.32,
      );
    },
  );
  await run(
    'heater',
    ['onoff', 'pilot_wire_mode'],
    { thermicLevel: 'ECO', hvacMode: 'NORMAL' },
    async (d, c) => {
      check(
        'heater: ECO → eco, on',
        d.caps.get('pilot_wire_mode') === 'eco' && d.caps.get('onoff') === true,
      );
      await d.listeners.onoff(false);
      check(
        'heater: off → PUT thermicLevel STOP',
        JSON.stringify(c.puts.pop()) ===
          '{"name":"thermicLevel","value":"STOP"}',
      );
      check(
        'heater: now off',
        d.caps.get('onoff') === false &&
          d.caps.get('pilot_wire_mode') === 'off',
      );
      await d.listeners.onoff(true);
      check(
        'heater: on from off → COMFORT',
        JSON.stringify(c.puts.pop()) ===
          '{"name":"thermicLevel","value":"COMFORT"}',
      );
      await d.setMode('frost');
      check(
        'heater: flow frost → ANTI_FROST',
        JSON.stringify(c.puts.pop()) ===
          '{"name":"thermicLevel","value":"ANTI_FROST"}',
      );
      let threw = false;
      try {
        await d.setMode('bogus');
      } catch {
        threw = true;
      }
      check(
        'heater: unknown mode rejected, nothing sent',
        threw && c.puts.length === 0,
      );
    },
  );
  // Light: on/off-only receiver loses dim; dimmable keeps it.
  for (const [dimmable, expectDim] of [
    [false, false],
    [undefined, true],
  ]) {
    const Klass = require(`${B}/drivers/light/device.js`);
    fakeController({ level: 100 });
    const dev = new Klass(
      { id: 'l', mac: 'M', deviceId: 2, endpointId: 2 },
      { dimmable },
      ['onoff', 'dim'],
    );
    dev.registerMultipleCapabilityListener = (caps) => {
      dev.multi = caps;
    };
    await dev.onInit();
    await tick();
    check(
      `light: dimmable=${dimmable} → dim ${expectDim ? 'kept' : 'removed'}`,
      dev.hasCapability('dim') === expectDim && dev.caps.get('onoff') === true,
      `listens ${dev.multi}`,
    );
  }
  // Thermostat "use as on/off switch" (valve), e.g. a Tybox that only opens a
  // Daikin air inlet.
  const THERMO_CAPS = [
    'measure_temperature',
    'target_temperature',
    'thermostat_mode',
    'onoff',
    'onoff.boost',
    'alarm_battery',
    'alarm_generic.production',
    'alarm_generic.sensor',
  ];
  {
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const ctl = fakeController({
      temperature: 23.3,
      setpoint: 19.5,
      authorization: 'COOLING',
      hvacMode: 'NORMAL',
    });
    const dev = new Klass(
      { id: 't', mac: 'M', deviceId: 3, endpointId: 3 },
      {},
      [...THERMO_CAPS],
      { switch_mode: 'cool' },
    );
    await dev.onInit();
    await tick();
    check(
      'thermostat switch: setpoint/mode/boost hidden',
      !dev.hasCapability('target_temperature') &&
        !dev.hasCapability('thermostat_mode') &&
        !dev.hasCapability('onoff.boost'),
    );
    check(
      'thermostat switch: authorization COOLING → on',
      dev.caps.get('onoff') === true &&
        dev.caps.get('measure_temperature') === 23.3,
    );
    await dev.listeners.onoff(false);
    check(
      'thermostat switch: off → authorization STOP',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"authorization","value":"STOP"}]',
    );
    await dev.listeners.onoff(true);
    check(
      'thermostat switch: on → COOLING + setpoint 10',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"authorization","value":"COOLING"},{"name":"setpoint","value":10}]',
    );
    await ctl.sub({
      name: 'authorization',
      value: 'STOP',
      validity: 'upToDate',
    });
    await tick();
    check(
      'thermostat switch: turned off on the Tydom → off',
      dev.caps.get('onoff') === false,
    );
    await ctl.sub({ name: 'hvacMode', value: 'NORMAL', validity: 'upToDate' });
    await tick();
    check(
      'thermostat switch: hvacMode ignored',
      dev.caps.get('onoff') === false,
    );
    await ctl.sub({ name: 'temperature', value: null, validity: 'upToDate' });
    await tick();
    check(
      'thermostat: null temperature keeps last reading',
      dev.caps.get('measure_temperature') === 23.3,
      String(dev.caps.get('measure_temperature')),
    );
    await dev.onSettings({
      newSettings: { switch_mode: 'no' },
      changedKeys: ['switch_mode'],
    });
    check(
      'thermostat switch: back to normal → controls return',
      dev.hasCapability('target_temperature') &&
        dev.hasCapability('thermostat_mode') &&
        dev.hasCapability('onoff.boost'),
    );
    check(
      'thermostat normal: mode STOP (hvacMode NORMAL) shows as off',
      dev.caps.get('onoff') === false,
    );
    await dev.listeners.onoff(true);
    check(
      'thermostat normal: on → hvacMode NORMAL and its last mode back',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"hvacMode","value":"NORMAL"},{"name":"authorization","value":"COOLING"}]',
    );
    if (dev.errors.length)
      check('thermostat: no errors', false, dev.errors.join('; '));
  }
  {
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const ctl = fakeController({
      temperature: 21,
      setpoint: 20,
      authorization: 'HEATING',
      hvacMode: 'NORMAL',
    });
    const dev = new Klass(
      { id: 'u', mac: 'M', deviceId: 4, endpointId: 4 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    check(
      'thermostat without setting: unchanged (setpoint 20, heat)',
      dev.caps.get('target_temperature') === 20 &&
        dev.caps.get('thermostat_mode') === 'heat' &&
        dev.hasCapability('onoff.boost'),
    );
    await dev.listeners.target_temperature(21.5);
    check(
      'thermostat without setting: setpoint write',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"setpoint","value":21.5}]',
    );
  }

  // Invalid gateway addresses must never crash the app (tydom-client throws
  // synchronously on a bad URL; that crashed 1.3.0).
  {
    const { normalizeHostname } = require(`${B}/tydom/hostname`);
    const cases = [
      [' 192.168.1.50 ', '192.168.1.50'],
      ['http://192.168.1.50/', '192.168.1.50'],
      ['fe80::1a:2506:deb2', '[fe80::1a:2506:deb2]'],
      ['tydom.local', 'tydom.local'],
      ['my tydom', undefined],
      ['', undefined],
    ];
    for (const [input, expected] of cases) {
      check(
        `hostname ${JSON.stringify(input)} → ${expected}`,
        normalizeHostname(input) === expected,
        String(normalizeHostname(input)),
      );
    }
    const Real = require(`${B}/tydom/controller`).default;
    const unhandled = [];
    const onUnhandled = (r) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    const log = { info() {}, debug() {}, warn() {}, error() {} };
    let threw = false;
    let c;
    try {
      c = Real.upsert(log, {
        hostname: 'my tydom',
        username: '001A25BADBAD',
        password: 'x',
        settings: {},
      });
    } catch {
      threw = true;
    }
    await tick();
    check(
      'invalid address: no throw, no unhandled rejection',
      !threw && unhandled.length === 0,
      unhandled.map(String).join(';'),
    );
    check(
      'invalid address: gateway shows a clear error',
      c && c.state === 'error' && /not a valid IP address/.test(c.lastError),
      c && c.lastError,
    );
    Real.remove('001A25BADBAD');
    process.off('unhandledRejection', onUnhandled);

    // A gateway listing an endpoint without meta (leftover of a removed
    // device) must not fail the scan — that left all devices of a user
    // unavailable in 1.2.0–1.3.2.
    const g = Real.upsert(log, {
      hostname: '',
      username: '001A25GHOST0',
      password: 'x',
      settings: {},
    });
    const hvac = (id) => ({
      id_device: id,
      id_endpoint: id,
      name: `Thermostat ${id}`,
      first_usage: 'hvac',
      last_usage: 'electric',
    });
    g.sync = async () => ({
      config: { endpoints: [hvac(1), hvac(2), hvac(3)], groups: [] },
      groups: {},
      meta: [1, 3].map((id) => ({
        id,
        endpoints: [
          {
            id,
            metadata: [
              { name: 'setpoint', type: 'numeric', min: 10, max: 30 },
              { name: 'temperature', type: 'numeric' },
            ],
          },
        ],
      })),
    });
    let scanError = null;
    try {
      await g.scan();
    } catch (err) {
      scanError = err;
    }
    check(
      'scan with a ghost endpoint: completes',
      scanError === null,
      scanError && scanError.message,
    );
    check(
      'scan with a ghost endpoint: other devices kept',
      g
        .getDevices(9)
        .map((d) => d.data.deviceId)
        .join() === '1,3',
      g
        .getDevices(9)
        .map((d) => d.data.deviceId)
        .join(),
    );
    Real.remove('001A25GHOST0');
  }

  // Zone thermostat of a multizone system (Delta 8000 via a Tydom Home, metadata as
  // reported on 2026-10-14): authorization read-only, no hvacMode, on/off = thermicLevel.
  const ZONE_META = [
    {
      name: 'authorization',
      permission: 'r',
      enum_values: ['STOP', 'HEATING', 'COOLING', 'AUTO'],
    },
    { name: 'setpoint', permission: 'rw', min: 10, max: 30 },
    {
      name: 'thermicLevel',
      permission: 'rw',
      enum_values: ['STOP', 'ANTI_FROST'],
    },
    {
      name: 'comfortMode',
      permission: 'w',
      enum_values: ['STOP', 'HEATING', 'COOLING'],
    },
    {
      name: 'localMode',
      permission: 'rw',
      enum_values: ['NORMAL', 'STOP', 'ANTI_FROST', 'ABSENCE'],
    },
  ];
  {
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 23.6,
      setpoint: 21,
      authorization: 'COOLING',
      thermicLevel: null,
      localMode: 'NORMAL',
    };
    const gateway = delta8000(values, 'COOLING');
    const ctl = fakeController(values, ZONE_META, '6b_Delta8000', gateway);
    const dev = new Klass(
      { id: 'z', mac: 'M', deviceId: 5, endpointId: 5 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    check(
      'zone thermostat: on/off and mode titled as zone / all zones',
      dev.options?.onoff?.title?.en === 'Zone on/off' &&
        dev.options?.thermostat_mode?.title?.en === 'Mode (all zones)',
    );
    check(
      'zone thermostat: modes heat / cool only (on/off is onoff; no auto)',
      (dev.options?.thermostat_mode?.values ?? []).map((v) => v.id).join() ===
        'heat,cool',
    );
    check(
      'zone thermostat: on, setpoint 21 remembered',
      dev.caps.get('onoff') === true &&
        dev.getStoreValue('resumeSetpoint') === 21,
    );
    await dev.listeners.onoff(false);
    check(
      'zone thermostat: off → thermicLevel STOP (not hvacMode)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"thermicLevel","value":"STOP"}]',
    );
    await ctl.sub({
      name: 'thermicLevel',
      value: 'ANTI_FROST',
      validity: 'upToDate',
    });
    await ctl.sub({ name: 'setpoint', value: null, validity: 'upToDate' });
    await tick();
    check(
      'zone thermostat: reports ANTI_FROST → off',
      dev.caps.get('onoff') === false,
    );
    // A system stop reports 7 °C: not a setpoint to come back to.
    await ctl.sub({ name: 'setpoint', value: 7, validity: 'upToDate' });
    await tick();
    check(
      'zone thermostat: 7 °C while stopped not remembered',
      dev.getStoreValue('resumeSetpoint') === 21,
    );
    await dev.listeners.onoff(true);
    check(
      'zone thermostat: on → writes the remembered setpoint',
      JSON.stringify(ctl.puts.splice(0)) === '[{"name":"setpoint","value":21}]',
    );
    await ctl.sub({ name: 'thermicLevel', value: null, validity: 'upToDate' });
    await tick();
    check(
      'zone thermostat: thermicLevel cleared → on',
      dev.caps.get('onoff') === true,
    );
    await dev.listeners.thermostat_mode('off');
    check(
      'zone thermostat: mode off → comfortMode STOP (as a Master gives it)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"STOP"}]' &&
        dev.caps.get('onoff') === false,
    );
    const refused = (fn) =>
      fn().then(
        () => null,
        (err) => err.message,
      );
    check(
      'zone thermostat: mode heat against the heat pump (system stopped) → refused, stays off',
      (await refused(() => dev.listeners.thermostat_mode('heat'))) ===
        'thermostat.mode_refused_heat' &&
        JSON.stringify(ctl.puts.splice(0)) ===
          '[{"name":"comfortMode","value":"HEATING"},{"name":"setpoint","value":21}]',
    );
    await dev.listeners.thermostat_mode('cool');
    check(
      'zone thermostat: mode cool → comfortMode COOLING, zone back with its setpoint',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"COOLING"}]' &&
        dev.caps.get('onoff') === true &&
        values.setpoint === 21,
    );
    check(
      'zone thermostat: mode heat while cooling → refused, cooling put back',
      (await refused(() => dev.listeners.thermostat_mode('heat'))) ===
        'thermostat.mode_refused_heat' &&
        JSON.stringify(ctl.puts.splice(0)) ===
          '[{"name":"comfortMode","value":"HEATING"},{"name":"setpoint","value":21},{"name":"comfortMode","value":"COOLING"}]' &&
        dev.caps.get('onoff') === true,
    );
    // Off from the Tydom app (localMode) while the whole system is stopped.
    gateway('localMode', 'ANTI_FROST');
    gateway('comfortMode', 'STOP');
    await dev.listeners.onoff(true);
    check(
      "zone thermostat: on after the Tydom app's off + system stop → localMode NORMAL, system mode",
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"localMode","value":"NORMAL"},{"name":"comfortMode","value":"COOLING"}]' &&
        dev.caps.get('onoff') === true &&
        values.setpoint === 21,
    );
    // Last known mode heating, but the heat pump now says cooling: tries the other one.
    await dev.setStoreValue('systemMode', 'HEATING');
    gateway('comfortMode', 'STOP');
    await dev.listeners.onoff(true);
    check(
      'zone thermostat: on with a refused remembered mode → the other mode',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"HEATING"},{"name":"setpoint","value":21},{"name":"comfortMode","value":"COOLING"}]' &&
        dev.caps.get('onoff') === true,
    );
    check(
      'zone thermostat: mode remembered from the reports',
      dev.getStoreValue('systemMode') === 'COOLING',
    );
    if (dev.errors.length)
      check('zone thermostat: no errors', false, dev.errors.join('; '));
  }
  {
    // The zone's authorization lags behind the system (seen live, 2026-10-14 17:27): judged
    // by the zone running, not by authorization.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 23.4,
      setpoint: 21,
      authorization: 'STOP',
      thermicLevel: null,
      localMode: 'NORMAL',
    };
    const gateway = delta8000(values, 'COOLING', true);
    gateway('comfortMode', 'STOP');
    const ctl = fakeController(values, ZONE_META, '6b_Delta8000', gateway);
    const dev = new Klass(
      { id: 'l', mac: 'M', deviceId: 7, endpointId: 7 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    let error = null;
    await dev.listeners.thermostat_mode('cool').catch((err) => {
      error = err.message;
    });
    check(
      'zone thermostat, late authorization: mode cool accepted once the zone runs',
      error === null &&
        JSON.stringify(ctl.puts.splice(0)) ===
          '[{"name":"comfortMode","value":"COOLING"}]' &&
        dev.caps.get('onoff') === true,
      error ?? '',
    );
    await ctl.sub({
      name: 'authorization',
      value: 'STOP',
      validity: 'upToDate',
    });
    await tick();
    check(
      'zone thermostat, late authorization: a late STOP shows no "off" while it runs',
      dev.caps.get('thermostat_mode') === 'cool' &&
        dev.caps.get('onoff') === true,
      dev.caps.get('thermostat_mode'),
    );
  }
  {
    // The gateway echoes a written mode (~0.7 s) before the thermostat refuses it (seen live,
    // 2026-10-14 21:2x): heat against a heat pump that forces cooling must still put cooling
    // back, show it, and not remember heat.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 24,
      setpoint: 16,
      authorization: 'COOLING',
      thermicLevel: null,
      localMode: 'NORMAL',
    };
    const gateway = delta8000(values, 'COOLING');
    let ctl = null;
    ctl = fakeController(values, ZONE_META, '6b_Delta8000', (name, value) => {
      if (name === 'comfortMode')
        ctl.sub({ name: 'authorization', value, validity: 'upToDate' });
      gateway(name, value);
    });
    const dev = new Klass(
      { id: 'e', mac: 'M', deviceId: 5, endpointId: 5 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    let error = null;
    await dev.listeners.thermostat_mode('heat').catch((err) => {
      error = err.message;
    });
    await tick();
    check(
      'zone thermostat, echoed mode: heat refused → cooling back, shown and remembered',
      error === 'thermostat.mode_refused_heat' &&
        values.authorization === 'COOLING' &&
        dev.caps.get('onoff') === true &&
        dev.caps.get('thermostat_mode') === 'cool' &&
        dev.getStoreValue('systemMode') === 'COOLING',
      `${error} ${values.authorization} ${dev.caps.get(
        'thermostat_mode',
      )} ${dev.getStoreValue('systemMode')}`,
    );
  }
  {
    // Whole system off / back on (flow cards), as when the Estia goes off and on.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 24,
      setpoint: 20,
      authorization: 'COOLING',
      thermicLevel: null,
      localMode: 'NORMAL',
    };
    const ctl = fakeController(
      values,
      ZONE_META,
      '6b_Delta8000',
      delta8000(values, 'COOLING'),
    );
    const dev = new Klass(
      { id: 's', mac: 'M', deviceId: 5, endpointId: 5 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    await dev.setSystemOn(false);
    check(
      'system off → comfortMode STOP, zone off',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"STOP"}]' &&
        values.authorization === 'STOP' &&
        dev.caps.get('onoff') === false,
    );
    await dev.setSystemOn(true);
    check(
      'system on → the accepted mode, zone back on its own setpoint',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"COOLING"}]' &&
        values.setpoint === 20 &&
        dev.caps.get('onoff') === true,
    );
    await dev.setSystemOn(true);
    check(
      'system on while it runs → nothing written (the change-over input sets the mode)',
      ctl.puts.splice(0).length === 0,
    );
    // Switched off by the user, then the system goes off and on: the zone stays off.
    await dev.listeners.onoff(false);
    await dev.setSystemOn(false);
    ctl.puts.splice(0);
    await dev.setSystemOn(true);
    check(
      'system on → a zone the user switched off stays off',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"COOLING"}]' &&
        values.authorization === 'COOLING' &&
        dev.caps.get('onoff') === false,
    );
    if (dev.errors.length)
      check('system on/off: no errors', false, dev.errors.join('; '));
  }
  {
    // Code review 2026-10-15: one scenario per fix, on the measured gateway behaviour.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const zone = async (extra = {}, onPut = null, settings = {}) => {
      const values = {
        temperature: 24,
        setpoint: 20,
        authorization: 'COOLING',
        thermicLevel: null,
        localMode: 'NORMAL',
        ...extra,
      };
      const gateway = delta8000(values, 'COOLING');
      const ctl = fakeController(
        values,
        ZONE_META,
        '6b_Delta8000',
        onPut ? (n, v) => onPut(n, v, gateway) : gateway,
      );
      const dev = new Klass(
        { id: 'r', mac: 'M', deviceId: 5, endpointId: 5 },
        {},
        [...THERMO_CAPS],
        settings,
      );
      await dev.onInit();
      await tick();
      ctl.puts.splice(0);
      return { dev, ctl, values, gateway };
    };
    const message = (p) =>
      p.then(
        () => null,
        (err) => err.message,
      );

    // 1. A late report of the old mode doesn't undo a confirmed one.
    {
      const { dev } = await zone();
      await dev.listeners.thermostat_mode('cool');
      dev.modeWrittenAt = 0; // past the echo window
      await dev.onTydomStateChange({ name: 'authorization', value: 'HEATING' });
      check(
        'review 1: late report after a confirmed mode → mode and memory kept',
        dev.getStoreValue('systemMode') === 'COOLING' &&
          dev.caps.get('thermostat_mode') === 'cool',
        `${dev.getStoreValue('systemMode')} ${dev.caps.get('thermostat_mode')}`,
      );
    }
    // 2. A refused stop writes no other mode.
    {
      const { dev, ctl } = await zone({}, (n, v, gw) => {
        if (!(n === 'comfortMode' && v === 'STOP')) gw(n, v);
      });
      const error = await message(dev.setThermostatMode('off'));
      check(
        'review 2: refused off → only the stop written, reported',
        error === 'thermostat.mode_refused_off' &&
          JSON.stringify(ctl.puts) ===
            '[{"name":"comfortMode","value":"STOP"}]',
        `${error} ${JSON.stringify(ctl.puts)}`,
      );
    }
    // 3. System cards only use zones of this gateway; one whose gateway is down is skipped.
    {
      const { dev, ctl } = await zone();
      const other = new Klass(
        { id: 'x', mac: 'OTHER', deviceId: 5, endpointId: 5 },
        {},
        [...THERMO_CAPS],
        {},
      );
      const down = new Klass(
        { id: 'y', mac: 'M', deviceId: 6, endpointId: 6 },
        {},
        [...THERMO_CAPS],
        {},
      ); // never initialised: no gateway link
      dev.driver = { getDevices: () => [other, down, dev] };
      const zones = dev.systemZones();
      const error = await message(dev.setSystemOn(false));
      check(
        'review 3: other gateway and unreachable zones left out of the system cards',
        zones.length === 1 &&
          zones[0] === dev &&
          error === null &&
          JSON.stringify(ctl.puts) ===
            '[{"name":"comfortMode","value":"STOP"}]',
        `${zones.length} ${error}`,
      );
    }
    // 4. Back from switch mode: the mode list is the zone's again.
    {
      const { dev } = await zone({}, null, { switch_mode: 'heat' });
      await dev.onSettings({
        newSettings: { switch_mode: 'no' },
        changedKeys: ['switch_mode'],
      });
      check(
        'review 4: switch mode back to no → heat/cool only again',
        (dev.options?.thermostat_mode?.values ?? []).map((v) => v.id).join() ===
          'heat,cool',
      );
    }
    // 5. A boost's setpoint is not remembered to resume with.
    {
      const { dev } = await zone();
      dev.caps.set('onoff.boost', true);
      await dev.onTydomStateChange({ name: 'setpoint', value: 30 });
      check(
        'review 5: boost setpoint (30 °C) not remembered',
        dev.getStoreValue('resumeSetpoint') === 20,
        String(dev.getStoreValue('resumeSetpoint')),
      );
    }
    // 6. Two zones switched on together: the system is brought back once.
    {
      const { dev, ctl, gateway } = await zone();
      gateway('comfortMode', 'STOP');
      ctl.puts.splice(0);
      await Promise.all([dev.listeners.onoff(true), dev.listeners.onoff(true)]);
      const modes = ctl.puts.filter((w) => w.name === 'comfortMode');
      check(
        'review 6: two "on" at once → one system mode written',
        modes.length === 1 && dev.caps.get('onoff') === true,
        JSON.stringify(ctl.puts),
      );
    }
    // 7. Switched off here, on again at the thermostat: no longer "off by the user".
    {
      const { dev } = await zone();
      await dev.listeners.onoff(false);
      dev.zoneOffAt = 0; // later on
      await dev.onTydomStateChange({ name: 'thermicLevel', value: null });
      check(
        'review 7: zone running again → zoneOff cleared',
        dev.getStoreValue('zoneOff') === false,
      );
    }
    // 8. System off through a zone already off on its own: judged by authorization.
    {
      const { dev } = await zone({}, (n, v, gw) => {
        if (!(n === 'comfortMode' && v === 'STOP')) gw(n, v);
      });
      await dev.listeners.onoff(false);
      const error = await message(dev.setSystemOn(false));
      check(
        'review 8: stop ignored, written through a stopped zone → not reported as done',
        error === 'thermostat.mode_refused_off',
        String(error),
      );
    }
    // 9. Boost checks the zone's fresh state, not the cached one.
    {
      const { dev, ctl, values } = await zone();
      values.thermicLevel = 'ANTI_FROST'; // stopped, the push missed
      await dev.applyBoost(true);
      check(
        'review 9: boost refused on a zone that is stopped (fresh read)',
        ctl.puts.length === 0 && dev.caps.get('onoff.boost') === false,
        JSON.stringify(ctl.puts),
      );
    }
  }
  {
    // The same zone used as a valve switch (switch_mode cool, e.g. an air inlet).
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const ctl = fakeController(
      {
        temperature: 24.6,
        setpoint: 10,
        authorization: 'COOLING',
        thermicLevel: null,
      },
      ZONE_META,
      '5_Tybox_serie5000',
    );
    const dev = new Klass(
      { id: 'v', mac: 'M', deviceId: 6, endpointId: 6 },
      {},
      [...THERMO_CAPS],
      { switch_mode: 'cool' },
    );
    await dev.onInit();
    await tick();
    await dev.listeners.onoff(false);
    check(
      'zone switch: off → thermicLevel STOP',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"thermicLevel","value":"STOP"}]',
    );
    await dev.listeners.onoff(true);
    check(
      "zone switch: on → setpoint 10 only (heat/cool is the system's)",
      JSON.stringify(ctl.puts.splice(0)) === '[{"name":"setpoint","value":10}]',
    );
    if (dev.errors.length)
      check('zone switch: no errors', false, dev.errors.join('; '));
  }

  {
    // A stand-alone Tybox 5000 on a receiver: same registers, not in the system.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 22,
      setpoint: 19,
      authorization: 'HEATING',
      thermicLevel: null,
      localMode: 'NORMAL',
    };
    const ctl = fakeController(
      values,
      ZONE_META.filter((m) => m.name !== 'comfortMode'),
      '5_Tybox_serie5000',
      delta8000(values, 'HEATING'),
    );
    const dev = new Klass(
      { id: 'w', mac: 'M', deviceId: 8, endpointId: 8 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    await dev.listeners.thermostat_mode('off');
    check(
      'stand-alone Tybox 5000: mode off → this thermostat only (no system stop)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"thermicLevel","value":"STOP"}]',
    );
    await dev.listeners.thermostat_mode('cool');
    check(
      'stand-alone Tybox 5000: mode cool → only turned on (the receiver decides)',
      JSON.stringify(ctl.puts.splice(0)) === '[{"name":"setpoint","value":19}]',
    );
    if (dev.errors.length)
      check('stand-alone Tybox 5000: no errors', false, dev.errors.join('; '));
  }

  {
    // A zone without a writable setpoint (a programmer, as a TYDOM1 Calybox reports it):
    // back on through its last thermicLevel instead of a setpoint.
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const values = {
      temperature: 20,
      authorization: 'HEATING',
      thermicLevel: 'ECO',
    };
    const ctl = fakeController(
      values,
      [
        {
          name: 'authorization',
          permission: 'r',
          enum_values: ['STOP', 'HEATING'],
        },
        {
          name: 'comfortMode',
          permission: 'w',
          enum_values: ['STOP', 'HEATING'],
        },
        {
          name: 'thermicLevel',
          permission: 'rw',
          enum_values: ['ECO', 'COMFORT', 'STOP', 'ANTI_FROST', 'AUTO'],
        },
      ],
      '',
      (name, value) => {
        if (name === 'thermicLevel') values.thermicLevel = value;
      },
    );
    const dev = new Klass(
      { id: 'p', mac: 'M', deviceId: 9, endpointId: 9 },
      {},
      [...THERMO_CAPS],
      {},
    );
    await dev.onInit();
    await tick();
    await dev.listeners.onoff(false);
    await ctl.sub({
      name: 'thermicLevel',
      value: 'STOP',
      validity: 'upToDate',
    });
    await tick();
    ctl.puts.splice(0);
    await dev.listeners.onoff(true);
    check(
      'zone without setpoint: on → back to its last level (ECO)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"thermicLevel","value":"ECO"}]',
    );
    if (dev.errors.length)
      check('zone without setpoint: no errors', false, dev.errors.join('; '));
  }
  {
    // The decision itself on recorded metadata shapes (see tydom-test/replay-traces.js).
    const { thermostatControl } = require(`${B}/tydom/mappings.js`);
    const m = (name, permission, enumValues) => ({
      name,
      permission,
      ...(enumValues ? { enum_values: enumValues } : {}),
    });
    const tybox = thermostatControl([
      m('hvacMode', 'rw', ['NORMAL', 'STOP', 'ANTI_FROST']),
      m('authorization', 'rw', ['STOP', 'HEATING']),
      m('thermicLevel', 'rw', ['ECO', 'COMFORT', 'STOP', 'ANTI_FROST']),
      m('setpoint', 'rw'),
    ]);
    check(
      'control: Tybox with hvacMode stays on hvacMode/authorization',
      !tybox.zone,
    );
    const { thermostatModes } = require(`${B}/tydom/mappings.js`);
    check(
      'modes: Tybox heating only → heat (off is its on/off, no cool, no auto)',
      thermostatModes([
        m('hvacMode', 'rw', ['NORMAL', 'STOP', 'ANTI_FROST']),
        m('authorization', 'rw', ['STOP', 'HEATING']),
      ]).join() === 'heat',
    );
    check(
      'modes: no on/off of its own → off stays a mode',
      thermostatModes([
        m('authorization', 'rw', ['STOP', 'HEATING', 'COOLING', 'AUTO']),
      ]).join() === 'heat,cool,auto,off',
    );
    check(
      "modes: nothing known → Homey's own list",
      thermostatModes([]).length === 0,
    );
    const delta = thermostatControl(ZONE_META);
    check(
      'control: Delta 8000 zone → thermicLevel + comfortMode, resume by setpoint',
      delta.zone && delta.comfortMode && delta.resumeBySetpoint,
    );
  }

  console.log(results.join('\n'));
  const passed = results.filter((r) => r.startsWith('PASS')).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
