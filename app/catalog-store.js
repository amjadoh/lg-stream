(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LGCatalogStore = api;
}(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  var DB_NAME = 'lg-stream-catalog';
  var DB_VERSION = 1;
  var CHUNK_SIZE = 500;

  function requestResult(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('storage request failed')); };
    });
  }
  function transactionDone(transaction) {
    return new Promise(function (resolve, reject) {
      var failure = null;
      transaction.oncomplete = resolve;
      transaction.onerror = function (event) { failure = event.target && event.target.error || transaction.error || failure; };
      transaction.onabort = function () { reject(failure || transaction.error || new Error('storage transaction failed')); };
    });
  }
  // The same Xtream account on another server address (the provider changed
  // its host or port) keeps the owner's settings: same path, username and
  // password. Any other change is a different source.
  function accountOf(link) {
    try {
      var parsed = new URL(link);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      var username = parsed.searchParams.get('username'); var password = parsed.searchParams.get('password');
      return username && password ? parsed.pathname.toLowerCase() + '\n' + username + '\n' + password : null;
    } catch (_) { return null; }
  }
  function sameAccount(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    var account = accountOf(left);
    return account !== null && account === accountOf(right);
  }
  // Each provider keeps its records under its own namespace. The provider that
  // owned the data before multi-provider support keeps the original keys
  // (namespace ''), so existing data is never moved or rewritten.
  var GLOBAL_KEYS = ['sources'];
  function scopedKey(name, ns) { return !ns || GLOBAL_KEYS.indexOf(name) >= 0 ? name : name + '@' + ns; }
  function chunkPrefix(ns) { return ns ? ns + '/' : ''; }
  function ownsChunk(key, ns) { return ns ? key.indexOf(ns + '/') === 0 : key.indexOf('/') < 0; }
  function scopedRecord(record, ns) { var copy = Object.assign({}, record); copy.key = scopedKey(record.key, ns); return copy; }
  function validNamespace(ns) { return ns === undefined || ns === null || ns === '' || (typeof ns === 'string' && /^[a-z0-9]{1,24}$/.test(ns)); }
  function createStore(options) {
    options = options || {};
    var indexed = options.indexedDB !== undefined ? options.indexedDB : (typeof indexedDB !== 'undefined' ? indexedDB : null);
    var BATCH_CHUNKS = options.batchChunks || 4;
    var LOAD_BATCH_CHUNKS = options.loadBatchChunks || 8;
    var yieldTask = options.yieldTask || function () { return new Promise(function (resolve) { setTimeout(resolve, 0); }); };
    var databasePromise = null;
    var activeWrite = null;
    var writingRevision = null; var writingKeyPrefix = ''; var saveSerial = 0;
    var writeGeneration = 0;
    function open() {
      if (!indexed) return Promise.reject(new Error('unsupported'));
      if (databasePromise) return databasePromise;
      databasePromise = new Promise(function (resolve, reject) {
        var request = indexed.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = function () {
          var database = request.result;
          if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'key' });
          if (!database.objectStoreNames.contains('chunks')) database.createObjectStore('chunks', { keyPath: 'key' });
        };
        request.onsuccess = function () {
          var database = request.result;
          // A connection closed by the platform (eviction, storage pressure)
          // or by a newer version must not be reused; the next call reopens.
          database.onclose = function () { if (databasePromise === ownPromise) databasePromise = null; };
          database.onversionchange = function () { database.close(); if (databasePromise === ownPromise) databasePromise = null; };
          resolve(database);
        };
        request.onerror = function () { if (databasePromise === ownPromise) databasePromise = null; reject(request.error || new Error('storage open failed')); };
      });
      var ownPromise = databasePromise;
      return databasePromise;
    }
    // Start a transaction, reopening once when the cached connection has closed.
    async function begin(storeNames, mode, database) {
      database = database || await open();
      try { return { database: database, transaction: database.transaction(storeNames, mode) }; } catch (error) {
        if (!error || error.name !== 'InvalidStateError') throw error;
        databasePromise = null; database = await open();
        return { database: database, transaction: database.transaction(storeNames, mode) };
      }
    }
    async function load(ns) {
      ns = ns || ''; if (!validNamespace(ns)) return { state: 'error' };
      try {
        var started = await begin('meta', 'readonly');
        var database = started.database; var metaTransaction = started.transaction;
        var metaStore = metaTransaction.objectStore('meta');
        var records = await Promise.all([requestResult(metaStore.get(scopedKey('active', ns))), requestResult(metaStore.get(scopedKey('group-visibility', ns))), requestResult(metaStore.get(scopedKey('live-transport', ns)))]);
        var meta = records[0]; var preferences = records[1]; var transport = records[2];
        if (!meta) return { state: 'empty' };
        if (!meta.revision || !meta.source || !Number.isSafeInteger(meta.count) || meta.count <= 0 || meta.chunkCount !== Math.ceil(meta.count / CHUNK_SIZE)) return { state: 'corrupt' };
        // Read in small batches with a macrotask between them: reading every
        // chunk at once deserialised the whole catalogue in one long task.
        var chunks = [];
        for (var first = 0; first < meta.chunkCount; first += LOAD_BATCH_CHUNKS) {
          var transaction = (await begin('chunks', 'readonly', database)).transaction;
          var done = transactionDone(transaction);
          var store = transaction.objectStore('chunks');
          var requests = [];
          for (var index = first; index < Math.min(meta.chunkCount, first + LOAD_BATCH_CHUNKS); index += 1) requests.push(requestResult(store.get(chunkPrefix(ns) + meta.revision + ':' + index)));
          var loaded = await Promise.all([Promise.all(requests), done]);
          for (var item = 0; item < loaded[0].length; item += 1) chunks.push(loaded[0][item]);
          if (first + LOAD_BATCH_CHUNKS < meta.chunkCount) await yieldTask();
        }
        var entries = new Array(meta.count); var offset = 0;
        for (var chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
          if (!chunks[chunkIndex] || chunks[chunkIndex].revision !== meta.revision) return { state: 'corrupt' };
          var ownEntries = chunks[chunkIndex].entries;
          if (!Array.isArray(ownEntries) || ownEntries.length !== Math.min(CHUNK_SIZE, meta.count - offset)) return { state: 'corrupt' };
          for (var entryIndex = 0; entryIndex < ownEntries.length; entryIndex += 1) entries[offset++] = ownEntries[entryIndex];
          chunks[chunkIndex] = null;
        }
        if (offset !== meta.count) return { state: 'corrupt' };
        return { state: 'complete', source: meta.source, entries: entries, revision: meta.revision, savedAt: meta.savedAt, hiddenGroups: preferences && sameAccount(preferences.source, meta.source) ? copyHiddenGroups(preferences.hiddenGroups) : null, liveTransport: transport && sameAccount(transport.source, meta.source) && transport.value === 'hls' ? 'hls' : 'original' };
      } catch (_) { return { state: 'error' }; }
    }
    // Read a saved catalogue chunk by chunk and keep only what pick() returns
    // for each entry (null drops it). Each batch is released before the next
    // is read, so only one batch and the picked items are held at once: used
    // to list another provider's live channels without loading its catalogue.
    async function loadPicked(ns, pick) {
      ns = ns || ''; if (!validNamespace(ns) || typeof pick !== 'function') return { state: 'error' };
      try {
        var started = await begin('meta', 'readonly');
        var database = started.database; var metaStore = started.transaction.objectStore('meta');
        var records = await Promise.all([requestResult(metaStore.get(scopedKey('active', ns))), requestResult(metaStore.get(scopedKey('group-visibility', ns))), requestResult(metaStore.get(scopedKey('live-transport', ns)))]);
        var meta = records[0]; var preferences = records[1]; var transport = records[2];
        if (!meta) return { state: 'empty' };
        if (!meta.revision || !meta.source || !Number.isSafeInteger(meta.count) || meta.count <= 0 || meta.chunkCount !== Math.ceil(meta.count / CHUNK_SIZE)) return { state: 'corrupt' };
        var picked = []; var seen = 0;
        for (var first = 0; first < meta.chunkCount; first += LOAD_BATCH_CHUNKS) {
          var transaction = (await begin('chunks', 'readonly', database)).transaction;
          var done = transactionDone(transaction); var store = transaction.objectStore('chunks'); var requests = [];
          for (var index = first; index < Math.min(meta.chunkCount, first + LOAD_BATCH_CHUNKS); index += 1) requests.push(requestResult(store.get(chunkPrefix(ns) + meta.revision + ':' + index)));
          var batch = (await Promise.all([Promise.all(requests), done]))[0];
          for (var item = 0; item < batch.length; item += 1) {
            var chunk = batch[item];
            if (!chunk || chunk.revision !== meta.revision || !Array.isArray(chunk.entries) || chunk.entries.length !== Math.min(CHUNK_SIZE, meta.count - seen)) return { state: 'corrupt' };
            for (var at = 0; at < chunk.entries.length; at += 1) { var kept = pick(chunk.entries[at]); if (kept) picked.push(kept); }
            seen += chunk.entries.length; batch[item] = null;
          }
          batch = null;
          if (first + LOAD_BATCH_CHUNKS < meta.chunkCount) await yieldTask();
        }
        if (seen !== meta.count) return { state: 'corrupt' };
        return { state: 'complete', source: meta.source, entries: picked, revision: meta.revision, hiddenGroups: preferences && sameAccount(preferences.source, meta.source) ? copyHiddenGroups(preferences.hiddenGroups) : null, liveTransport: transport && sameAccount(transport.source, meta.source) && transport.value === 'hls' ? 'hls' : 'original' };
      } catch (_) { return { state: 'error' }; }
    }
    async function cleanup(database, revision, ns) {
      try {
        var transaction = database.transaction('chunks', 'readwrite');
        var store = transaction.objectStore('chunks');
        var request = store.openKeyCursor();
        request.onsuccess = function () { var cursor = request.result; if (!cursor) return; var key = String(cursor.primaryKey); if (ownsChunk(key, ns) && key.indexOf(chunkPrefix(ns) + revision + ':') !== 0 && !(writingRevision && key.indexOf(writingKeyPrefix) === 0)) store.delete(cursor.primaryKey); cursor.continue(); };
        await transactionDone(transaction);
      } catch (_) {}
    }
    // Chunks of a new revision are written in several short transactions with
    // a macrotask between them, so remote keys stay responsive while a large
    // catalogue is stored. Nothing references the new revision until the final
    // transaction switches the 'active' record, so a cancel or failure keeps
    // the previous catalogue; orphan chunks are removed by the next cleanup.
    // A cancelled or failed save can leave committed batches behind; they are
    // swept once no newer save has started. The startup sweep covers the rest.
    async function save(source, entries, saveOptions) {
      var mine = ++saveSerial;
      var result = await saveCatalogue(source, entries, saveOptions);
      if (result.state !== 'complete' && result.state !== 'invalid' && saveSerial === mine) { writingRevision = null; sweep(); }
      return result;
    }
    // Delete chunks that no provider's committed catalogue references, never
    // touching the chunks of a save in progress.
    async function sweep() {
      try {
        var started = await begin(['meta', 'chunks'], 'readwrite'); var transaction = started.transaction;
        var done = transactionDone(transaction); done.catch(function () {});
        var meta = transaction.objectStore('meta'); var chunks = transaction.objectStore('chunks');
        var metaKeys = meta.openKeyCursor(); var found = [];
        metaKeys.onsuccess = function () {
          var cursor = metaKeys.result;
          if (cursor) { var key = String(cursor.primaryKey); if (key === 'active' || key.indexOf('active@') === 0) found.push(key); cursor.continue(); return; }
          var keep = []; var pending = found.length;
          var sweepChunks = function () {
            var chunkKeys = chunks.openKeyCursor();
            chunkKeys.onsuccess = function () {
              var chunk = chunkKeys.result; if (!chunk) return; var name = String(chunk.primaryKey);
              if (!(writingRevision && name.indexOf(writingKeyPrefix) === 0) && !keep.some(function (prefix) { return name.indexOf(prefix) === 0; })) chunks.delete(chunk.primaryKey);
              chunk.continue();
            };
          };
          if (!pending) { sweepChunks(); return; }
          found.forEach(function (key) {
            var request = meta.get(key);
            request.onsuccess = function () {
              var record = request.result; if (record && record.revision) keep.push(chunkPrefix(key === 'active' ? '' : key.slice(7)) + record.revision + ':');
              if (--pending === 0) sweepChunks();
            };
          });
        };
        await done; return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    async function saveCatalogue(source, entries, saveOptions) {
      if (!source || !entries || !entries.length) return { state: 'invalid' };
      saveOptions = saveOptions || {};
      var ns = saveOptions.ns || ''; if (!validNamespace(ns)) return { state: 'invalid' };
      var prefix = chunkPrefix(ns);
      var generation = ++writeGeneration;
      try {
        var database = await open();
        if (generation !== writeGeneration) return { state: 'cancelled' };
        var revision = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        var savedAt = Date.now(); writingRevision = revision; writingKeyPrefix = prefix + revision + ':';
        var chunkCount = Math.ceil(entries.length / CHUNK_SIZE);
        var written = 0;
        while (written < chunkCount - BATCH_CHUNKS) {
          var batch = await begin('chunks', 'readwrite', database);
          if (generation !== writeGeneration) { try { batch.transaction.abort(); } catch (_) {} return { state: 'cancelled' }; }
          database = batch.database; activeWrite = batch.transaction;
          var batchStore = batch.transaction.objectStore('chunks'); var batchEnd = Math.min(chunkCount - 1, written + BATCH_CHUNKS);
          for (; written < batchEnd; written += 1) batchStore.put({ key: prefix + revision + ':' + written, revision: revision, index: written, entries: entries.slice(written * CHUNK_SIZE, (written + 1) * CHUNK_SIZE) });
          await transactionDone(batch.transaction); activeWrite = null;
          if (saveOptions.onProgress) saveOptions.onProgress(written, chunkCount);
          await yieldTask();
          if (generation !== writeGeneration) return { state: 'cancelled' };
        }
        var opened = await begin(['meta', 'chunks'], 'readwrite', database);
        if (generation !== writeGeneration) { try { opened.transaction.abort(); } catch (_) {} return { state: 'cancelled' }; }
        database = opened.database; var transaction = opened.transaction;
        activeWrite = transaction;
        var chunks = transaction.objectStore('chunks');
        var metaStore = transaction.objectStore('meta');
        var preferencesRequest = requestResult(metaStore.get(scopedKey('group-visibility', ns)));
        var transportRequest = requestResult(metaStore.get(scopedKey('live-transport', ns)));
        for (var index = written; index < chunkCount; index += 1) {
          chunks.put({ key: prefix + revision + ':' + index, revision: revision, index: index, entries: entries.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE) });
        }
        metaStore.put({ key: scopedKey('active', ns), revision: revision, source: source, count: entries.length, chunkCount: chunkCount, savedAt: savedAt });
        (saveOptions.meta || []).forEach(function (record) { metaStore.put(scopedRecord(record, ns)); });
        var completed = await Promise.all([preferencesRequest, transportRequest, transactionDone(transaction)]); activeWrite = null;
        if (saveOptions.onProgress) saveOptions.onProgress(chunkCount, chunkCount);
        writingRevision = null;
        var preferences = completed[0]; var transport = completed[1];
        cleanup(database, revision, ns);
        return { state: 'complete', revision: revision, count: entries.length, savedAt: savedAt, hiddenGroups: preferences && sameAccount(preferences.source, source) ? copyHiddenGroups(preferences.hiddenGroups) : null, liveTransport: transport && sameAccount(transport.source, source) && transport.value === 'hls' ? 'hls' : 'original' };
      } catch (error) { activeWrite = null; return { state: generation !== writeGeneration || error && error.name === 'AbortError' ? 'cancelled' : error && error.name === 'QuotaExceededError' ? 'quota' : 'error' }; }
    }
    function copyHiddenGroups(hiddenGroups) {
      if (!hiddenGroups || typeof hiddenGroups !== 'object') return null;
      var copy = {};
      var sections = ['tv', 'movies', 'series'];
      for (var index = 0; index < sections.length; index += 1) {
        var section = sections[index]; var groups = hiddenGroups[section];
        if (!Array.isArray(groups) || !groups.every(function (group) { return typeof group === 'string'; })) return null;
        copy[section] = groups.slice();
      }
      return copy;
    }
    async function saveHiddenGroups(source, hiddenGroups, ns) {
      var copy = copyHiddenGroups(hiddenGroups);
      if (!source || !copy || !validNamespace(ns)) return { state: 'error' };
      try {
        var transaction = (await begin('meta', 'readwrite')).transaction;
        transaction.objectStore('meta').put({ key: scopedKey('group-visibility', ns), source: source, hiddenGroups: copy });
        await transactionDone(transaction); return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }

    async function saveLiveTransport(source, value, ns) {
      if (!source || (value !== 'original' && value !== 'hls') || !validNamespace(ns)) return { state: 'error' };
      try {
        var transaction = (await begin('meta', 'readwrite')).transaction;
        var completed = transactionDone(transaction);
        completed.catch(function () {});
        var store = transaction.objectStore('meta');
        var active = await requestResult(store.get(scopedKey('active', ns)));
        if (!active || active.source !== source) {
          await completed;
          return { state: 'stale' };
        }
        store.put({ key: scopedKey('live-transport', ns), source: source, value: value });
        await completed;
        return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    // Small preference records (sources, customization, known/new keys).
    async function loadMeta(keys, ns) {
      if (!validNamespace(ns)) return { state: 'error', records: {} };
      try {
        var transaction = (await begin('meta', 'readonly')).transaction; var store = transaction.objectStore('meta');
        var values = await Promise.all(keys.map(function (key) { return requestResult(store.get(scopedKey(key, ns))); }));
        var result = {}; keys.forEach(function (key, index) { result[key] = values[index] || null; });
        return { state: 'complete', records: result };
      } catch (_) { return { state: 'error', records: {} }; }
    }
    async function saveMeta(records, removeKeys, ns) {
      if (!validNamespace(ns)) return { state: 'error' };
      try {
        var transaction = (await begin('meta', 'readwrite')).transaction; var store = transaction.objectStore('meta');
        (records || []).forEach(function (record) { store.put(scopedRecord(record, ns)); });
        (removeKeys || []).forEach(function (key) { store.delete(scopedKey(key, ns)); });
        await transactionDone(transaction); return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    // Remove the stored catalogue while keeping the sources list and the
    // owner's customization records.
    async function clearCatalog(ns) {
      if (!validNamespace(ns)) return { state: 'error' };
      try {
        var transaction = (await begin(['meta', 'chunks'], 'readwrite')).transaction;
        transaction.objectStore('meta').delete(scopedKey('active', ns)); deleteChunks(transaction.objectStore('chunks'), ns || ''); await transactionDone(transaction); return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    function deleteChunks(store, ns) {
      var request = store.openKeyCursor();
      request.onsuccess = function () { var cursor = request.result; if (!cursor) return; if (ownsChunk(String(cursor.primaryKey), ns)) store.delete(cursor.primaryKey); cursor.continue(); };
    }
    // Delete one provider: its catalogue and every record in its namespace.
    // Other providers and the sources list are untouched.
    async function clearProvider(ns, sourcesRecord) {
      ns = ns || ''; if (!validNamespace(ns)) return { state: 'error' };
      if (activeWrite) cancel();
      try {
        var transaction = (await begin(['meta', 'chunks'], 'readwrite')).transaction;
        var meta = transaction.objectStore('meta');
        var request = meta.openKeyCursor();
        request.onsuccess = function () {
          var cursor = request.result; if (!cursor) return; var key = String(cursor.primaryKey);
          var at = key.lastIndexOf('@'); var owner = at >= 0 ? key.slice(at + 1) : '';
          if (GLOBAL_KEYS.indexOf(key) < 0 && owner === ns) meta.delete(cursor.primaryKey);
          cursor.continue();
        };
        deleteChunks(transaction.objectStore('chunks'), ns);
        if (sourcesRecord) meta.put(sourcesRecord);
        await transactionDone(transaction); return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    async function clear() {
      try {
        var transaction = (await begin(['meta', 'chunks'], 'readwrite')).transaction;
        transaction.objectStore('meta').clear(); transaction.objectStore('chunks').clear(); await transactionDone(transaction); return { state: 'complete' };
      } catch (_) { return { state: 'error' }; }
    }
    function cancel() {
      if (!activeWrite) { writeGeneration += 1; return true; }
      try { activeWrite.abort(); writeGeneration += 1; activeWrite = null; return true; } catch (_) { return false; }
    }
    return { load: load, loadPicked: loadPicked, save: save, sweep: sweep, clear: clear, clearCatalog: clearCatalog, clearProvider: clearProvider, cancel: cancel, saveHiddenGroups: saveHiddenGroups, saveLiveTransport: saveLiveTransport, loadMeta: loadMeta, saveMeta: saveMeta };
  }
  return { createStore: createStore, sameAccount: sameAccount, scopedKey: scopedKey, CHUNK_SIZE: CHUNK_SIZE };
}));
