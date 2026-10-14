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
    };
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
// the gateway metadata of that endpoint).
function fakeController(values, meta = [], product = '') {
  const ee = new (require('events'))();
  ee.ready = true;
  ee.puts = [];
  ee.getDeviceState = async () =>
    Object.entries(values).map(([name, value]) => ({ name, value }));
  ee.putData = async (d, e, name, value) => {
    ee.puts.push({ name, value });
  };
  ee.updateThermostatMode = async (d, e, value) => {
    ee.puts.push({ name: 'authorization', value });
  };
  ee.updateThermostatTemperature = async (d, e, value) => {
    ee.puts.push({ name: 'setpoint', value });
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
    await dev.listeners.onoff(true);
    check(
      'thermostat normal: onoff → hvacMode again',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"hvacMode","value":"NORMAL"}]',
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
  ];
  {
    const Klass = require(`${B}/drivers/thermostat/device.js`);
    const ctl = fakeController(
      {
        temperature: 23.6,
        setpoint: 21,
        authorization: 'COOLING',
        thermicLevel: null,
      },
      ZONE_META,
      '6b_Delta8000',
    );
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
    // Homey sets the capability itself when the user picks a mode.
    dev.caps.set('thermostat_mode', 'off');
    await dev.listeners.thermostat_mode('off');
    check(
      'zone thermostat: mode off → comfortMode STOP (as a Master gives it)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"STOP"}]',
    );
    await ctl.sub({
      name: 'authorization',
      value: 'COOLING',
      validity: 'upToDate',
    });
    await tick();
    check(
      'zone thermostat: old mode reported within ~90 s keeps "off" shown',
      dev.caps.get('thermostat_mode') === 'off',
    );
    await dev.listeners.thermostat_mode('heat');
    check(
      'zone thermostat: mode heat → comfortMode HEATING (zone already on)',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"HEATING"}]',
    );
    await ctl.sub({
      name: 'authorization',
      value: 'STOP',
      validity: 'upToDate',
    });
    await tick();
    check(
      'zone thermostat: system stop (authorization STOP) → off',
      dev.caps.get('onoff') === false,
    );
    await ctl.sub({
      name: 'thermicLevel',
      value: 'ANTI_FROST',
      validity: 'upToDate',
    });
    await tick();
    await dev.listeners.thermostat_mode('cool');
    check(
      'zone thermostat: mode cool on a stopped zone → comfortMode + zone back on',
      JSON.stringify(ctl.puts.splice(0)) ===
        '[{"name":"comfortMode","value":"COOLING"},{"name":"setpoint","value":21}]',
    );
    dev.timers.splice(-2);
    check(
      'zone thermostat: re-read scheduled after each command',
      dev.timers.length === 4,
    );
    if (dev.errors.length)
      check('zone thermostat: no errors', false, dev.errors.join('; '));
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
    const ctl = fakeController(
      {
        temperature: 22,
        setpoint: 19,
        authorization: 'HEATING',
        thermicLevel: null,
      },
      ZONE_META.filter((m) => m.name !== 'comfortMode'),
      '5_Tybox_serie5000',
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
    const ctl = fakeController(
      { temperature: 20, authorization: 'HEATING', thermicLevel: 'ECO' },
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
