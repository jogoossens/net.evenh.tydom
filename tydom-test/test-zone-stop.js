/* eslint-disable no-console */
/**
 * Writes the on/off registers of a zone thermostat and of the whole system, reading back
 * what the gateway reports. DEVICE = the zone thermostat (endpoint = device). Steps:
 * zone thermicLevel STOP → resume (""), then /home/hvac STOP → previous mode. Each step waits
 * WAIT_S seconds (default 90) so a pump stop shows on a power meter.
 * Stop the Homey app first: the gateway serves one local connection.
 */
const { loadCreds, loadDevice } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const { device, endpoint } = loadDevice();
const WAIT = Number(process.env.WAIT_S || 90) * 1000;
const t = () => new Date().toTimeString().slice(0, 8);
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
          /thermicLevel|localMode|authorization|setpoint|useMode/.test(x.name),
        )
        .map((x) => [x.name, x.value]),
    );
    const home = await client.get('/home/hvac/data');
    console.log(
      t(),
      label.padEnd(28),
      JSON.stringify(pick),
      'home',
      JSON.stringify(home.mode),
    );
  };
  const put = (name, value) => client.put(uri, [{ name, value }]);
  await show('start');
  const homeBefore = (await client.get('/home/hvac/data')).mode;
  await put('thermicLevel', 'STOP');
  await sleep(5000);
  await show('zone thermicLevel STOP');
  await sleep(WAIT);
  await show('after wait');
  await put('thermicLevel', '');
  await sleep(5000);
  await show('zone thermicLevel ""');
  await sleep(WAIT);
  await show('after wait');
  await client.put('/home/hvac/data', { mode: 'STOP' });
  await sleep(5000);
  await show('home STOP');
  await sleep(WAIT);
  await show('after wait');
  await client.put('/home/hvac/data', { mode: homeBefore });
  await sleep(5000);
  await show(`home ${homeBefore}`);
  await sleep(WAIT);
  await show('after wait');
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
