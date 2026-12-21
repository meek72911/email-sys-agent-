import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { randomUUID, createHmac } from 'node:crypto';
import { createDemoDb } from './demo-db.mjs';

// Next loads these automatically. Never mix a configured project with the disposable demo.
for (const path of ['.env', '.env.local', '.env.development', '.env.development.local']) {
  if (existsSync(path)) throw Error('Use a clean checkout without ' + path + ' to run the local demo.');
}

const host = '127.0.0.1';
const user = { id: randomUUID(), email: 'operator@example.invalid', role: 'authenticated',
  aud: 'authenticated', app_metadata: {}, user_metadata: {} };
const password = randomUUID();
const database = await createDemoDb(user.id);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const secret = randomUUID();
let token;
function session() {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { sub: user.id, email: user.email, aud: user.aud, role: user.role, iat, exp: iat + 86400 };
  const payload = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
  token = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
  return { access_token: token, refresh_token: randomUUID(), token_type: 'bearer',
    expires_in: 86400, expires_at: claims.exp, user };
}

// Minimal Supabase-shaped transport. One synthetic session, no hosted fallback.
const backend = createServer(async (req, res) => {
  function send(status, data) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://' + host);
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 50000) return send(413, { message: 'Too large' });
    }
    const input = JSON.parse(raw || '{}');
    if (pathname === '/auth/v1/token' && req.method === 'POST'
        && input.email === user.email && input.password === password) return send(200, session());
    if (!token || req.headers.authorization !== 'Bearer ' + token) return send(401, { message: 'Sign in' });
    if (pathname === '/auth/v1/user') return send(200, user);
    if (pathname === '/auth/v1/logout') {
      token = undefined;
      return send(200, {});
    }
    if (req.method === 'GET' && pathname.startsWith('/rest/v1/')) {
      return send(200, await database.get(pathname.slice('/rest/v1/'.length), searchParams));
    }
    if (req.method === 'POST' && pathname.startsWith('/rest/v1/rpc/')) {
      return send(200, await database.rpc(pathname.slice('/rest/v1/rpc/'.length), input) ?? null);
    }
    return send(404, { message: 'Unavailable in the local demo' });
  } catch (error) {
    console.warn('Local operation failed', error.message);
    send(400, { message: 'Local operation failed' });
  }
});

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

let child;
try {
  const backendPort = await listen(backend);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://' + host + ':' + port;
  const env = Object.fromEntries(['PATH','HOME','TMPDIR','TEMP','TMP','SystemRoot','USERPROFILE']
    .map(key => [key, process.env[key]]).filter(([, value]) => value));
  child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', host, '-p', String(port)], {
    stdio: 'inherit',
    env: { ...env, NEXT_TELEMETRY_DISABLED: '1', RELAY_LOCAL_DEMO: 'true',
      NEXT_PUBLIC_SUPABASE_URL: 'http://' + host + ':' + backendPort,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'synthetic-key',
      RELAY_ENABLE_DEMO_LOGIN: 'true', RELAY_DEMO_EMAIL: user.email, RELAY_DEMO_PASSWORD: password },
  });
  const exited = once(child, 'exit');
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill());
  const deadline = Date.now() + 180000;
  while (true) {
    if (child.exitCode !== null || child.signalCode) throw Error('Next stopped before the demo was ready.');
    if (Date.now() >= deadline) throw Error('Timed out waiting for the local login page.');
    try {
      const response = await fetch(base + '/login', { signal: AbortSignal.timeout(90000), redirect: 'error' });
      if (response.ok && (await response.text()).includes('Open synthetic demo')) break;
    } catch {
      // The dev server may still be starting.
    }
    await delay(250);
  }
  console.log('Open ' + base + '/login → Open synthetic demo. Ctrl+C stops and clears the demo.');
  if (process.argv.includes('--test')) {
    const { verifyDemo } = await import('./verify-demo.mjs');
    await verifyDemo(base, database);
  } else {
    const [code] = await exited;
    process.exitCode = code ?? 0;
  }
} finally {
  if (child && child.exitCode === null && !child.signalCode) child.kill();
  backend.close();
  await database.db.close();
}
