import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { requireTenant, tenantKey } from './tenant-ingestion.js';

export function createDurableInbox(directory) {
  try { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch {}
  function fileFor(payload) {
    const tenant = requireTenant(payload.tenantId);
    const id = crypto.createHash('sha256').update(tenantKey(tenant, payload.messageId || JSON.stringify(payload))).digest('hex');
    return path.join(directory, id + '.json');
  }
  return {
    fileFor,
    put(payload) {
      const file = fileFor(payload);
      const temporary = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 });
        fs.renameSync(temporary, file);
        return file;
      } catch (err) {
        try { fs.rmSync(temporary, { force: true }); } catch {}
        throw err;
      }
    },
    remove(file) { if (file) try { fs.rmSync(file, { force: true }); } catch {} },
    pending() {
      if (!fs.existsSync(directory)) return [];
      return fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
        try { return [JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))]; }
        catch { console.warn('[Inbox] No se pudo leer una entrada pendiente.'); return []; }
      });
    }
  };
}
