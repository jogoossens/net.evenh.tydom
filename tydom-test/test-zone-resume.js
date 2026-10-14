/* eslint-disable no-console */
// Tries ways to bring a stopped (ANTI_FROST) zone thermostat back, reading back after each.
// DEVICE = thermostat, SETPOINT = cooling/heating setpoint to restore. Writes!
const { loadCreds, loadDevice } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const { device, endpoint } = loadDevice();
const SETPOINT = Number(process.env.SETPOINT || 21);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const client = createClient({
    hostname,
    username,
    password,
    followUpDebounce: 500,
    retryOnClose: false,
  });
  await client.connect();
  await client.get('/ping');
  const uri = `/devices/${device}/endpoints/${endpoint}/data`;
  const show = async (label) => {
    const d = await client.get(uri);
    const pick = Object.fromEntries(
      (d.data || [])
        .filter((x) =>
          /thermicLevel|localMode|authorization|^setpoint|coolSetpoint|heatSetpoint/.test(
            x.name,
          ),
        )
        .map((x) => [x.name, x.value]),
    );
    console.log(
      new Date().toTimeString().slice(0, 8),
      label.padEnd(26),
      JSON.stringify(pick),
    );
    return pick;
  };
  let s = await show('start');
  const tries = [
    ['thermicLevel null', [{ name: 'thermicLevel', value: null }]],
    ['localMode NORMAL', [{ name: 'localMode', value: 'NORMAL' }]],
    [`setpoint ${SETPOINT}`, [{ name: 'setpoint', value: SETPOINT }]],
  ];
  for (const [label, body] of tries) {
    if (s.thermicLevel == null && s.setpoint != null) break;
    await client.put(uri, body);
    await sleep(15000);
    s = await show(label);
  }
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
