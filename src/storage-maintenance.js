import fs from 'node:fs';
import path from 'node:path';

let lastMaintenanceReport = null;

export function isDiskSpaceError(error) {
  const code = error?.code || '';
  const msg = String(error?.message || '');
  return code === 'ENOSPC' || code === 'EDQUOT' || /ENOSPC|no space left on device|disk quota exceeded/i.test(msg);
}

function safeUnlink(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function pruneTenantAuthFolder(folderPath, nowMs) {
  let removed = 0;
  let kept = 0;
  if (!fs.existsSync(folderPath)) return { removed, kept };

  let entries = [];
  try {
    entries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch {
    return { removed, kept };
  }

  const thirtyDaysMs = 30 * 24 * 3600 * 1000;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const full = path.join(folderPath, name);

    // 1. Orphaned atomic write temp files
    if (name.endsWith('.tmp')) {
      if (safeUnlink(full)) removed++;
      continue;
    }

    // 2. Group & Status broadcast sender keys (groups/broadcasts are ignored by listener)
    if (/^sender-key(-memory)?-.*\.json$/.test(name)) {
      if (safeUnlink(full)) removed++;
      continue;
    }

    // 3. Stale tctoken / device-list metadata older than 30 days (re-fetched on demand)
    if (/^(tctoken|device-list)-.*\.json$/.test(name)) {
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > thirtyDaysMs && safeUnlink(full)) {
          removed++;
          continue;
        }
      } catch {}
    }

    kept++;
  }
  return { removed, kept };
}

function pruneInboxFolder(folderPath, nowMs, maxAgeMs = 7 * 24 * 3600 * 1000) {
  let removed = 0;
  let kept = 0;
  if (!fs.existsSync(folderPath)) return { removed, kept };

  let entries = [];
  try {
    entries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch {
    return { removed, kept };
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const full = path.join(folderPath, name);

    if (name.endsWith('.tmp')) {
      if (safeUnlink(full)) removed++;
      continue;
    }

    try {
      const st = fs.statSync(full);
      if (nowMs - st.mtimeMs > maxAgeMs && safeUnlink(full)) {
        removed++;
        continue;
      }
    } catch {}
    kept++;
  }
  return { removed, kept };
}

function countAndRemoveTree(dirPath, { keepMarkerFile = null } = {}) {
  let removed = 0;
  if (!fs.existsSync(dirPath)) return removed;

  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return removed;
  }

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      removed += countAndRemoveTree(full, { keepMarkerFile });
      try {
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } catch {}
    } else if (entry.isFile()) {
      if (keepMarkerFile && entry.name === keepMarkerFile) continue;
      if (safeUnlink(full)) removed++;
    }
  }
  return removed;
}

export function pruneAuthStorage(authDir, { now = Date.now() } = {}) {
  let prunedFiles = 0;
  const activeFilesByDir = {};

  if (!authDir || !fs.existsSync(authDir)) {
    lastMaintenanceReport = { ranAt: new Date(now).toISOString(), prunedFiles: 0, activeFilesByDir };
    return lastMaintenanceReport;
  }

  // 1. Remove dead relink-backups completely
  const relinkDir = path.join(authDir, 'relink-backups');
  if (fs.existsSync(relinkDir)) {
    prunedFiles += countAndRemoveTree(relinkDir);
    try { fs.rmSync(relinkDir, { recursive: true, force: true }); } catch {}
  }

  // 2. Remove obsolete pre-v7-backup JSON copies while preserving .complete markers
  const preV7Dir = path.join(authDir, 'pre-v7-backup');
  if (fs.existsSync(preV7Dir)) {
    prunedFiles += countAndRemoveTree(preV7Dir, { keepMarkerFile: '.complete' });
  }

  // 3. Remove legacy unused firestore_leads_cache.json
  const legacyCache = path.join(authDir, 'firestore_leads_cache.json');
  if (fs.existsSync(legacyCache) && safeUnlink(legacyCache)) {
    prunedFiles++;
  }

  // 4. Prune root authDir (safe: preserves creds.json, session-*, pre-key-*, lid-mapping-*, app-state-*)
  const rootRes = pruneTenantAuthFolder(authDir, now);
  prunedFiles += rootRes.removed;
  activeFilesByDir.root = rootRes.kept;

  // 5. Prune each tenant directory under authDir/tenants/*
  const tenantsDir = path.join(authDir, 'tenants');
  if (fs.existsSync(tenantsDir)) {
    try {
      for (const entry of fs.readdirSync(tenantsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const tRes = pruneTenantAuthFolder(path.join(tenantsDir, entry.name), now);
        prunedFiles += tRes.removed;
        activeFilesByDir[`tenant:${entry.name}`] = tRes.kept;
      }
    } catch {}
  }

  // 6. Clean temp / expired files in durable inboxes
  const ingRes = pruneInboxFolder(path.join(authDir, 'ingestion-inbox'), now, 7 * 24 * 3600 * 1000);
  prunedFiles += ingRes.removed;
  activeFilesByDir.ingestionInbox = ingRes.kept;

  const phRes = pruneInboxFolder(path.join(authDir, 'placeholder-inbox'), now, 72 * 3600 * 1000);
  prunedFiles += phRes.removed;
  activeFilesByDir.placeholderInbox = phRes.kept;

  lastMaintenanceReport = {
    ranAt: new Date(now).toISOString(),
    prunedFiles,
    activeFilesByDir
  };
  return lastMaintenanceReport;
}

export function getStorageHealth(authDir) {
  let disk = null;
  try {
    if (authDir && fs.existsSync(authDir) && typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(authDir);
      const bsize = Number(st.bsize || 4096);
      disk = {
        totalMB: Math.round((Number(st.blocks || 0) * bsize) / (1024 * 1024)),
        freeMB: Math.round((Number(st.bavail ?? st.bfree ?? 0) * bsize) / (1024 * 1024)),
        totalInodes: Number(st.files || 0),
        freeInodes: Number(st.ffree || 0)
      };
    }
  } catch {}

  return {
    disk,
    maintenance: lastMaintenanceReport
  };
}
