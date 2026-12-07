import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('coolify security hardening enforces EXCLUDED_TENANTS, /qr tickets and relink auth', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL('./coolify-security-fixture.mjs', import.meta.url))],
    { timeout: 15000 }
  );
  assert.match(stdout, /COOLIFY_SECURITY_OK/);
});
