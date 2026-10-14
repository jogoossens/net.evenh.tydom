/* eslint-disable no-console */
/**
 * Tries the remaining "off" registers of Delta 8000 / Tybox thermostats and prints the state of
 * all hvac endpoints after each step: localMode STOP on a zone, comfortMode STOP on the Master.
 * ZONE / MASTER = device ids (endpoint = device). Writes! Restores at the end.
 * Stop the Homey app first: the gateway serves one local connection.
 */
const { loadCreds } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const ZONE = Number(process.env.ZONE);
const MASTER = Number(process.env.MASTER);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = () => new Date().toTimeString().slice(0, 8);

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
  const hvac = (config.endpoints || []).filter((x) => x.first_usage === 'hvac');
  const show = async (label) => {
    const out = [];
    for (const ep of hvac) {
      const d = await client.get(
        `/devices/${ep.id_device}/endpoints/${ep.id_endpoint}/data`,
      );
      const v = Object.fromEntries(
        (d.data || [])
          .filter((x) =>
            /^(authorization|thermicLevel|localMode|setpoint)$/.test(x.name),
          )
          .map((x) => [x.name, x.value]),
      );
      out.push(
        `${ep.name}: ${v.authorization}/${v.thermicLevel}/${v.localMode}/${v.setpoint}`,
      );
    }
    console.log(t(), label.padEnd(34), out.join(' | '));
  };
  const put = (dev, name, value) =>
    client.put(`/devices/${dev}/endpoints/${dev}/data`, [{ name, value }]);
  console.log(
    'format per thermostat: authorization/thermicLevel/localMode/setpoint',
  );
  await show('start');
  await put(ZONE, 'setpoint', 21);
  await sleep(8000);
  await show('A0 zone resumed (setpoint 21)');
  await put(ZONE, 'localMode', 'STOP');
  await sleep(8000);
  await show('A1 zone localMode STOP');
  await sleep(45000);
  await show('A2 +45 s');
  await put(ZONE, 'localMode', 'NORMAL');
  await sleep(8000);
  await show('A3 zone localMode NORMAL');
  await put(MASTER, 'comfortMode', 'STOP');
  await sleep(8000);
  await show('B1 master comfortMode STOP');
  await sleep(45000);
  await show('B2 +45 s');
  await sleep(45000);
  await show('B3 +90 s');
  await put(MASTER, 'comfortMode', 'COOLING');
  await sleep(8000);
  await show('B4 master comfortMode COOLING');
  await sleep(60000);
  await show('B5 +60 s');
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
