const DB_NAME = 'scryfallTaggerDB';
const DB_VERSION = 2;
const META_STORE = 'metadata';
const ORACLE_TAG_STORE = 'oracleTags';
const CARD_NAME_STORE = 'cardNameIndex';
const BULK_INDEX_URL = 'https://api.scryfall.com/bulk-data';
const ORACLE_TAG_TYPE = 'oracle_tags';
const META_KEY = 'oracle_tags';
// Scryfall's own "oracle_cards" bulk export (one entry per unique card,
// deduped across printings) - used to resolve a card name to its oracle_id
// entirely from local IndexedDB, so neither Search Tagger nor the deck
// auto-tagger has to hit Scryfall's live API just to look up an oracle_id.
const CARD_INDEX_TYPE = 'oracle_cards';
const CARD_INDEX_META_KEY = 'card_name_index';

const browserApi = typeof browser !== 'undefined' ? browser : chrome;

// Chrome (unlike Firefox) runs MV3 background scripts as a service worker
// that can be terminated after ~30s of no extension-API activity. A long
// bulk-data download otherwise only touches fetch()/IndexedDB, neither of
// which resets that idle timer, so we ping a harmless storage API call on
// an interval while a download is in flight to keep the worker alive.
let keepAliveTimer = null;
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    browserApi.storage?.local?.get('__keepalive', () => {});
  }, 20000);
}
function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

const refreshState = {
  status: 'idle',
  started_at: null,
  bytes_processed: 0,
  total_bytes: null,
  percent: 0,
  current_uri: null,
  error: null
};

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = event => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(ORACLE_TAG_STORE)) {
        db.createObjectStore(ORACLE_TAG_STORE, { keyPath: 'oracle_id' });
      }
      if (!db.objectStoreNames.contains(CARD_NAME_STORE)) {
        db.createObjectStore(CARD_NAME_STORE, { keyPath: 'name' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getStore(storeName, mode) {
  const db = await openDb();
  return db.transaction(storeName, mode).objectStore(storeName);
}

async function getMetadata(key) {
  const store = await getStore(META_STORE, 'readonly');
  return new Promise((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function putMetadata(metadata) {
  const store = await getStore(META_STORE, 'readwrite');
  return new Promise((resolve, reject) => {
    const request = store.put(metadata);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function updateMetadataFields(fields) {
  const current = await getMetadata(META_KEY) || { key: META_KEY };
  return await putMetadata({ ...current, ...fields });
}

async function getOracleTags(oracleId) {
  const store = await getStore(ORACLE_TAG_STORE, 'readonly');
  return new Promise((resolve, reject) => {
    const request = store.get(oracleId);
    request.onsuccess = () => {
      const result = request.result;
      console.log(`[Scryfall Tagger] Lookup oracle_id ${oracleId}: found ${result?.tags?.length || 0} tags`);
      resolve(result);
    };
    request.onerror = () => reject(request.error);
  });
}

async function putOracleTagsBatch(entries) {
  if (!entries.length) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ORACLE_TAG_STORE, 'readwrite');
    const store = tx.objectStore(ORACLE_TAG_STORE);
    entries.forEach(entry => store.put(entry));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB batch put failed'));
  });
}

async function getCardOracleIdByName(name) {
  const store = await getStore(CARD_NAME_STORE, 'readonly');
  return new Promise((resolve, reject) => {
    const request = store.get(name.toLowerCase());
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function putCardNameBatch(entries) {
  if (!entries.length) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CARD_NAME_STORE, 'readwrite');
    const store = tx.objectStore(CARD_NAME_STORE);
    entries.forEach(entry => store.put(entry));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB batch put failed'));
  });
}

function normalizeTag(tag) {
  if (typeof tag === 'string') return tag;
  if (!tag) return null;
  if (typeof tag === 'object') {
    return tag.name || tag.label || tag.tag || tag.id || JSON.stringify(tag);
  }
  return String(tag);
}

function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  return rawTags
    .map(normalizeTag)
    .filter(Boolean)
    .map(tag => tag.trim())
    .filter(Boolean);
}

async function fetchBulkDataIndex() {
  const response = await fetch(BULK_INDEX_URL);
  if (!response.ok) {
    throw new Error(`Bulk data index fetch failed: ${response.status}`);
  }
  return await response.json();
}

function findOracleTagIndexEntry(bulkIndex) {
  if (!Array.isArray(bulkIndex.data)) return null;
  return bulkIndex.data.find(entry => entry.type === ORACLE_TAG_TYPE);
}

function findCardIndexEntry(bulkIndex) {
  if (!Array.isArray(bulkIndex.data)) return null;
  return bulkIndex.data.find(entry => entry.type === CARD_INDEX_TYPE);
}

async function ensureCardIndex(force = false) {
  const bulkIndex = await fetchBulkDataIndex();
  const entry = findCardIndexEntry(bulkIndex);
  if (!entry) {
    throw new Error('No oracle_cards bulk data entry found');
  }

  const metadata = await getMetadata(CARD_INDEX_META_KEY);
  if (!force && metadata?.updated_at === entry.updated_at) {
    return { updated_at: metadata.updated_at, record_count: metadata.record_count };
  }

  console.log('[Scryfall Tagger] Card name index download starting...', entry.download_uri);
  startKeepAlive();
  try {
    const response = await fetch(entry.download_uri);
    if (!response.ok) {
      throw new Error(`Card index download failed: ${response.status}`);
    }
    const cards = await response.json();
    console.log(`[Scryfall Tagger] Card index: parsed ${cards.length} oracle cards`);

    const BATCH_SIZE = 500;
    let batch = [];
    let stored = 0;
    for (const card of cards) {
      if (!card.name || !card.oracle_id) continue;
      batch.push({ name: card.name.toLowerCase(), oracle_id: card.oracle_id });
      if (batch.length >= BATCH_SIZE) {
        await putCardNameBatch(batch);
        stored += batch.length;
        batch = [];
      }
    }
    if (batch.length) {
      await putCardNameBatch(batch);
      stored += batch.length;
    }

    await putMetadata({
      key: CARD_INDEX_META_KEY,
      updated_at: entry.updated_at,
      downloaded_at: new Date().toISOString(),
      download_uri: entry.download_uri,
      record_count: stored
    });

    console.log(`[Scryfall Tagger] Card index stored ${stored} name -> oracle_id mappings`);
    return { updated_at: entry.updated_at, record_count: stored };
  } finally {
    stopKeepAlive();
  }
}

async function flushTagBatch(tagMap) {
  if (!tagMap.size) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ORACLE_TAG_STORE, 'readwrite');
    const store = tx.objectStore(ORACLE_TAG_STORE);
    let pending = 0;
    let errored = false;
    let finished = false;

    const finishIfDone = () => {
      if (finished) return;
      if (pending === 0 && !errored) {
        finished = true;
        resolve();
      }
    };

    const fail = error => {
      if (finished) return;
      finished = true;
      errored = true;
      reject(error);
    };

    tagMap.forEach((tags, oracleId) => {
      pending += 1;
      const request = store.get(oracleId);
      request.onsuccess = event => {
        const existing = event.target.result?.tags || [];
        const merged = Array.from(new Set(existing.concat(tags)));
        const putRequest = store.put({ oracle_id: oracleId, tags: merged });
        putRequest.onsuccess = () => {
          pending -= 1;
          finishIfDone();
        };
        putRequest.onerror = () => {
          fail(putRequest.error || new Error('Failed to store oracle tag mapping'));
        };
      };
      request.onerror = () => {
        fail(request.error || new Error('Failed to read existing oracle tag mapping'));
      };
    });

    tx.oncomplete = () => finishIfDone();
    tx.onerror = () => fail(tx.error || new Error('IndexedDB transaction failed'));
  });
}

async function downloadAndStoreOracleTags(uri) {
  console.log('[Scryfall Tagger] Download starting...', uri);
  startKeepAlive();
  try {
    return await downloadAndStoreOracleTagsInner(uri);
  } finally {
    stopKeepAlive();
  }
}

// Scryfall's oracle-tags export only stores `taggings` on leaf tags - a
// parent tag like "tutor" has an empty taggings array of its own. A card
// tagged "tutor-to-top" or "tutor-enchantment" needs its ancestor labels
// (walked via each tag's parent_ids) inherited onto it, or broad deck tags
// like "tutor" can never match it even though it obviously belongs. So this
// download runs in two passes over the same file: pass 1 builds the tag
// hierarchy graph (id -> {label, parentIds}), pass 2 walks each tagged
// card's ancestor chain and stores every inherited label alongside its own.
async function streamGzipJsonl(uri, { onRecord, onProgress } = {}) {
  const response = await fetch(uri);
  if (!response.ok) {
    throw new Error(`Oracle tag file download failed: ${response.status}`);
  }

  const totalBytes = parseInt(response.headers.get('content-length') || '0', 10) || null;
  let bytesProcessed = 0;
  let lastProgressUpdate = Date.now();

  const countingStream = new TransformStream({
    async transform(chunk, controller) {
      bytesProcessed += chunk.byteLength || 0;
      if (onProgress && Date.now() - lastProgressUpdate > 1000) {
        lastProgressUpdate = Date.now();
        await onProgress(bytesProcessed, totalBytes);
      }
      controller.enqueue(chunk);
    }
  });

  const decompressedStream = response.body.pipeThrough(countingStream).pipeThrough(new DecompressionStream('gzip'));
  const textStream = decompressedStream.pipeThrough(new TextDecoderStream());
  const reader = textStream.getReader();
  let buffer = '';
  let lineCount = 0;

  const parseLine = async line => {
    if (!line) return;
    try {
      await onRecord?.(JSON.parse(line));
    } catch (error) {
      console.warn('Scryfall Tagger background: failed to parse line', error);
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;

    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      lineCount += 1;
      await parseLine(line);
    }
  }

  if (buffer.trim()) {
    lineCount += 1;
    await parseLine(buffer.trim());
  }

  if (onProgress) await onProgress(bytesProcessed, totalBytes);
  return { lineCount, totalBytes };
}

function getParentIds(record) {
  if (Array.isArray(record.parent_ids)) return record.parent_ids;
  if (Array.isArray(record.parentIds)) return record.parentIds;
  if (record.parent_id) return [record.parent_id];
  if (Array.isArray(record.ancestor_ids)) return record.ancestor_ids;
  return [];
}

async function reportProgress(bytesProcessed, totalBytes, percent) {
  refreshState.total_bytes = totalBytes;
  refreshState.bytes_processed = bytesProcessed;
  refreshState.percent = percent;
  await updateMetadataFields({
    status: 'refreshing',
    progress: { bytes_processed: bytesProcessed, total_bytes: totalBytes, percent },
    last_progress_at: new Date().toISOString()
  });
}

async function buildOracleTagGraph(uri) {
  const graph = new Map();
  let sampleKeys = null;
  let sampleParentIds = null;
  let skippedNoId = 0;
  const { lineCount } = await streamGzipJsonl(uri, {
    onRecord: record => {
      if (record.object !== 'tag' || record.type !== 'oracle' || !record.label) return;
      // Log the very first oracle tag record's raw keys BEFORE filtering on
      // `id` - if our guess at the id/parent field names is wrong, this is
      // the only way to see the real shape instead of everything silently
      // being skipped with no trace.
      if (!sampleKeys) {
        sampleKeys = Object.keys(record);
        sampleParentIds = getParentIds(record);
        console.log('[Scryfall Tagger] Sample oracle tag record keys:', sampleKeys, '| id:', record.id, '| parentIds found:', sampleParentIds);
      }
      if (!record.id) {
        skippedNoId += 1;
        return;
      }
      graph.set(record.id, { label: normalizeTag(record.label), parentIds: getParentIds(record) });
    },
    onProgress: (bytesProcessed, totalBytes) => reportProgress(
      bytesProcessed,
      totalBytes,
      totalBytes ? Math.min(20, Math.round((bytesProcessed / totalBytes) * 20)) : refreshState.percent
    )
  });
  console.log(`[Scryfall Tagger] Tag graph built: ${graph.size} tags from ${lineCount} lines (${skippedNoId} records had no id)`);
  return { graph, sampleKeys, sampleParentIds };
}

function collectAncestorLabels(tagId, graph, cache) {
  if (cache.has(tagId)) return cache.get(tagId);
  const node = graph.get(tagId);
  const labels = new Set();
  if (node) {
    const visited = new Set([tagId]);
    const stack = [...node.parentIds];
    while (stack.length) {
      const parentId = stack.pop();
      if (visited.has(parentId)) continue;
      visited.add(parentId);
      const parentNode = graph.get(parentId);
      if (!parentNode) continue;
      labels.add(parentNode.label);
      stack.push(...parentNode.parentIds);
    }
  }
  const result = Array.from(labels);
  cache.set(tagId, result);
  return result;
}

async function downloadTaggingsWithAncestors(uri, graph) {
  const tagMap = new Map();
  const ancestorCache = new Map();
  const BATCH_SIZE = 200;
  let recordsParsed = 0;
  let tagsMapped = 0;
  let parsedLines = 0;

  const flushBatch = async () => {
    if (!tagMap.size) return;
    console.log(`[Scryfall Tagger] Flushing batch: ${tagMap.size} oracle_ids, ${tagsMapped} total tag mappings`);
    await flushTagBatch(tagMap);
    tagsMapped = 0;
    tagMap.clear();
  };

  const { lineCount } = await streamGzipJsonl(uri, {
    onRecord: async record => {
      parsedLines += 1;
      if (parsedLines % 10000 === 0) {
        console.log(`[Scryfall Tagger] Parsed ${parsedLines} lines, found ${recordsParsed} oracle tags, mapped ${tagsMapped} tag instances to oracle_ids`);
      }
      if (record.object !== 'tag' || record.type !== 'oracle' || !record.label || !Array.isArray(record.taggings)) return;
      recordsParsed += 1;
      const labels = [normalizeTag(record.label), ...(record.id ? collectAncestorLabels(record.id, graph, ancestorCache) : [])];
      for (const tagging of record.taggings) {
        if (!tagging?.oracle_id) continue;
        const existing = tagMap.get(tagging.oracle_id) || [];
        existing.push(...labels);
        tagMap.set(tagging.oracle_id, existing);
        tagsMapped += labels.length;
      }
      if (tagMap.size >= BATCH_SIZE) {
        await flushBatch();
      }
    },
    onProgress: (bytesProcessed, totalBytes) => reportProgress(
      bytesProcessed,
      totalBytes,
      totalBytes ? Math.min(100, 20 + Math.round((bytesProcessed / totalBytes) * 80)) : refreshState.percent
    )
  });

  await flushBatch();
  console.log(`[Scryfall Tagger] Download complete. Total lines: ${lineCount}, records parsed: ${recordsParsed}`);
  return lineCount;
}

async function downloadAndStoreOracleTagsInner(uri) {
  refreshState.current_uri = uri;
  refreshState.bytes_processed = 0;
  refreshState.percent = 0;

  console.log('[Scryfall Tagger] Pass 1/2: building tag hierarchy graph...');
  const { graph, sampleKeys, sampleParentIds } = await buildOracleTagGraph(uri);

  console.log('[Scryfall Tagger] Pass 2/2: downloading taggings and inheriting ancestor tags...');
  const lineCount = await downloadTaggingsWithAncestors(uri, graph);

  refreshState.percent = 100;
  return {
    lineCount,
    tagGraphSize: graph.size,
    sampleRecordKeys: sampleKeys,
    sampleParentIds
  };
}

async function getCacheInfo() {
  const metadata = await getMetadata(META_KEY);
  return {
    updated_at: metadata?.updated_at || null,
    downloaded_at: metadata?.downloaded_at || null,
    download_uri: metadata?.download_uri || null,
    tag_graph_size: metadata?.tag_graph_size ?? null,
    sample_record_keys: metadata?.sample_record_keys || null,
    sample_parent_ids: metadata?.sample_parent_ids || null,
    status: refreshState.status,
    refresh_progress: {
      bytes_processed: refreshState.bytes_processed,
      total_bytes: refreshState.total_bytes,
      percent: refreshState.percent,
      current_uri: refreshState.current_uri,
      error: refreshState.error,
      started_at: refreshState.started_at
    }
  };
}

async function ensureOracleTagData(force = false) {
  const bulkIndex = await fetchBulkDataIndex();
  const entry = findOracleTagIndexEntry(bulkIndex);
  if (!entry) {
    throw new Error('No oracle_tags bulk data entry found');
  }

  const metadata = await getMetadata(META_KEY);
  if (!force && metadata?.updated_at === entry.updated_at) {
    return getCacheInfo();
  }

  refreshState.status = 'refreshing';
  refreshState.started_at = new Date().toISOString();
  refreshState.error = null;
  await updateMetadataFields({
    status: 'refreshing',
    last_refresh_start: refreshState.started_at,
    progress: {
      bytes_processed: 0,
      total_bytes: null,
      percent: 0
    }
  });

  const { lineCount, tagGraphSize, sampleRecordKeys, sampleParentIds } = await downloadAndStoreOracleTags(entry.jsonl_download_uri);
  refreshState.status = 'idle';
  refreshState.percent = 100;
  console.log(`[Scryfall Tagger] Download/storage complete. Stored ${lineCount} records. Setting status to idle.`);
  await putMetadata({
    key: META_KEY,
    updated_at: entry.updated_at,
    downloaded_at: new Date().toISOString(),
    download_uri: entry.jsonl_download_uri,
    record_count: lineCount,
    tag_graph_size: tagGraphSize,
    sample_record_keys: sampleRecordKeys,
    sample_parent_ids: sampleParentIds,
    status: 'idle',
    progress: {
      bytes_processed: refreshState.bytes_processed,
      total_bytes: refreshState.total_bytes,
      percent: refreshState.percent
    },
    last_refresh_complete: new Date().toISOString()
  });

  return getCacheInfo();
}

async function refreshOracleTags() {
  if (refreshState.status === 'refreshing') {
    return { status: 'refreshing' };
  }

  console.log('Scryfall Tagger background: refreshing oracle_tag data');
  refreshState.status = 'refreshing';
  refreshState.started_at = new Date().toISOString();
  refreshState.error = null;
  await updateMetadataFields({
    status: 'refreshing',
    last_refresh_start: refreshState.started_at,
    progress: {
      bytes_processed: refreshState.bytes_processed,
      total_bytes: refreshState.total_bytes,
      percent: refreshState.percent
    }
  });

  try {
    return await ensureOracleTagData(true);
  } catch (error) {
    console.error('Scryfall Tagger background refresh failed:', error);
    refreshState.status = 'idle';
    refreshState.error = error.message;
    await updateMetadataFields({
      status: 'idle',
      progress: {
        bytes_processed: refreshState.bytes_processed,
        total_bytes: refreshState.total_bytes,
        percent: refreshState.percent
      },
      last_error: error.message,
      last_error_at: new Date().toISOString()
    });
    return { error: error.message };
  }
}

async function handleMessage(message) {
  if (!message || typeof message.type !== 'string') {
    return { error: 'Invalid message' };
  }

  switch (message.type) {
    case 'getOracleTags': {
      const oracleId = message.oracle_id;
      if (!oracleId) return { tags: [], source: 'none', refreshing: refreshState.status === 'refreshing' };
      const record = await getOracleTags(oracleId);
      return {
        tags: record?.tags || [],
        source: record?.tags?.length ? 'tagger' : 'none',
        refreshing: refreshState.status === 'refreshing',
        progress: {
          bytes_processed: refreshState.bytes_processed,
          total_bytes: refreshState.total_bytes,
          percent: refreshState.percent
        }
      };
    }
    case 'refreshOracleTags': {
      return await refreshOracleTags();
    }
    case 'startRefreshOracleTags': {
      if (refreshState.status === 'refreshing') {
        return { started: false, reason: 'refresh already in progress' };
      }
      refreshOracleTags().catch(error => console.error('Background refresh error:', error));
      ensureCardIndex(true).catch(error => console.error('Card name index refresh failed:', error));
      return { started: true };
    }
    case 'getTagCacheInfo': {
      return await getCacheInfo();
    }
    case 'getCardOracleId': {
      const name = message.name;
      if (!name) return { oracle_id: null };
      const record = await getCardOracleIdByName(name);
      return { oracle_id: record?.oracle_id || null };
    }
    case 'debugInspectDatabase': {
      // Debug helper to inspect database contents
      const store = await getStore(ORACLE_TAG_STORE, 'readonly');
      return new Promise((resolve) => {
        const request = store.getAll();
        request.onsuccess = () => {
          const records = request.result;
          console.log(`[Scryfall Tagger] Database contains ${records.length} records with tags`);
          const sampleRecords = records.slice(0, 5);
          sampleRecords.forEach(r => {
            console.log(`  Oracle ID: ${r.oracle_id}, Tags: ${r.tags?.join(', ')}`);
          });
          resolve({
            total_records: records.length,
            sample: sampleRecords.map(r => ({
              oracle_id: r.oracle_id,
              tag_count: r.tags?.length || 0,
              tags: r.tags || []
            }))
          });
        };
        request.onerror = () => {
          resolve({ error: 'Failed to read database' });
        };
      });
    }
    case 'testLocalJSONL': {
      await testLocalJSONL();
      return { status: 'test completed, check browser console' };
    }
    default:
      return { error: 'Unknown message type' };
  }
}

browserApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message)
    .then(result => sendResponse(result))
    .catch(error => sendResponse({ error: error.message }));
  return true;
});

async function testLocalJSONL() {
  console.log('[TEST] Starting test...');
  
  // Try different sources of test data
  let text = null;
  let source = null;
  
  // Try 1: Fetch from local file in extension directory
  try {
    console.log('[TEST] Attempting to fetch oracle-tags-20260810210035.jsonl...');
    const response = await fetch('oracle-tags-20260810210035.jsonl');
    
    if (response.ok) {
      text = await response.text();
      source = 'local file';
      console.log('[TEST] Successfully loaded from local file');
    } else {
      console.log('[TEST] Local file fetch returned status:', response.status);
    }
  } catch (error) {
    console.log('[TEST] Could not fetch local file:', error.message);
  }
  
  // Try 2: Use embedded sample data (small test dataset)
  if (!text) {
    console.log('[TEST] Using embedded test data...');
    source = 'embedded sample';
    text = `{"object":"tag","type":"oracle","label":"tutor-creature-giant","taggings":[{"oracle_id":"e0445c80-fa53-4c3e-881e-940e9fce7f57"}]}
{"object":"tag","type":"oracle","label":"draw engine","taggings":[{"oracle_id":"e0445c80-fa53-4c3e-881e-940e9fce7f57"}]}
{"object":"tag","type":"oracle","label":"sacrifice outlet-artifact","taggings":[{"oracle_id":"e0445c80-fa53-4c3e-881e-940e9fce7f57"}]}
{"object":"tag","type":"oracle","label":"repeatable plunder","taggings":[{"oracle_id":"e0445c80-fa53-4c3e-881e-940e9fce7f57"}]}
{"object":"tag","type":"oracle","label":"mutual sacrifice","taggings":[{"oracle_id":"e0445c80-fa53-4c3e-881e-940e9fce7f57"}]}`;
  }
  
  try {
    const lines = text.split('\n').filter(l => l.trim());
    console.log('[TEST] Total lines:', lines.length, `(from ${source})`);
    
    let recordsParsed = 0;
    let totalTags = 0;
    const tagsByOracle = new Map();
    
    for (const line of lines) {
      try {
        const record = JSON.parse(line);
        if (record.object === 'tag' && record.type === 'oracle') {
          recordsParsed += 1;
          const label = record.label;
          if (Array.isArray(record.taggings)) {
            for (const tagging of record.taggings) {
              if (tagging.oracle_id) {
                if (!tagsByOracle.has(tagging.oracle_id)) {
                  tagsByOracle.set(tagging.oracle_id, []);
                }
                tagsByOracle.get(tagging.oracle_id).push(label);
                totalTags += 1;
              }
            }
          }
        }
      } catch (e) {
        // skip parse errors
      }
    }
    
    console.log('[TEST] Records parsed:', recordsParsed);
    console.log('[TEST] Total tag mappings:', totalTags);
    console.log('[TEST] Unique oracle_ids:', tagsByOracle.size);
    
    // Test specific oracle_id
    const testOracleId = 'e0445c80-fa53-4c3e-881e-940e9fce7f57';
    const testTags = tagsByOracle.get(testOracleId);
    console.log(`[TEST] Tags for ${testOracleId}:`, testTags);
    
    // Now test storing to DB
    console.log('[TEST] Testing IndexedDB storage...');
    const entries = Array.from(tagsByOracle.entries()).map(([id, tags]) => ({
      oracle_id: id,
      tags: tags
    }));
    
    await putOracleTagsBatch(entries);
    console.log(`[TEST] Stored ${entries.length} records to IndexedDB`);
    
    // Test retrieval
    const retrieved = await getOracleTags(testOracleId);
    console.log('[TEST] Retrieved from DB:', retrieved);
    
    if (retrieved?.tags?.length > 0) {
      console.log('[TEST] ✓ SUCCESS: Tags were stored and retrieved correctly!');
    } else {
      console.log('[TEST] ✗ FAILURE: Tags were not stored or not retrieved!');
    }
    
  } catch (error) {
    console.error('[TEST] Error:', error);
  }
}

browserApi.runtime.onInstalled.addListener(() => {
  console.log('[Scryfall Tagger] Extension installed, ensuring oracle tag data...');
  ensureOracleTagData(false).catch(error => console.error('Scryfall Tagger init failed:', error));
  ensureCardIndex(false).catch(error => console.error('Card name index init failed:', error));
  browserApi.alarms.create('refreshOracleTags', { periodInMinutes: 24 * 60 });
});

browserApi.runtime.onStartup.addListener(() => {
  console.log('[Scryfall Tagger] Browser started, ensuring oracle tag data...');
  ensureOracleTagData(false).catch(error => console.error('Scryfall Tagger startup failed:', error));
  ensureCardIndex(false).catch(error => console.error('Card name index startup failed:', error));
});

if (browserApi.alarms) {
  browserApi.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === 'refreshOracleTags') {
      refreshOracleTags();
      ensureCardIndex(true).catch(error => console.error('Card name index refresh failed:', error));
    }
  });
}
