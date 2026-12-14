// A local, encrypted cache of what was already fetched, so reopening the app
// or switching folders doesn't hit the network again.
//
//   folders  { inbox: { syncedAt, emails, hasMore, total }, ... }  list rows
//   bodies   { emailId: { savedAt, detail } }                     open conversations
//   domains  { list, scanned, hasMore, cursors, syncedAt }        the Domains scan
//
// The whole cache lives in memory once loaded and is written back a moment
// after it changes (and when the app quits). It used to be decrypted, parsed,
// re-serialized and re-encrypted on every single read and write.

const fs = require('fs');
const { writeFileAtomic } = require('./files');

// Bumped whenever the shape of what is stored changes; an older cache is just
// dropped and fetched again.
// v5: rows carry isStarred/hasAttachments/to, attachments became objects, the
// Domains scan moved out of `folders` and is grouped by registrable domain.
const SCHEMA_VERSION = 5;

const FLUSH_DELAY_MS = 800;
const MAX_BODIES = 150;
// A conversation bigger than this is shown but not kept (it would bloat the
// cache file for the sake of one newsletter with a huge body).
const MAX_BODY_CHARS = 1500000;

function createEmailCache({ filePath, secretBox }) {
  let cache = null;
  let dirty = false;
  let flushTimer = null;

  function empty() {
    return { schemaVersion: SCHEMA_VERSION, folders: {}, bodies: {}, domains: null };
  }

  function load() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(secretBox.decrypt(fs.readFileSync(filePath, 'utf-8')));
      cache = parsed && parsed.schemaVersion === SCHEMA_VERSION && parsed.folders ? parsed : empty();
    } catch {
      // Missing, corrupt or encrypted with a key that is gone: start clean.
      cache = empty();
    }
    cache.bodies = cache.bodies || {};
    return cache;
  }

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!dirty || !cache) return;
    dirty = false;
    try {
      writeFileAtomic(filePath, secretBox.encrypt(JSON.stringify(cache)));
    } catch (err) {
      console.error('Could not write the e-mail cache:', err.message);
    }
  }

  function touch() {
    dirty = true;
    if (!flushTimer) {
      flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
      flushTimer.unref?.();
    }
  }

  function sortRows(rows) {
    return rows.sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  function pruneBodies() {
    const entries = Object.entries(cache.bodies);
    if (entries.length <= MAX_BODIES) return;
    entries.sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0));
    cache.bodies = Object.fromEntries(entries.slice(0, MAX_BODIES));
  }

  return {
    flush,

    getList(folder) {
      const entry = load().folders[folder];
      if (!entry || !Array.isArray(entry.emails)) return null;
      return {
        emails: entry.emails,
        syncedAt: entry.syncedAt || 0,
        hasMore: entry.hasMore ?? true,
        total: entry.total ?? null,
      };
    },

    saveList(folder, emails, hasMore = true, total = null) {
      load().folders[folder] = { syncedAt: Date.now(), emails, hasMore, total };
      touch();
    },

    setTotal(folder, total) {
      const entry = load().folders[folder];
      if (!entry) return;
      entry.total = total;
      touch();
    },

    dropFolder(folder) {
      if (!load().folders[folder]) return;
      delete cache.folders[folder];
      touch();
    },

    // After "empty trash"/"empty spam": the folder is known to be empty.
    clearFolder(folder) {
      const removed = (load().folders[folder]?.emails || []).map((e) => e.id);
      cache.folders[folder] = { syncedAt: Date.now(), emails: [], hasMore: false, total: 0 };
      for (const id of removed) delete cache.bodies[id];
      touch();
    },

    getBody(emailId) {
      return load().bodies[emailId]?.detail || null;
    },

    saveBody(emailId, detail) {
      const size = (detail.messages || []).reduce(
        (sum, m) => sum + (m.bodyHtml?.length || 0) + (m.body?.length || 0),
        0
      );
      if (size > MAX_BODY_CHARS) return;
      load().bodies[emailId] = { savedAt: Date.now(), detail };
      pruneBodies();
      touch();
    },

    dropBody(emailId) {
      if (!load().bodies[emailId]) return;
      delete cache.bodies[emailId];
      touch();
    },

    // Moves rows between folder lists, so the next visit to either folder is
    // right without a request. `fromFolders` limits where the rows are taken
    // from (archiving leaves "starred" alone); by default they leave every
    // list. A destination that was never loaded stays unloaded. Returns how
    // many rows were found and taken out.
    moveEmails(ids, toFolder, { fromFolders = null } = {}) {
      const wanted = new Set(ids);
      const moved = new Map();
      for (const [name, entry] of Object.entries(load().folders)) {
        if (name === toFolder || !Array.isArray(entry.emails)) continue;
        if (fromFolders && !fromFolders.includes(name)) continue;
        const before = entry.emails.length;
        entry.emails = entry.emails.filter((row) => {
          if (!wanted.has(row.id)) return true;
          if (!moved.has(row.id)) moved.set(row.id, row);
          return false;
        });
        const removed = before - entry.emails.length;
        if (removed > 0 && entry.total != null) entry.total = Math.max(0, entry.total - removed);
      }

      const destination = toFolder ? cache.folders[toFolder] : null;
      if (destination && Array.isArray(destination.emails) && moved.size > 0) {
        const present = new Set(destination.emails.map((row) => row.id));
        const incoming = [...moved.values()].filter((row) => !present.has(row.id));
        destination.emails = sortRows([...incoming, ...destination.emails]);
        if (destination.total != null) destination.total += incoming.length;
      }
      touch();
      return moved.size;
    },

    removeEmails(ids) {
      this.moveEmails(ids, null);
      for (const id of ids) delete cache.bodies[id];
      touch();
    },

    // Updates flags (isRead, isStarred) of rows wherever they are listed, and
    // of the messages of an open conversation.
    patchEmails(ids, patch) {
      const wanted = new Set(ids);
      for (const entry of Object.values(load().folders)) {
        for (const row of entry.emails || []) {
          if (wanted.has(row.id)) Object.assign(row, patch);
        }
      }
      for (const id of ids) {
        const detail = cache.bodies[id]?.detail;
        if (!detail) continue;
        if (patch.isRead !== undefined) {
          for (const message of detail.messages || []) message.isRead = patch.isRead;
        }
        if (patch.isStarred !== undefined) detail.isStarred = patch.isStarred;
      }
      touch();
    },

    // Everything that belongs to an account that was just removed.
    removeAccount(accountId) {
      for (const entry of Object.values(load().folders)) {
        if (!Array.isArray(entry.emails)) continue;
        const before = entry.emails.length;
        entry.emails = entry.emails.filter((row) => row.accountId !== accountId);
        if (entry.total != null) entry.total = Math.max(0, entry.total - (before - entry.emails.length));
      }
      for (const [id, body] of Object.entries(cache.bodies)) {
        if (body.detail?.accountId === accountId) delete cache.bodies[id];
      }
      // The scan mixes every account; without this one it has to start over.
      cache.domains = null;
      touch();
    },

    getDomains() {
      return load().domains || null;
    },

    saveDomains(domains) {
      load().domains = { ...domains, syncedAt: Date.now() };
      touch();
    },

    clear() {
      cache = empty();
      touch();
    },
  };
}

module.exports = { createEmailCache, SCHEMA_VERSION };
