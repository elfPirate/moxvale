const DB_NAME = 'scryfallTaggerDB';
const DB_VERSION = 1;
const META_STORE = 'metadata';
const ORACLE_TAG_STORE = 'oracleTags';
const BULK_INDEX_URL = 'https://api.scryfall.com/bulk-data';
const ORACLE_TAG_TYPE = 'oracle_tags';
const META_KEY = 'oracle_tags';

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

async function downloadAndStoreOracleTagsInner(uri) {
  const response = await fetch(uri);
  if (!response.ok) {
    throw new Error(`Oracle tag file download failed: ${response.status}`);
  }

  const totalBytes = parseInt(response.headers.get('content-length') || '0', 10) || null;
  refreshState.total_bytes = totalBytes;
  refreshState.current_uri = uri;
  refreshState.bytes_processed = 0;
  refreshState.percent = 0;
  console.log('[Scryfall Tagger] Download started. Total bytes:', totalBytes);

  const countingStream = new TransformStream({
    transform(chunk, controller) {
      refreshState.bytes_processed += chunk.byteLength || 0;
      if (refreshState.total_bytes) {
        refreshState.percent = Math.min(100, Math.round((refreshState.bytes_processed / refreshState.total_bytes) * 100));
      }
      controller.enqueue(chunk);
    }
  });

  const decompressedStream = response.body.pipeThrough(countingStream).pipeThrough(new DecompressionStream('gzip'));
  const textStream = decompressedStream.pipeThrough(new TextDecoderStream());
  const reader = textStream.getReader();
  let buffer = '';
  const tagMap = new Map();
  const BATCH_SIZE = 200;
  let lineCount = 0;
  let lastProgressUpdate = Date.now();
  let recordsParsed = 0;
  let tagsMapped = 0;

  const flushBatch = async () => {
    if (!tagMap.size) return;
    console.log(`[Scryfall Tagger] Flushing batch: ${tagMap.size} oracle_ids, ${tagsMapped} total tag mappings`);
    await flushTagBatch(tagMap);
    tagsMapped = 0;  // Reset counter after flush
    tagMap.clear();
  };

  const updateProgress = async () => {
    await updateMetadataFields({
      status: 'refreshing',
      progress: {
        bytes_processed: refreshState.bytes_processed,
        total_bytes: refreshState.total_bytes,
        percent: refreshState.percent
      },
      last_progress_at: new Date().toISOString()
    });
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;

    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;

      try {
        const record = JSON.parse(line);
        if (record.object === 'tag' && record.type === 'oracle' && record.label && Array.isArray(record.taggings)) {
          recordsParsed += 1;
          const normalizedLabel = normalizeTag(record.label);
          for (const tagging of record.taggings) {
            if (!tagging?.oracle_id) continue;
            const existing = tagMap.get(tagging.oracle_id) || [];
            existing.push(normalizedLabel);
            tagMap.set(tagging.oracle_id, existing);
            tagsMapped += 1;
          }
        }
      } catch (error) {
        console.warn('Scryfall Tagger background: failed to parse line', error);
      }

      lineCount += 1;
      if (lineCount % 10000 === 0) {
        console.log(`[Scryfall Tagger] Parsed ${lineCount} lines, found ${recordsParsed} oracle tags, mapped ${tagsMapped} tag instances to oracle_ids`);
      }
      if (tagMap.size >= BATCH_SIZE) {
        await flushBatch();
      }
    }

    if (Date.now() - lastProgressUpdate > 1000) {
      lastProgressUpdate = Date.now();
      await updateProgress();
    }
  }

  if (buffer.trim()) {
    try {
      const record = JSON.parse(buffer.trim());
      if (record.object === 'tag' && record.type === 'oracle' && record.label && Array.isArray(record.taggings)) {
        const normalizedLabel = normalizeTag(record.label);
        for (const tagging of record.taggings) {
          if (!tagging?.oracle_id) continue;
          const existing = tagMap.get(tagging.oracle_id) || [];
          existing.push(normalizedLabel);
          tagMap.set(tagging.oracle_id, existing);
        }
      }
    } catch (error) {
      console.warn('Scryfall Tagger background: failed to parse last line', error);
    }
  }

  await flushBatch();
  await updateProgress();
  console.log(`[Scryfall Tagger] Download complete. Total lines: ${lineCount}, records parsed: ${recordsParsed}`);
  return lineCount;
}

async function getCacheInfo() {
  const metadata = await getMetadata(META_KEY);
  return {
    updated_at: metadata?.updated_at || null,
    downloaded_at: metadata?.downloaded_at || null,
    download_uri: metadata?.download_uri || null,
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

  const lineCount = await downloadAndStoreOracleTags(entry.jsonl_download_uri);
  refreshState.status = 'idle';
  refreshState.percent = 100;
  console.log(`[Scryfall Tagger] Download/storage complete. Stored ${lineCount} records. Setting status to idle.`);
  await putMetadata({
    key: META_KEY,
    updated_at: entry.updated_at,
    downloaded_at: new Date().toISOString(),
    download_uri: entry.jsonl_download_uri,
    record_count: lineCount,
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
      return { started: true };
    }
    case 'getTagCacheInfo': {
      return await getCacheInfo();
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
  browserApi.alarms.create('refreshOracleTags', { periodInMinutes: 24 * 60 });
});

browserApi.runtime.onStartup.addListener(() => {
  console.log('[Scryfall Tagger] Browser started, ensuring oracle tag data...');
  ensureOracleTagData(false).catch(error => console.error('Scryfall Tagger startup failed:', error));
});

if (browserApi.alarms) {
  browserApi.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === 'refreshOracleTags') {
      refreshOracleTags();
    }
  });
}
