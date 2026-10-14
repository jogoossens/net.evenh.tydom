/* eslint-disable no-console */
// Prints the on/off and heat/cool registers of every hvac endpoint plus /home/hvac. Read-only.
const { loadCreds } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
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
  for (const ep of (config.endpoints || []).filter(
    (x) => x.first_usage === 'hvac',
  )) {
    const d = await client.get(
      `/devices/${ep.id_device}/endpoints/${ep.id_endpoint}/data`,
    );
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
      ep.name.padEnd(8),
      JSON.stringify(pick),
    );
  }
  console.log('home', JSON.stringify(await client.get('/home/hvac/data')));
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
