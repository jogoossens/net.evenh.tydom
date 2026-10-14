/* eslint-disable no-console */
// comfortMode on a (non-Master) zone: STOP, then back to MODE (default COOLING); prints all hvac
// endpoints (authorization/thermicLevel/localMode/setpoint). DEVICE = zone. Writes!
const { loadCreds, loadDevice } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const { device } = loadDevice();
const MODE = process.env.MODE || 'COOLING';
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
    console.log(t(), label.padEnd(30), out.join(' | '));
  };
  const put = (name, value) =>
    client.put(`/devices/${device}/endpoints/${device}/data`, [
      { name, value },
    ]);
  await show('start');
  await put('comfortMode', 'STOP');
  await sleep(8000);
  await show('zone comfortMode STOP');
  await sleep(40000);
  await show('+45 s');
  await put('comfortMode', MODE);
  await sleep(8000);
  await show(`zone comfortMode ${MODE}`);
  await sleep(40000);
  await show('+45 s');
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
