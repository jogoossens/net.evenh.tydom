/* eslint-disable no-console */
/**
 * Read-only dump of everything that decides a thermostat's on/off and heat/cool:
 * per-thermostat metadata (permissions, enum values) and data, plus /home/hvac and
 * /areas. Usage: node tydom-test/test-hvac-zones.js (credentials as in _common.js).
 * Stop the Homey app first: the gateway serves one local connection.
 */
const { loadCreds } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const KEYS =
  /hvac|author|thermic|comfort|mode|setpoint|level|anti|boost|use|temp|on$/i;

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
  const config = await client.get('/configs/file');
  const meta = await client.get('/devices/meta');
  for (const ep of (config.endpoints || []).filter((x) =>
    /hvac|thermo|sh_hvac/i.test(x.first_usage),
  )) {
    const { id_device: d, id_endpoint: e, name, first_usage: fu } = ep;
    const m = (meta.find((x) => x.id === d)?.endpoints || []).find(
      (x) => x.id === e,
    );
    const data = await client.get(`/devices/${d}/endpoints/${e}/data`);
    console.log(`\n=== ${name} (${fu}) device=${d} endpoint=${e} ===`);
    for (const md of (m?.metadata || []).filter((x) => KEYS.test(x.name))) {
      const v = (data.data || []).find((x) => x.name === md.name);
      console.log(
        `${md.name.padEnd(22)} perm=${md.permission} ${
          md.enum_values ? `enum=${md.enum_values.join('/')}` : ''
        } value=${JSON.stringify(v?.value)}`,
      );
    }
  }
  for (const p of ['/home/hvac/data', '/areas/meta', '/areas/data']) {
    try {
      console.log(
        `\n=== ${p} ===\n${JSON.stringify(await client.get(p)).slice(0, 1500)}`,
      );
    } catch (err) {
      console.log(`\n=== ${p} === ERROR ${err.message}`);
    }
  }

  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
