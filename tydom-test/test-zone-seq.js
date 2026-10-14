/* eslint-disable no-console, no-await-in-loop */
// Writes STEPS ("Zone:name=value;seconds", comma-separated) to the hvac endpoints by name,
// polling all of them every POLL ms (default 2000) and printing each change. Writes!
// Stop the Homey app first (one local connection). Example:
//   POLL=300 STEPS="Living:comfortMode=HEATING;12,Living:comfortMode=COOLING;10" node tydom-test/test-zone-seq.js
const { loadCreds } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const t = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(4)}s`;
(async () => {
  const c = createClient({
    hostname,
    username,
    password,
    followUpDebounce: 500,
    retryOnClose: false,
  });
  await c.connect();
  await c.get('/ping');
  const cfg = await c.get('/configs/file');
  const hvac = cfg.endpoints.filter((x) => x.first_usage === 'hvac');
  const last = {};
  const poll = async () => {
    for (const ep of hvac) {
      const d = await c.get(
        `/devices/${ep.id_device}/endpoints/${ep.id_endpoint}/data`,
      );
      const v = d.data
        .filter((x) =>
          /^(authorization|thermicLevel|localMode|setpoint)$/.test(x.name),
        )
        .map((x) => `${x.name.slice(0, 5)}=${x.value}`)
        .join(' ');
      if (last[ep.name] !== v) {
        console.log(t(), '   ', ep.name.padEnd(8), v);
        last[ep.name] = v;
      }
    }
  };
  await poll();
  for (const step of (process.env.STEPS || '').split(',').filter(Boolean)) {
    const [what, wait] = step.split(';');
    const [zone, kv] = what.split(':');
    const [name, raw] = kv.split('=');
    const ep = hvac.find((x) => x.name === zone);
    const value = Number.isNaN(Number(raw)) ? raw : Number(raw);
    await c.put(`/devices/${ep.id_device}/endpoints/${ep.id_endpoint}/data`, [
      { name, value },
    ]);
    console.log(t(), 'PUT', zone, name, value);
    const end = Date.now() + Number(wait || 30) * 1000;
    while (Date.now() < end) {
      await sleep(Number(process.env.POLL || 2000));
      await poll();
    }
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
