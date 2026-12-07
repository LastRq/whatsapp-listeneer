import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kindev-coolify-sec-'));
process.env.NODE_ENV = 'test';
process.env.AUTH_DATA_DIR = temporary;
process.env.SUPABASE_URL = 'https://database.test';
process.env.SUPABASE_KEY = 'test-private-key';
process.env.ADMIN_KEY = 'test-admin-secret-key-for-coolify';
process.env.EXCLUDED_TENANTS = 'kindev';

const network = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname === '127.0.0.1') return network(input, options);
  if (url.hostname !== 'database.test') return new Response('{}', { status: 503 });
  if (url.pathname === '/auth/v1/user') return Response.json({ id: 'user-client-a' });
  if (url.pathname === '/rest/v1/tenant_memberships') return Response.json([{ tenant_id: 'client_a', role: 'client' }]);
  if (url.pathname === '/rest/v1/tenants') return Response.json([{ id: 'client_a' }]);
  return Response.json([]);
};

let server;
try {
  const { app } = await import('../src/index.js');
  const { makeLinkTicket } = await import('../src/account-auth.js');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;

  // 1. /health reports excludedTenants and ok: true
  const healthRes = await network(base + '/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.deepEqual(health.excludedTenants, ['kindev']);

  // 2. Excluded tenant ('kindev') is blocked on WhatsApp status, /qr, /relink, and /link-ticket
  assert.equal((await network(base + '/api/status?tenant=kindev')).status, 409);
  const validKindevTicket = makeLinkTicket('kindev', 'admin-1');
  assert.equal((await network(base + '/qr?tenant=kindev&ticket=' + encodeURIComponent(validKindevTicket))).status, 409);
  assert.equal((await network(base + '/api/whatsapp/relink?tenant=kindev&ticket=' + encodeURIComponent(validKindevTicket), { method: 'POST' })).status, 409);
  assert.equal((await network(base + '/api/whatsapp/link-ticket', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId: 'kindev' })
  })).status, 403); // client_a cannot request kindev ticket; superadmin gets 409

  // 3. V1 closed: unauthenticated /api/whatsapp/relink returns 401 (no Boolean(tenant) bypass)
  assert.equal((await network(base + '/api/whatsapp/relink?tenant=client_a', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId: 'client_a' })
  })).status, 401);

  // 4. V2 closed: /qr without ticket or with bad ticket returns 401 and does not spawn phantom directories
  assert.equal((await network(base + '/qr?tenant=evzlqd')).status, 401);
  assert.equal((await network(base + '/qr?tenant=client_a&ticket=forged')).status, 401);
  assert.equal(fs.existsSync(path.join(temporary, 'tenants', 'evzlqd')), false);

  // 5. Valid ticket on /qr succeeds for allowed tenant
  const clientTicket = makeLinkTicket('client_a', 'user-client-a');
  assert.equal((await network(base + '/qr?tenant=client_a&ticket=' + encodeURIComponent(clientTicket))).status, 200);

  console.log('COOLIFY_SECURITY_OK');
} catch (error) {
  process.stderr.write(String(error?.stack || error) + '\n');
  process.exitCode = 1;
} finally {
  server?.close();
  globalThis.fetch = network;
  fs.rmSync(temporary, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}
