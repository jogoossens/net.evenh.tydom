/* eslint-disable no-console */
/**
 * Read-only dump of every gateway file that may describe how thermostats belong together
 * (Master, zones, groups): /configs/file, /groups/file, /devices/cmeta, /areas/*, /moments/file,
 * /scenarios/file, /home/hvac/data. Writes each to OUT_DIR (default ./tydom-dump) as JSON.
 * Stop the Homey app first: the gateway serves one local connection.
 */
const fs = require('fs');
const path = require('path');
const { loadCreds } = require('./_common');
const { createClient } = require('../node_modules/tydom-client');

const { hostname, username, password } = loadCreds();
const OUT = process.env.OUT_DIR || path.join(process.cwd(), 'tydom-dump');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const client = createClient({
    hostname,
    username,
    password,
    followUpDebounce: 500,
    retryOnClose: false,
  });
  await client.connect();
  await client.get('/ping');
  for (const p of [
    '/configs/file',
    '/groups/file',
    '/devices/meta',
    '/devices/cmeta',
    '/devices/data',
    '/areas/file',
    '/areas/meta',
    '/areas/data',
    '/moments/file',
    '/scenarios/file',
    '/home/hvac/data',
    '/info',
    '/configs/gateway/api_mode',
  ]) {
    try {
      const r = await client.get(p);
      fs.writeFileSync(
        path.join(OUT, `${p.replace(/\//g, '_').replace(/^_/, '')}.json`),
        JSON.stringify(r, null, 2),
      );
      console.log('ok  ', p, JSON.stringify(r).length, 'bytes');
    } catch (err) {
      console.log('fail', p, err.message);
    }
  }
  client.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
