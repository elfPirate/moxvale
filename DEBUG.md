# Debug Guide: Tags Not Showing Up

## Quick Diagnosis (5 minutes)

### Step 1: Check Browser Console Logs
1. **Load any Moxfield deck page** in Firefox (e.g., https://www.moxfield.com/)
2. Open Firefox Developer Tools: `F12` or `Ctrl+Shift+I`
3. Go to **Console** tab
4. Look for log entries starting with `[Scryfall Tagger]`

**Expected logs:**
```
[Scryfall Tagger] Extension installed, ensuring oracle tag data...
[Scryfall Tagger] Download starting...
[Scryfall Tagger] Download started. Total bytes: 5833451
...
[Scryfall Tagger] Lookup oracle_id e0445c80...: found X tags
```

**If you DON'T see these logs:**
- The background script is not running
- Go to `about:debugging` → Find your extension → Click "Inspect" → Check the Console tab there

---

### Step 2: Run Local JSONL Test
If you have the local `oracle-tags-20260810210035.jsonl` file:

1. Open Firefox Developer Tools Console (F12)
2. Paste this command:
```javascript
browser.runtime.sendMessage({type: 'testLocalJSONL'})
.then(r => console.log('Test complete:', r))
.catch(e => console.error('Error:', e))
```
3. Press Enter
4. **Check the console** for output starting with `[TEST]`

**Expected output:**
```
[TEST] Starting local JSONL test...
[TEST] File fetched successfully
[TEST] Total lines: 4520
[TEST] Records parsed: 4520
[TEST] Total tag mappings: 45261
[TEST] Unique oracle_ids: 3814
[TEST] Tags for e0445c80...: ["draw engine", "sacrifice outlet", ...]
[TEST] Stored first 100 records to IndexedDB
[TEST] Retrieved from DB: {oracle_id: "e0445c80...", tags: [...]}
```

---

### Step 3: Check If Database Has Data
In Firefox DevTools Console:

```javascript
// Count records in database
indexedDB.databases().then(dbs => {
  const db = dbs.find(d => d.name === 'scryfallTaggerDB');
  if (!db) return console.log('Database not found');
  
  const req = indexedDB.open('scryfallTaggerDB');
  req.onsuccess = () => {
    const tx = req.result.transaction('oracleTags', 'readonly');
    const store = tx.objectStore('oracleTags');
    const countReq = store.count();
    countReq.onsuccess = () => console.log('Records in DB:', countReq.result);
  };
});
```

**Expected:** Should show a number > 0 (usually 3000+)

---

### Step 4: Test Card Lookup
In Firefox DevTools Console:

```javascript
// Test lookup for Braids, Arisen Nightmare
browser.runtime.sendMessage({
  type: 'getOracleTags',
  oracle_id: 'e0445c80-fa53-4c3e-881e-940e9fce7f57'
})
.then(result => {
  console.log('Tags found:', result.tags);
  console.log('Source:', result.source);
  console.log('Refreshing:', result.refreshing);
})
.catch(e => console.error('Error:', e))
```

**Expected:** Should show an array of tags like `["draw engine", "mutual sacrifice", ...]`

---

## Common Issues & Solutions

### Issue: Database has 0 records
**Cause:** Bulk file is not being downloaded or parsed correctly

**Solution:**
```javascript
// Force refresh
browser.runtime.sendMessage({ type: 'startRefreshOracleTags' })
.then(r => console.log('Refresh started:', r))

// Wait 5-10 seconds, then check status:
browser.runtime.sendMessage({ type: 'getTagCacheInfo' })
.then(r => console.log('Cache info:', r))
```

---

### Issue: Database has records but `getOracleTags` returns empty
**Cause:** Tag retrieval is broken

**Solution:** Look for this message in the background console:
```
[Scryfall Tagger] Lookup oracle_id e0445c80...: found 0 tags
```

If you see this with "found 0", the storage is working but the tags weren't stored correctly.

---

### Issue: Refresh stays at "100% still updating" in popup
**Cause:** Status not transitioning to 'idle' after download

**Solution:**
1. Check console for: `[Scryfall Tagger] Download complete`
2. If you see it, status should transition
3. If you don't see it, download is stuck

---

## Advanced: Inspect the Background Worker Directly

1. Go to **about:debugging**
2. Click your extension → **Inspect**
3. Go to **Console** tab
4. All `console.log()` from background.js appears here
5. You can run sendMessage commands here directly

This is the most reliable way to see what's happening.

---

## What to Report

When you run the steps above, share:
1. What logs you see in the background console (from about:debugging)
2. Output of the local JSONL test
3. Database record count
4. Result of card lookup test

This will pinpoint exactly where the issue is!
