const runtime = window.browser || window.chrome;
let pollTimer = null;

const SETTINGS_STORAGE_KEY = 'extensionSettings';
const DEFAULT_SETTINGS = {
  searchTagger: { openInNewTab: false },
  playtest: { handScale: 100, battlefieldScale: 100 },
  customFormats: { formats: [], activeFormatId: null }
};

// Set once in the DOMContentLoaded handler below and mutated in place by
// every screen's controls (same pattern as the playtest sliders already
// used) - the popup's whole JS context is destroyed on close, so there's no
// need for anything fancier than a module-level variable here.
let settings = null;

function mergeSettings(stored) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    searchTagger: { ...DEFAULT_SETTINGS.searchTagger, ...(stored && stored.searchTagger) },
    playtest: { ...DEFAULT_SETTINGS.playtest, ...(stored && stored.playtest) },
    customFormats: {
      formats: Array.isArray(stored?.customFormats?.formats) ? stored.customFormats.formats : DEFAULT_SETTINGS.customFormats.formats,
      activeFormatId: stored?.customFormats?.activeFormatId ?? DEFAULT_SETTINGS.customFormats.activeFormatId
    }
  };
}

function getSettings() {
  return new Promise(resolve => {
    if (!runtime?.storage?.local) {
      resolve(mergeSettings());
      return;
    }
    runtime.storage.local.get(SETTINGS_STORAGE_KEY, result => {
      resolve(mergeSettings(result?.[SETTINGS_STORAGE_KEY]));
    });
  });
}

function saveSettings(settings) {
  if (!runtime?.storage?.local) return;
  runtime.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    runtime.runtime.sendMessage(message, response => {
      if (runtime.runtime.lastError) {
        reject(new Error(runtime.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

// Deck auto-tagging runs in the content script on the actual Moxfield tab
// (it needs the live page DOM), so it's addressed by tab id instead of the
// background script sendMessage() above talks to.
function sendMessageToActiveTab(message) {
  return new Promise((resolve, reject) => {
    runtime.tabs.query({ active: true, currentWindow: true }, tabs => {
      const tab = tabs && tabs[0];
      if (!tab) {
        reject(new Error('No active tab found.'));
        return;
      }
      runtime.tabs.sendMessage(tab.id, message, response => {
        if (runtime.runtime.lastError) {
          reject(new Error(runtime.runtime.lastError.message));
        } else {
          resolve(response);
        }
      });
    });
  });
}

function formatDate(value) {
  if (!value) return '-';
  try {
    return new Date(value).toLocaleString();
  } catch (error) {
    return value;
  }
}

function formatBytes(processed, total) {
  if (!processed) return '';
  const kb = bytes => `${Math.round(bytes / 1024)} KB`;
  if (total) {
    return `${kb(processed)} / ${kb(total)}`;
  }
  return kb(processed);
}

function renderProgress(info) {
  const percent = info.percent || 0;
  document.getElementById('progressBar').style.width = `${percent}%`;
  document.getElementById('progressPercent').textContent = `${percent}%`;
  document.getElementById('progressBytes').textContent = formatBytes(info.bytes_processed, info.total_bytes);
}

async function updateStatus() {
  try {
    const info = await sendMessage({ type: 'getTagCacheInfo' });
    const statusText = document.getElementById('statusText');
    const updatedAt = document.getElementById('updatedAt');
    const downloadedAt = document.getElementById('downloadedAt');
    const downloadUri = document.getElementById('downloadUri');
    const refreshButton = document.getElementById('refreshButton');
    const message = document.getElementById('message');

    if (info.status === 'refreshing') {
      statusText.textContent = 'Scraping tag data...';
      refreshButton.disabled = true;
      if (!pollTimer) {
        pollTimer = setInterval(updateStatus, 1200);
      }
    } else {
      statusText.textContent = info.updated_at ? 'Ready' : 'No data cached';
      refreshButton.disabled = false;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    updatedAt.textContent = formatDate(info.updated_at);
    downloadedAt.textContent = formatDate(info.downloaded_at);
    downloadUri.textContent = info.download_uri || '-';
    downloadUri.href = info.download_uri || '#';
    renderProgress(info.refresh_progress || {});
    message.textContent = info.status === 'refreshing' ? 'Refreshing in background...' : '';
  } catch (error) {
    document.getElementById('message').textContent = `Failed to load status: ${error.message}`;
  }
}

async function startRefresh() {
  const message = document.getElementById('message');
  const refreshButton = document.getElementById('refreshButton');
  refreshButton.disabled = true;
  message.textContent = 'Starting refresh...';

  try {
    const response = await sendMessage({ type: 'startRefreshOracleTags' });
    if (response.started) {
      message.textContent = 'Refresh started. Tracking progress...';
      await updateStatus();
    } else {
      message.textContent = response.reason || 'Refresh already in progress.';
      refreshButton.disabled = false;
    }
  } catch (error) {
    message.textContent = `Refresh failed: ${error.message}`;
    refreshButton.disabled = false;
  }
}

const SCREEN_TITLES = {
  menu: 'Moxvale',
  'search-tagger': 'Search Tagger',
  playtest: 'Playtest Helper',
  'deck-tags': 'Deck Tags',
  'custom-formats': 'Custom Formats'
};

// ---- Custom formats ----
// Paste-in text syntax for a custom format, e.g.:
//
//   Format: Canadian Highlander
//   Deck Size: 100
//   Singleton: yes
//   Points Budget: 21
//   Legal Pool: -is:reprint f:commander
//
//   Banned:
//   Time Walk
//   Ancestral Recall
//
//   Points:
//   Sol Ring: 3
//   Mana Crypt: 3
//
//   Restricted:
//   Upheaval: 1
//
// Header lines (before any section) are "Key: value"; recognized keys are
// Format/Name, Deck Size (N, N-M, or N+), Singleton (yes/true/1), Points
// Budget, and Legal Pool (a raw Scryfall/Moxfield search query). "Legal
// Pool" isn't fetched or cached here - content_script.js merges it (plus a
// `-!"name"` exclusion per Banned entry) into Moxfield's own "Default
// Scryfall Query (Deck Building)" account setting while this format is
// active, so legality is enforced by Moxfield's own search results rather
// than a locally-cached copy of them (see syncFormatDefaultQuery() there).
// Section headers ("Banned:"/"Banlist:", "Points:", "Restricted:") switch
// what following lines mean until the next section header. Unknown header
// keys and unparseable lines are collected as warnings rather than rejected
// outright - the format still saves with whatever did parse, since a typo
// in one line shouldn't block the rest (consistent with how the rest of
// this extension prefers best-effort behavior over hard failures).
const FORMAT_SECTION_ALIASES = {
  banned: 'banned',
  banlist: 'banned',
  points: 'points',
  restricted: 'restricted'
};

function parseFormatText(raw) {
  const format = {
    name: '',
    deckSizeMin: null,
    deckSizeMax: null,
    singleton: false,
    pointsBudget: null,
    legalPoolQuery: null,
    banned: [],
    points: [],
    restricted: []
  };
  const warnings = [];
  let section = null;

  const HEADER_RE = /^([A-Za-z][A-Za-z \t]*[A-Za-z]):\s*(.*)$/;

  raw.split(/\r?\n/).forEach(rawLine => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;

    const lowerNoColon = line.toLowerCase().replace(/:$/, '');
    if (Object.prototype.hasOwnProperty.call(FORMAT_SECTION_ALIASES, lowerNoColon)) {
      section = FORMAT_SECTION_ALIASES[lowerNoColon];
      return;
    }

    if (!section) {
      const match = line.match(HEADER_RE);
      if (!match) {
        warnings.push(`Ignored line before any section: "${line}"`);
        return;
      }
      const key = match[1].trim().toLowerCase();
      const value = match[2].trim();

      if (key === 'format' || key === 'name') {
        format.name = value;
      } else if (key === 'deck size') {
        const range = value.match(/^(\d+)\s*-\s*(\d+)$/);
        if (range) {
          format.deckSizeMin = Number(range[1]);
          format.deckSizeMax = Number(range[2]);
        } else if (/^\d+\+$/.test(value)) {
          format.deckSizeMin = Number(value.slice(0, -1));
        } else if (/^\d+$/.test(value)) {
          format.deckSizeMin = Number(value);
          format.deckSizeMax = Number(value);
        } else {
          warnings.push(`Could not parse "Deck Size: ${value}"`);
        }
      } else if (key === 'singleton') {
        format.singleton = /^(yes|true|1)$/i.test(value);
      } else if (key === 'points budget' || key === 'point budget') {
        const num = Number(value);
        if (Number.isFinite(num)) format.pointsBudget = num;
        else warnings.push(`Could not parse "Points Budget: ${value}"`);
      } else if (key === 'legal pool' || key === 'card pool' || key === 'pool' || key === 'query') {
        format.legalPoolQuery = value || null;
      } else {
        warnings.push(`Unrecognized setting "${match[1]}"`);
      }
      return;
    }

    if (section === 'banned') {
      format.banned.push(line);
      return;
    }

    const entryMatch = line.match(/^(.+?):\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (!entryMatch) {
      warnings.push(`Could not parse line in ${section} section: "${line}"`);
      return;
    }
    const name = entryMatch[1].trim();
    const num = Number(entryMatch[2]);
    if (section === 'points') {
      format.points.push({ name, points: num });
    } else {
      format.restricted.push({ name, maxCopies: num });
    }
  });

  if (!format.name) warnings.push('No "Format: <name>" header found - saved as "Untitled Format".');
  format.name = format.name || 'Untitled Format';

  return { format, warnings };
}

function generateFormatId() {
  return `fmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function summarizeFormat(format) {
  const parts = [];
  if (format.deckSizeMin != null) {
    parts.push(
      format.deckSizeMin === format.deckSizeMax
        ? `${format.deckSizeMin} cards`
        : `${format.deckSizeMin}-${format.deckSizeMax ?? '∞'} cards`
    );
  }
  if (format.singleton) parts.push('singleton');
  if (format.pointsBudget != null) parts.push(`${format.pointsBudget} pts`);
  if (format.banned?.length) parts.push(`${format.banned.length} banned`);
  if (format.restricted?.length) parts.push(`${format.restricted.length} restricted`);
  if (format.legalPoolQuery) parts.push('legal-pool query set');
  return parts.join(' · ') || 'No rules set';
}

let editingFormatId = null;

function openFormatEditor(format) {
  editingFormatId = format ? format.id : null;
  document.getElementById('formatEditor').hidden = false;
  document.getElementById('formatTextarea').value = format ? format.raw : '';
  document.getElementById('formatParseWarnings').textContent = '';
  document.getElementById('formatTextarea').focus();
}

function closeFormatEditor() {
  editingFormatId = null;
  document.getElementById('formatEditor').hidden = true;
  document.getElementById('formatTextarea').value = '';
  document.getElementById('formatParseWarnings').textContent = '';
}

function deleteFormat(id) {
  settings.customFormats.formats = settings.customFormats.formats.filter(f => f.id !== id);
  if (settings.customFormats.activeFormatId === id) {
    settings.customFormats.activeFormatId = null;
  }
  saveSettings(settings);
  renderFormatList();
  if (editingFormatId === id) closeFormatEditor();
}

function saveFormatFromEditor() {
  const textarea = document.getElementById('formatTextarea');
  const warningsEl = document.getElementById('formatParseWarnings');
  const raw = textarea.value;
  const { format: parsed, warnings } = parseFormatText(raw);

  const id = editingFormatId || generateFormatId();
  const formats = settings.customFormats.formats || [];
  const existingIndex = formats.findIndex(f => f.id === id);

  const format = { id, raw, ...parsed };

  if (existingIndex >= 0) {
    formats[existingIndex] = format;
  } else {
    formats.push(format);
  }
  settings.customFormats.formats = formats;
  saveSettings(settings);
  renderFormatList();
  editingFormatId = id;
  warningsEl.textContent = warnings.length ? `Saved with warnings: ${warnings.join(' | ')}` : 'Saved.';
}

function renderFormatList() {
  const list = document.getElementById('formatList');
  list.innerHTML = '';

  (settings.customFormats.formats || []).forEach(format => {
    const item = document.createElement('div');
    item.className = 'format-item';

    const info = document.createElement('div');
    info.className = 'format-item-info';
    const name = document.createElement('span');
    name.className = 'format-item-name';
    name.textContent = format.name;
    const summary = document.createElement('span');
    summary.className = 'format-item-summary';
    summary.textContent = summarizeFormat(format);
    info.appendChild(name);
    info.appendChild(summary);

    const actions = document.createElement('div');
    actions.className = 'format-item-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openFormatEditor(format));
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.textContent = 'Delete';
    deleteBtn.addEventListener('click', () => deleteFormat(format.id));
    actions.appendChild(editBtn);
    actions.appendChild(deleteBtn);

    item.appendChild(info);
    item.appendChild(actions);
    list.appendChild(item);
  });

  const select = document.getElementById('activeFormatSelect');
  const currentValue = settings.customFormats.activeFormatId || '';
  select.innerHTML = '<option value="">None</option>';
  (settings.customFormats.formats || []).forEach(format => {
    const opt = document.createElement('option');
    opt.value = format.id;
    opt.textContent = format.name;
    select.appendChild(opt);
  });
  select.value = currentValue;
}

function formatCheckDeckResult(result) {
  if (!result || !result.ok) return result?.error || 'Check failed.';
  const sizeNeed = result.deckSizeMin != null
    ? ` (needs ${result.deckSizeMin === result.deckSizeMax ? result.deckSizeMin : `${result.deckSizeMin}-${result.deckSizeMax ?? '∞'}`})`
    : '';
  const lines = [
    `Format: ${result.formatName}`,
    `Cards: ${result.totalCards}${sizeNeed} ${result.deckSizeOk ? '✓' : '✗'}`
  ];
  if (result.pointsBudget != null) {
    lines.push(`Points: ${result.pointsUsed}/${result.pointsBudget} ${result.pointsOk ? '✓' : '✗'}`);
  }
  if (result.bannedFound.length) {
    lines.push(`Not legal: ${result.bannedFound.map(c => `${c.name} x${c.quantity}`).join(', ')}`);
  }
  if (result.overCopyLimit.length) {
    lines.push(`Over copy limit: ${result.overCopyLimit.map(c => `${c.name} x${c.quantity} (max ${c.maxCopies})`).join(', ')}`);
  }
  const allOk = !result.bannedFound.length && !result.overCopyLimit.length && result.deckSizeOk && result.pointsOk;
  if (allOk) lines.push('No violations found.');
  return lines.join('\n');
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(el => {
    el.hidden = el.id !== `screen-${id}`;
  });
  document.getElementById('screenTitle').textContent = SCREEN_TITLES[id] || SCREEN_TITLES.menu;
  document.getElementById('backButton').hidden = id === 'menu';

  if (id === 'search-tagger') {
    updateStatus();
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  if (id === 'deck-tags') {
    showLastAutoTagResult();
  }

  if (id === 'custom-formats') {
    renderFormatList();
  }
}

// autoTagDeck() can take a while (per-card Scryfall lookups), and the popup's
// JS context is destroyed the instant it loses focus, so a run can finish
// after the user has already closed the popup. Surface that last result here
// next time the popup opens.
const AUTO_TAG_RESULT_STALE_MS = 2 * 60 * 1000;
function formatAutoTagResult(result) {
  if (!result) return null;
  if (Date.now() - (result.completedAt || 0) > AUTO_TAG_RESULT_STALE_MS) return null;
  if (!result.ok) return `Auto-tag failed: ${result.error}`;
  if (result.total) return `Auto-tagged ${result.taggedCount} of ${result.total} untagged cards (${result.skippedCount} skipped).`;
  return result.message || 'No untagged cards found.';
}

async function showLastAutoTagResult() {
  if (!runtime?.storage?.local) return;
  runtime.storage.local.get('moxvaleLastAutoTagResult', result => {
    const text = formatAutoTagResult(result?.moxvaleLastAutoTagResult);
    if (text) {
      document.getElementById('autoTagMessage').textContent = text;
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('refreshButton').addEventListener('click', startRefresh);

  document.getElementById('backButton').addEventListener('click', () => showScreen('menu'));

  document.querySelectorAll('[data-feature]').forEach(el => {
    el.addEventListener('click', () => showScreen(el.dataset.feature));
  });

  settings = await getSettings();
  const openInNewTabToggle = document.getElementById('openInNewTabToggle');
  openInNewTabToggle.checked = settings.searchTagger.openInNewTab;
  openInNewTabToggle.addEventListener('change', () => {
    settings.searchTagger.openInNewTab = openInNewTabToggle.checked;
    saveSettings(settings);
  });

  // No debounce here: the popup's whole JS context is destroyed the instant
  // it loses focus, so a delayed/debounced save can get silently dropped if
  // the popup closes before the timer fires. storage.local.set() is cheap
  // enough to call on every slider tick.
  const handScaleSlider = document.getElementById('handScaleSlider');
  const handScaleValue = document.getElementById('handScaleValue');
  handScaleSlider.value = settings.playtest.handScale;
  handScaleValue.textContent = `${settings.playtest.handScale}%`;
  handScaleSlider.addEventListener('input', () => {
    settings.playtest.handScale = Number(handScaleSlider.value);
    handScaleValue.textContent = `${settings.playtest.handScale}%`;
    saveSettings(settings);
  });

  const battlefieldScaleSlider = document.getElementById('battlefieldScaleSlider');
  const battlefieldScaleValue = document.getElementById('battlefieldScaleValue');
  battlefieldScaleSlider.value = settings.playtest.battlefieldScale;
  battlefieldScaleValue.textContent = `${settings.playtest.battlefieldScale}%`;
  battlefieldScaleSlider.addEventListener('input', () => {
    settings.playtest.battlefieldScale = Number(battlefieldScaleSlider.value);
    battlefieldScaleValue.textContent = `${settings.playtest.battlefieldScale}%`;
    saveSettings(settings);
  });

  const autoTagButton = document.getElementById('autoTagButton');
  const autoTagMessage = document.getElementById('autoTagMessage');
  autoTagButton.addEventListener('click', async () => {
    autoTagButton.disabled = true;
    autoTagMessage.textContent = 'Scanning deck...';
    try {
      const result = await sendMessageToActiveTab({ type: 'autoTagDeck' });
      if (!result || !result.ok) {
        autoTagMessage.textContent = result?.error || 'Auto-tag failed. Check the page console for details.';
      } else if (!result.total) {
        autoTagMessage.textContent = result.message || 'No untagged cards found.';
      } else {
        autoTagMessage.textContent = `Tagged ${result.taggedCount} of ${result.total} untagged cards (${result.skippedCount} skipped).`;
      }
    } catch (error) {
      autoTagMessage.textContent = `Error: ${error.message}. Make sure you're on a Moxfield deck page.`;
    } finally {
      autoTagButton.disabled = false;
    }
  });

  const undoAutoTagButton = document.getElementById('undoAutoTagButton');
  const copyOracleTagsButton = document.getElementById('copyOracleTagsButton');
  const debugMessage = document.getElementById('debugMessage');

  undoAutoTagButton.addEventListener('click', async () => {
    undoAutoTagButton.disabled = true;
    debugMessage.textContent = 'Undoing...';
    try {
      const result = await sendMessageToActiveTab({ type: 'undoLastAutoTag' });
      if (!result || !result.ok) {
        debugMessage.textContent = result?.error || 'Undo failed. Check the page console for details.';
      } else if (result.redirecting) {
        debugMessage.textContent = result.message;
      } else {
        debugMessage.textContent = `Undid tags on ${result.undoneCount} card(s).`;
      }
    } catch (error) {
      debugMessage.textContent = `Error: ${error.message}. Make sure you're on a Moxfield deck page.`;
    } finally {
      undoAutoTagButton.disabled = false;
    }
  });

  // Copies name -> (deck tag, matched oracle tag) pairs for tagged cards,
  // plus each skipped card's own oracle tags, from the last auto-tag run -
  // the skipped list is what lets a miss get diagnosed (wrong similarity
  // threshold vs. the card just not carrying a "tutor"-like oracle tag at
  // all) instead of guessed at blind.
  copyOracleTagsButton.addEventListener('click', async () => {
    copyOracleTagsButton.disabled = true;
    try {
      if (!runtime?.storage?.local) {
        debugMessage.textContent = 'Extension storage unavailable.';
        return;
      }
      const stored = await new Promise(resolve => {
        runtime.storage.local.get('moxvaleLastAutoTagResult', r => resolve(r?.moxvaleLastAutoTagResult || null));
      });
      const details = stored?.details || [];
      const tagged = details.filter(d => d.status === 'tagged');
      const skipped = details.filter(d => d.status === 'skipped');
      if (!details.length) {
        debugMessage.textContent = 'No previous auto-tag run to copy.';
        return;
      }
      let cacheInfo = null;
      let cacheInfoError = null;
      try {
        cacheInfo = await sendMessage({ type: 'getTagCacheInfo' });
      } catch (error) {
        cacheInfoError = error.message;
      }
      const lines = [];
      if (cacheInfoError) {
        lines.push(`[diagnostic] getTagCacheInfo message failed: ${cacheInfoError}`);
      } else {
        lines.push(
          `[diagnostic] status: ${cacheInfo?.status ?? '?'}, updated_at: ${cacheInfo?.updated_at ?? '?'}, downloaded_at: ${cacheInfo?.downloaded_at ?? '?'}, ` +
          `tag_graph_size: ${cacheInfo?.tag_graph_size ?? '?'}, ` +
          `sample_record_keys: ${cacheInfo?.sample_record_keys ? cacheInfo.sample_record_keys.join(',') : '?'}, ` +
          `sample_parent_ids: ${cacheInfo?.sample_parent_ids ? JSON.stringify(cacheInfo.sample_parent_ids) : '?'}`
        );
      }
      tagged.forEach(d => {
        const pairs = (d.tags || []).map((tag, i) => `${tag} (oracle: ${d.oracleTags?.[i] ?? '?'})`);
        lines.push(`${d.name}: ${pairs.join(', ')}`);
      });
      skipped.forEach(d => {
        const oracleTags = d.oracleTags && d.oracleTags.length ? d.oracleTags.join(', ') : '(none found)';
        const oracleIdInfo = d.oracleId ? `oracle_id: ${d.oracleId}` : 'oracle_id: NOT RESOLVED';
        lines.push(`${d.name}: [skipped] ${oracleIdInfo}, tags: ${oracleTags}`);
      });
      await navigator.clipboard.writeText(lines.join('\n'));
      debugMessage.textContent = `Copied ${tagged.length} tagged + ${skipped.length} skipped card(s) to clipboard.`;
    } catch (error) {
      debugMessage.textContent = `Copy failed: ${error.message}`;
    } finally {
      copyOracleTagsButton.disabled = false;
    }
  });

  document.getElementById('newFormatButton').addEventListener('click', () => openFormatEditor(null));
  document.getElementById('cancelFormatButton').addEventListener('click', closeFormatEditor);
  document.getElementById('saveFormatButton').addEventListener('click', saveFormatFromEditor);
  document.getElementById('activeFormatSelect').addEventListener('change', event => {
    settings.customFormats.activeFormatId = event.target.value || null;
    saveSettings(settings);
  });

  const checkDeckButton = document.getElementById('checkDeckButton');
  const checkDeckMessage = document.getElementById('checkDeckMessage');
  checkDeckButton.addEventListener('click', async () => {
    checkDeckButton.disabled = true;
    checkDeckMessage.textContent = 'Checking...';
    try {
      const result = await sendMessageToActiveTab({ type: 'checkCustomFormatDeck' });
      checkDeckMessage.textContent = formatCheckDeckResult(result);
    } catch (error) {
      checkDeckMessage.textContent = `Error: ${error.message}. Make sure you're on a Moxfield deck page.`;
    } finally {
      checkDeckButton.disabled = false;
    }
  });

  renderFormatList();

  showScreen('menu');
});
