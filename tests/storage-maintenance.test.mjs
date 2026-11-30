import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneAuthStorage } from '../src/storage-maintenance.js';
import { createTenantIngestion } from '../src/tenant-ingestion.js';

test('pruneAuthStorage removes backups, sender-keys, and tmp files while preserving active WhatsApp session keys', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kindev-storage-'));
  try {
    const tenantDir = path.join(root, 'tenants', 'gabriel_miranda_gi1yk');
    const relinkDir = path.join(root, 'relink-backups', 'gabriel_miranda_gi1yk', '1700000000');
    const preV7Dir = path.join(root, 'pre-v7-backup', 'gabriel_miranda_gi1yk');
    const inboxDir = path.join(root, 'ingestion-inbox');

    for (const d of [tenantDir, relinkDir, preV7Dir, inboxDir]) fs.mkdirSync(d, { recursive: true });

    // Critical active files that MUST survive
    fs.writeFileSync(path.join(tenantDir, 'creds.json'), '{"me":{"id":"593982315408"}}');
    fs.writeFileSync(path.join(tenantDir, 'session-593999999999.0.json'), '{}');
    fs.writeFileSync(path.join(tenantDir, 'pre-key-12.json'), '{}');
    fs.writeFileSync(path.join(tenantDir, 'lid-mapping-12345.json'), '{}');
    fs.writeFileSync(path.join(tenantDir, 'app-state-sync-key-AAAA.json'), '{}');
    fs.writeFileSync(path.join(inboxDir, 'a'.repeat(64) + '.json'), '{"tenantId":"gabriel_miranda_gi1yk"}');
    fs.writeFileSync(path.join(preV7Dir, '.complete'), '2026-11-08T00:00:00Z');

    // Bloat files that MUST be removed
    fs.writeFileSync(path.join(tenantDir, 'sender-key-status@broadcast--123.json'), '{}');
    fs.writeFileSync(path.join(tenantDir, 'sender-key-120363000@g.us--456.json'), '{}');
    fs.writeFileSync(path.join(tenantDir, 'partial.json.abc123.tmp'), '');
    fs.writeFileSync(path.join(relinkDir, 'creds.json'), '{}');
    fs.writeFileSync(path.join(preV7Dir, 'session-old.json'), '{}');
    fs.writeFileSync(path.join(inboxDir, 'broken.json.ff00aa.tmp'), '');
    fs.writeFileSync(path.join(root, 'firestore_leads_cache.json'), '[]');

    const report = pruneAuthStorage(root);
    assert.equal(report.prunedFiles, 7);

    assert.equal(fs.existsSync(path.join(tenantDir, 'creds.json')), true);
    assert.equal(fs.existsSync(path.join(tenantDir, 'session-593999999999.0.json')), true);
    assert.equal(fs.existsSync(path.join(tenantDir, 'pre-key-12.json')), true);
    assert.equal(fs.existsSync(path.join(tenantDir, 'lid-mapping-12345.json')), true);
    assert.equal(fs.existsSync(path.join(tenantDir, 'app-state-sync-key-AAAA.json')), true);
    assert.equal(fs.existsSync(path.join(inboxDir, 'a'.repeat(64) + '.json')), true);
    assert.equal(fs.existsSync(path.join(preV7Dir, '.complete')), true);

    assert.equal(fs.existsSync(path.join(tenantDir, 'sender-key-status@broadcast--123.json')), false);
    assert.equal(fs.existsSync(path.join(relinkDir)), false);
    assert.equal(fs.existsSync(path.join(preV7Dir, 'session-old.json')), false);
    assert.equal(fs.existsSync(path.join(inboxDir, 'broken.json.ff00aa.tmp')), false);
    assert.equal(fs.existsSync(path.join(root, 'firestore_leads_cache.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tenant ingestion still saves leads to Supabase and fires CAPI when disk throws ENOSPC', async () => {
  const savedBodies = [];
  let deliveredLead = null;
  const fullDiskInbox = {
    put() {
      const err = new Error("ENOSPC: no space left on device, open '/var/data/auth_baileys/ingestion-inbox/x.tmp'");
      err.code = 'ENOSPC';
      throw err;
    },
    remove() {}
  };

  const ingestion = createTenantIngestion({
    inbox: fullDiskInbox,
    leadMinMessages: 1,
    deliver: async lead => { deliveredLead = lead; },
    request: async (url, options = {}) => {
      if (options.method === 'POST') {
        savedBodies.push(options.body);
        return [options.body];
      }
      return [];
    }
  });

  const res = await ingestion.save({
    tenantId: 'gabriel_miranda_gi1yk',
    phone: '593987654321',
    messageId: 'MSG_1',
    message: 'Quiero la Promo 1: Limpieza + Blanqueamiento ($60)'
  });

  assert.equal(res.saved, true);
  assert.equal(savedBodies.length, 1);
  assert.equal(savedBodies[0].tenant_id, 'gabriel_miranda_gi1yk');
  await new Promise(r => setImmediate(r));
  assert.ok(deliveredLead);
});
