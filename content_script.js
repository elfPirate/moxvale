const SCRYFALL_API = 'https://api.scryfall.com/cards/named?fuzzy=';
const INJECTED_FLAG = 'data-scryfall-tags-injected';
const CARD_SELECTORS = [
  '.card-row',
  '.card-item',
  '.card-grid-item',
  '.search-card',
  '.deck-card',
  '.gallery-card',
  '.card',
  '.card-list-item',
  '.deckbuilder-card',
  '.decklist-card',
  '[data-card-id]',
  '[data-testid*="card"]',
  '[data-testid*="deck"]',
  '.card-view',
  '.card-wrapper',
  '.card-container'
];
const NAME_SELECTORS = [
  '[data-testid="card-name"]',
  '[data-testid="name"]',
  '[data-testid*="name"]',
  '.decklist-card-phantomsearch',
  '.card-name',
  '.name',
  '.card-title',
  '.primary-text',
  '.text-heading',
  'h2',
  'h3',
  'h4'
];
const PRICE_SELECTORS = [
  '.d-flex.flex-nowrap.flex-row.align-items-center.justify-content-center',
  '.decklist-card-button',
  '.price',
  '.card-price',
  '.price-info',
  '[data-testid="price"]',
  '.card-footer',
  '.card-data',
  '.card-actions',
  '.card-panel__footer',
  '.meta'
];

const extensionRuntime = (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage)
  ? browser
  : (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage)
    ? chrome
    : null;

const browserApi = typeof browser !== 'undefined' ? browser : chrome;

// Settings are configured in the extension popup (see popup.js) and shared
// via chrome.storage.local so every open tab/card picks up changes live.
const SETTINGS_STORAGE_KEY = 'extensionSettings';
const DEFAULT_SETTINGS = {
  searchTagger: { openInNewTab: false },
  playtest: { handScale: 100, battlefieldScale: 100 }
};

let settings = DEFAULT_SETTINGS;

function mergeSettings(stored) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    searchTagger: { ...DEFAULT_SETTINGS.searchTagger, ...(stored && stored.searchTagger) },
    playtest: { ...DEFAULT_SETTINGS.playtest, ...(stored && stored.playtest) }
  };
}

function loadSettings() {
  if (!browserApi?.storage?.local) return;
  browserApi.storage.local.get(SETTINGS_STORAGE_KEY, result => {
    settings = mergeSettings(result?.[SETTINGS_STORAGE_KEY]);
    applyPlaytestScaling();
  });
}

if (browserApi?.storage?.onChanged) {
  browserApi.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_STORAGE_KEY]) return;
    settings = mergeSettings(changes[SETTINGS_STORAGE_KEY].newValue);
    applyPlaytestScaling();
  });
}

function escapeSearchValue(value) {
  return value.replace(/"/g, '\\"');
}

function dispatchTaggerEvent(eventName, detail) {
  window.dispatchEvent(new CustomEvent(eventName, { detail }));
}

function debugLog(message, data = null) {
  console.log('ScryfallTagger', message, data);
  dispatchTaggerEvent('scryfall-tags-debug', { message, data });
}

function findCardName(card) {
  for (const selector of NAME_SELECTORS) {
    const nameEl = card.querySelector(selector);
    if (nameEl && nameEl.textContent.trim()) {
      return nameEl.textContent.trim();
    }
  }

  const candidateSelectors = ['.card-name', '.title', '.heading', '.primary-text', '.text-heading'];
  for (const selector of candidateSelectors) {
    const nameEl = card.querySelector(selector);
    if (nameEl && nameEl.textContent.trim()) {
      return nameEl.textContent.trim();
    }
  }

  const textElements = Array.from(card.querySelectorAll('div, span, p, h2, h3, h4')).filter(el => {
    const text = el.textContent.trim();
    return text && text.length <= 80 && /[A-Za-z]/.test(text) && !/\$|USD|cmc|mana/i.test(text);
  });

  for (const candidate of textElements) {
    const normalized = candidate.textContent.trim();
    if (normalized.split(' ').length <= 6) {
      return normalized;
    }
  }

  return null;
}

function findActionContainer(card) {
  for (const selector of PRICE_SELECTORS) {
    const element = card.querySelector(selector);
    if (element) {
      if (selector === '.d-flex.flex-nowrap.flex-row.align-items-center.justify-content-center') {
        return element;
      }
      return element.closest('.d-flex, .row, .decklist-card-button, .card-footer, .card-actions, .card-data') || element;
    }
  }

  return card;
}

function findSearchInput() {
  return document.querySelector(
    'input[type="search"], input[name*="search"], input[id*="search"], input[placeholder*="Search"], input[aria-label*="Search"], input[aria-label*="search"]'
  );
}

// React-controlled inputs track their own last-known value on the DOM node
// and ignore a plain `input.value = x` assignment (the following "input"
// event looks like a no-op change to React), so the value visibly appears
// in the box but the app's actual search state never updates. Going through
// the native property setter first keeps React's tracker in sync.
function setNativeInputValue(input, value) {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (nativeSetter) {
    nativeSetter.call(input, value);
  } else {
    input.value = value;
  }
}

function setSearchInputValue(input, value) {
  setNativeInputValue(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));

  // Some search boxes only run the query on Enter/submit rather than
  // live-filtering on every keystroke, so explicitly trigger both paths.
  const enterEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  input.dispatchEvent(new KeyboardEvent('keydown', enterEventInit));
  input.dispatchEvent(new KeyboardEvent('keyup', enterEventInit));

  const form = input.form || input.closest('form');
  if (form && typeof form.requestSubmit === 'function') {
    try {
      form.requestSubmit();
    } catch (error) {
      // Not every search box lives in a submittable form; ignore.
    }
  }
}

function appendSearchTerm(term) {
  const input = findSearchInput();
  if (!input) {
    return;
  }

  const currentValue = input.value.trim();
  const newValue = currentValue ? `${currentValue} ${term}` : term;
  setSearchInputValue(input, newValue);
}

// Moxfield's own search results live at .../search?q=<query> (confirmed by
// watching the address bar update while using the in-page search box), so
// the new tab can navigate straight there instead of loading a blank deck
// page and simulating typing into it.
function buildTagSearchUrl(searchQuery) {
  const url = new URL(location.href);
  const pathname = url.pathname.replace(/\/+$/, '');
  const searchPathname = pathname.endsWith('/search') ? pathname : `${pathname}/search`;
  return `${url.origin}${searchPathname}?q=${encodeURIComponent(searchQuery)}`;
}

function openTagSearchInNewTab(searchQuery) {
  window.open(buildTagSearchUrl(searchQuery), '_blank');
}

function createSelect() {
  const select = document.createElement('select');
  select.className = 'scryfall-tag-select';
  select.disabled = true;

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Tags';
  placeholder.disabled = true;
  placeholder.selected = true;
  select.appendChild(placeholder);

  // Chrome doesn't forward the modifier keys held during a native <select>
  // option click back to any DOM event on the element (the popup list is
  // rendered outside the normal event pipeline), so Ctrl/Cmd/Shift+click
  // can't be detected reliably here. Whether picking a tag opens a new tab
  // is instead an explicit setting configured in the extension popup.
  select.addEventListener('change', () => {
    const val = select.value;
    if (val) {
      if (settings.searchTagger.openInNewTab) {
        openTagSearchInNewTab(val);
      } else {
        appendSearchTerm(val);
      }
    }
    select.selectedIndex = 0;
  });

  return select;
}

function populateTagSelect(select, tags, emptyMessage = 'No tags found') {
  while (select.firstChild) {
    select.removeChild(select.firstChild);
  }

  // The collapsed select always shows "Tags" so it never changes width and
  // shifts surrounding cards; status messages only appear inside the
  // dropdown as a disabled option.
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Tags';
  placeholder.disabled = true;
  placeholder.selected = true;
  select.appendChild(placeholder);

  if (!tags || !tags.length) {
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = emptyMessage;
    empty.disabled = true;
    select.appendChild(empty);
    select.disabled = true;
    return;
  }

  tags.forEach(tag => {
    const opt = document.createElement('option');
    const value = typeof tag === 'string' ? tag : tag.query;
    const label = typeof tag === 'string' ? tag : tag.label || tag.query || tag;
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  });

  select.disabled = false;
}

function createTagButton() {
  const wrapper = document.createElement('div');
  wrapper.className = 'scryfall-tag-wrapper';
  wrapper.style.position = 'relative';
  wrapper.style.overflow = 'visible';

  const select = createSelect();
  select.title = 'Loading Scryfall tags...';
  wrapper.appendChild(select);

  return wrapper;
}

const TAG_REFRESH_DELAY_MS = 4000;
const MAX_TAG_REFRESH_RETRIES = 10;

function scheduleTagRetry(cardName, card, selectEl, retryCount = 1) {
  if (!card || !card.isConnected) {
    debugLog('scheduleTagRetry aborted: card not connected', { cardName, retryCount });
    return;
  }
  if (retryCount > MAX_TAG_REFRESH_RETRIES) {
    debugLog('scheduleTagRetry stopped: max retries reached', { cardName, retryCount });
    if (selectEl) {
      populateTagSelect(selectEl, [], 'No tagger tags available');
      selectEl.title = 'Tagger lookup timed out';
    }
    dispatchTaggerEvent('scryfall-tags-error', { error: 'Tagger cache not ready after retries' });
    return;
  }

  debugLog('scheduleTagRetry', { cardName, retryCount });
  setTimeout(() => {
    if (!card || !card.isConnected) {
      debugLog('retry aborted: card detached', { cardName, retryCount });
      return;
    }
    loadScryfallTags(cardName, card, selectEl, retryCount + 1);
  }, TAG_REFRESH_DELAY_MS);
}

function buildTagList(card) {
  const tags = [];

  // Prefer Scryfall-provided keyword tags (e.g., Flying, Haste)
  if (Array.isArray(card.keywords) && card.keywords.length) {
    card.keywords.forEach(keyword => {
      tags.push({
        label: keyword,
        query: `oracle:"${escapeSearchValue(keyword)}"`
      });
    });
  }

  // If no explicit keywords, fall back to short oracle text snippet
  if (!tags.length && card.oracle_text) {
    const shortText = card.oracle_text.replace(/\s+/g, ' ').trim();
    const snippet = shortText.length > 120 ? `${shortText.slice(0, 117).trim()}...` : shortText;
    tags.push({
      label: 'oracle text',
      query: `oracle:"${escapeSearchValue(snippet)}"`
    });
  }

  return tags;
}

async function requestOracleTags(oracleId) {
  debugLog('requestOracleTags start', { oracleId });

  if (!extensionRuntime || !extensionRuntime.runtime || !extensionRuntime.runtime.sendMessage) {
    debugLog('requestOracleTags missing runtime', { extensionRuntime });
    return { tags: [], source: 'none', error: 'runtime unavailable' };
  }

  try {
    return await new Promise((resolve, reject) => {
      extensionRuntime.runtime.sendMessage({ type: 'getOracleTags', oracle_id: oracleId }, response => {
        if (extensionRuntime.runtime.lastError) {
          debugLog('requestOracleTags runtime.lastError', { error: extensionRuntime.runtime.lastError.message });
          reject(extensionRuntime.runtime.lastError);
          return;
        }
        debugLog('requestOracleTags response', response);
        resolve(response);
      });
    });
  } catch (error) {
    debugLog('requestOracleTags catch', { error: error.message });
    console.warn('Scryfall Tagger content script: message error', error);
    return { tags: [], source: 'none', error: error.message };
  }
}

// ---- Deck auto-tagger ----
// Applies Moxfield's own custom deck tags (not the Scryfall dropdown above)
// to untagged cards, by inferring which tag fits best from cards that are
// already tagged.
//
// Moxfield has no public API for reading/writing tags, and its card grid
// doesn't render tags as plain DOM pills we can just scrape. The mechanism
// below is reverse-engineered from natefinch/moxtags
// (https://github.com/natefinch/moxtags), which found that Shift+Click on a
// card opens Moxfield's native "Change Tags" dialog: a role="dialog" headed
// "Change Tags for {name}" containing a single text input holding a
// comma-separated list of tags, each prefixed `#` (deck-scoped) or `#!`
// (account-global). moxtags only fills that input for a dialog the user
// already opened by hand and leaves saving to them - it never opens the
// dialog or submits it itself. To drive this unattended across every
// untagged card, this code also simulates the Shift+Click that opens the
// dialog and looks for Moxfield's own save button to click afterward; both
// of those steps are our own best guess and unverified against moxtags.

async function getCardOracleTags(cardName) {
  try {
    const response = await fetch(`${SCRYFALL_API}${encodeURIComponent(cardName)}`);
    if (!response.ok) return [];
    const cardData = await response.json();
    if (!cardData.oracle_id) return [];
    const result = await requestOracleTags(cardData.oracle_id);
    return Array.isArray(result.tags) ? result.tags : [];
  } catch (error) {
    debugLog('getCardOracleTags error', { cardName, error: error.message });
    return [];
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(conditionFn, timeoutMs, intervalMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = conditionFn();
    if (value) return value;
    await wait(intervalMs);
  }
  return null;
}

function isChangeTagsDialog(el) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
  const isDialog = el.tagName?.toLowerCase() === 'dialog' || el.getAttribute?.('role') === 'dialog';
  if (!isDialog) return false;
  const text = el.textContent || '';
  return text.includes('Change Tags for') && text.includes('Custom Tags');
}

function findOpenChangeTagsDialog() {
  const candidates = document.querySelectorAll('dialog, [role="dialog"]');
  for (const el of candidates) {
    if (isChangeTagsDialog(el)) return el;
  }
  return null;
}

function findCardNameElement(card) {
  for (const selector of NAME_SELECTORS) {
    const el = card.querySelector(selector);
    if (el && el.textContent.trim()) return el;
  }
  return null;
}

// Speculative: assumes Shift+Click anywhere on the card's name element opens
// the same "Change Tags" dialog a real user gets from shift-clicking a card.
function shiftClick(el) {
  const opts = { bubbles: true, cancelable: true, shiftKey: true, view: window };
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.dispatchEvent(new MouseEvent('click', opts));
}

async function openChangeTagsDialog(card) {
  const target = findCardNameElement(card) || card;
  shiftClick(target);
  return waitFor(() => findOpenChangeTagsDialog(), 3000);
}

function findDialogTagsInput(dialog) {
  return dialog.querySelector('input[type="search"], input[type="text"], input');
}

// Speculative: moxtags never submits the dialog, so this label match for a
// save/update/apply button is our own guess, not something confirmed there.
function findDialogSaveButton(dialog) {
  return Array.from(dialog.querySelectorAll('button')).find(b => /^(save|update|apply)\b/i.test(b.textContent.trim())) || null;
}

function findDialogCancelButton(dialog) {
  return (
    Array.from(dialog.querySelectorAll('button')).find(b => /^(cancel|close)\b/i.test(b.textContent.trim())) ||
    dialog.querySelector('button[aria-label*="close" i]') ||
    null
  );
}

function parseDialogTags(input) {
  return input.value
    .split(',')
    .map(t => t.trim())
    .filter(Boolean)
    .map(t => t.replace(/^#!?/, ''));
}

// Mirrors moxtags' addTagToCustomInput: title-cases the tag, prefixes it
// (# for deck-scoped, #! for account-global), and appends it to the
// existing comma-separated list unless already present (case-insensitive).
function appendDialogTag(input, tagName, prefix = '#') {
  const display = tagName.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const hashTag = `${prefix}${display}`;
  const currentVal = input.value.trim();
  const existing = currentVal
    .split(',')
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  if (existing.includes(hashTag.toLowerCase())) return false;

  const newVal = currentVal ? `${currentVal}, ${hashTag}` : hashTag;
  setNativeInputValue(input, newVal);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

async function closeDialog(dialog, { save }) {
  const button = save ? findDialogSaveButton(dialog) : findDialogCancelButton(dialog);
  if (button) {
    button.click();
  } else {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })
    );
  }
  await waitFor(() => !findOpenChangeTagsDialog(), 3000);
}

async function readCardTagsViaDialog(card) {
  const dialog = await openChangeTagsDialog(card);
  if (!dialog) return { ok: false, reason: 'no-dialog' };

  const input = findDialogTagsInput(dialog);
  if (!input) {
    await closeDialog(dialog, { save: false });
    return { ok: false, reason: 'no-input' };
  }

  const tags = parseDialogTags(input);
  await closeDialog(dialog, { save: false });
  return { ok: true, tags };
}

async function applyMoxfieldTag(card, tagName) {
  const dialog = await openChangeTagsDialog(card);
  if (!dialog) {
    debugLog('applyMoxfieldTag: dialog did not open', { tagName });
    return { ok: false, reason: 'no-dialog' };
  }

  const input = findDialogTagsInput(dialog);
  if (!input) {
    debugLog('applyMoxfieldTag: no tags input in dialog', { tagName });
    await closeDialog(dialog, { save: false });
    return { ok: false, reason: 'no-input' };
  }

  appendDialogTag(input, tagName);
  await closeDialog(dialog, { save: true });
  return { ok: true };
}

// Builds, per existing Moxfield tag, a frequency count of the Scryfall
// oracle tags seen on cards already carrying that tag - e.g. if most cards
// tagged "Removal" also carry the oracle tag "removal", that pairing scores
// high for future matches.
async function buildTagSignatures(taggedCards) {
  const signatures = new Map();

  for (const { name, moxfieldTags } of taggedCards) {
    const oracleTags = await getCardOracleTags(name);
    if (!oracleTags.length) continue;
    moxfieldTags.forEach(tag => {
      if (!signatures.has(tag)) signatures.set(tag, new Map());
      const counts = signatures.get(tag);
      oracleTags.forEach(oracleTag => counts.set(oracleTag, (counts.get(oracleTag) || 0) + 1));
    });
  }

  return signatures;
}

function pickBestTag(oracleTags, signatures) {
  let best = null;
  let bestScore = 0;
  signatures.forEach((counts, moxfieldTag) => {
    const score = oracleTags.reduce((sum, oracleTag) => sum + (counts.get(oracleTag) || 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = moxfieldTag;
    }
  });
  return best;
}

async function autoTagDeck() {
  const cards = new Set();
  CARD_SELECTORS.forEach(selector => {
    document.querySelectorAll(selector).forEach(card => cards.add(card));
  });

  const cardEntries = Array.from(cards)
    .map(card => ({ card, name: findCardName(card) }))
    .filter(entry => entry.name);

  debugLog('autoTagDeck: opening each card\'s tag dialog to read current state', { count: cardEntries.length });

  // Moxfield doesn't expose tags as plain DOM pills, so the only way to
  // learn a card's current tags is to open its "Change Tags" dialog and
  // read the input - once per card, before writing anything.
  const tagged = [];
  const untagged = [];
  for (const entry of cardEntries) {
    const result = await readCardTagsViaDialog(entry.card);
    if (!result.ok) {
      debugLog('autoTagDeck: could not read tags for card', { name: entry.name, reason: result.reason });
      continue;
    }
    if (result.tags.length) {
      tagged.push({ ...entry, moxfieldTags: result.tags });
    } else {
      untagged.push(entry);
    }
  }

  debugLog('autoTagDeck scan', { taggedCount: tagged.length, untaggedCount: untagged.length });

  if (!tagged.length) {
    return { ok: false, error: 'No cards with existing tags found in this deck - need at least one tagged card to learn from.' };
  }
  if (!untagged.length) {
    return { ok: true, taggedCount: 0, skippedCount: 0, total: 0, message: 'No untagged cards found.' };
  }

  const signatures = await buildTagSignatures(tagged);

  let taggedCount = 0;
  let skippedCount = 0;
  const details = [];

  for (const { card, name } of untagged) {
    const oracleTags = await getCardOracleTags(name);
    const bestTag = oracleTags.length ? pickBestTag(oracleTags, signatures) : null;

    if (!bestTag) {
      skippedCount += 1;
      details.push({ name, status: 'skipped', reason: 'no matching signature' });
      continue;
    }

    const result = await applyMoxfieldTag(card, bestTag);
    if (result.ok) {
      taggedCount += 1;
      details.push({ name, status: 'tagged', tag: bestTag });
    } else {
      skippedCount += 1;
      details.push({ name, status: 'failed', tag: bestTag, reason: result.reason });
    }
  }

  debugLog('autoTagDeck done', { taggedCount, skippedCount, details });
  return { ok: true, taggedCount, skippedCount, total: untagged.length, details };
}

if (extensionRuntime && extensionRuntime.runtime && extensionRuntime.runtime.onMessage) {
  extensionRuntime.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'autoTagDeck') {
      autoTagDeck()
        .then(sendResponse)
        .catch(error => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    return undefined;
  });
}

async function loadScryfallTags(cardName, card, selectEl, retryCount = 1) {
  if (!card) return;
  if (selectEl) {
    populateTagSelect(selectEl, [], 'Loading tags...');
    selectEl.title = 'Loading tags...';
    selectEl.classList.remove('scryfall-tag-button-error');
  }

  try {
    debugLog('fetch card start', { cardName });
    const response = await fetch(`${SCRYFALL_API}${encodeURIComponent(cardName)}`);
    debugLog('fetch card response', { status: response.status });
    if (!response.ok) {
      if (selectEl) {
        populateTagSelect(selectEl, [], response.status === 404 ? 'No Scryfall match' : 'Scryfall lookup failed');
        selectEl.title = response.status === 404 ? 'No Scryfall match' : 'Scryfall lookup failed';
      }
      dispatchTaggerEvent('scryfall-tags-error', { error: `Card fetch failed: ${response.status}` });
      return;
    }

    const cardData = await response.json();
    debugLog('card data', { oracle_id: cardData.oracle_id, name: cardData.name, keywords: cardData.keywords });
    let dropdownTags = [];

    if (cardData.oracle_id) {
      const result = await requestOracleTags(cardData.oracle_id);
      if (result.error) {
        if (selectEl) {
          populateTagSelect(selectEl, [], 'No tagger response');
          selectEl.title = 'No tagger response';
        }
        dispatchTaggerEvent('scryfall-tags-debug', { message: 'tagger response error', detail: result });
      }
      if (Array.isArray(result.tags) && result.tags.length) {
        dropdownTags = result.tags.map(tag => ({ label: tag, query: `otag:"${escapeSearchValue(tag)}"` }));
      } else if (result.refreshing) {
        if (selectEl) {
          populateTagSelect(selectEl, [], 'Scraping tags...');
          selectEl.title = 'Scraping tag data, please wait';
        }
        dispatchTaggerEvent('scryfall-tags-progress', {
          status: 'refreshing',
          progress: result.progress || { bytes_processed: 0, total_bytes: 0, percent: 0 }
        });
        scheduleTagRetry(cardName, card, selectEl, retryCount);
        return;
      } else {
        if (selectEl) {
          populateTagSelect(selectEl, [], 'No oracle tags found');
          selectEl.title = 'No oracle tags found';
        }
        dispatchTaggerEvent('scryfall-tags-loaded', {
          status: 'none',
          tags: [],
          source: 'none'
        });
        return;
      }
    } else {
      if (selectEl) {
        populateTagSelect(selectEl, [], 'No card oracle_id');
        selectEl.title = 'No card oracle_id';
      }
      dispatchTaggerEvent('scryfall-tags-loaded', {
        status: 'none',
        tags: [],
        source: 'none'
      });
      return;
    }

    if (selectEl) {
      populateTagSelect(selectEl, dropdownTags);
      selectEl.title = dropdownTags.length
        ? 'Choose an oracle tag to search (toggle "open in new tab" in the extension popup)'
        : 'No oracle tags available';
    }
    dispatchTaggerEvent('scryfall-tags-loaded', {
      status: dropdownTags.length ? 'loaded' : 'fallback',
      tags: dropdownTags,
      source: dropdownTags.length ? 'tagger' : 'none'
    });
  } catch (error) {
    if (selectEl) {
      populateTagSelect(selectEl, [], 'Scryfall lookup failed');
      selectEl.title = 'Scryfall lookup failed';
      selectEl.classList.add('scryfall-tag-button-error');
    }
    dispatchTaggerEvent('scryfall-tags-error', { error: error.message });
    debugLog('loadScryfallTags error', { error: error.message });
    console.warn('Moxfield Scryfall Tags:', error);
  }
}

function attachTagButton(card) {
  if (card.hasAttribute(INJECTED_FLAG)) {
    return;
  }

  const cardName = findCardName(card);
  if (!cardName) {
    debugLog('attachTagButton skipped, no card name found', { card });
    return;
  }

  debugLog('attachTagButton card identified', { cardName, card });
  const container = findActionContainer(card);
  if (!container) {
    return;
  }

  const wrapper = createTagButton();
  if (container === card) {
    card.appendChild(wrapper);
  } else {
    container.appendChild(wrapper);
  }

  card.setAttribute(INJECTED_FLAG, 'true');
  const selectEl = wrapper.querySelector('.scryfall-tag-select');
  loadScryfallTags(cardName, card, selectEl);
}

function scanCards() {
  const cards = new Set();
  CARD_SELECTORS.forEach(selector => {
    document.querySelectorAll(selector).forEach(card => cards.add(card));
  });
  const cardArray = Array.from(cards);
  debugLog('scanCards found candidates', { count: cardArray.length });
  cardArray.forEach(card => {
    const cardName = findCardName(card);
    if (cardName) {
      debugLog('scanCards attaching tag button', { cardName, card });
    } else {
      debugLog('scanCards skipping card with no name', { card });
    }
    attachTagButton(card);
  });
}

function startObserver() {
  const observer = new MutationObserver(() => {
    scanCards();
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// Playtest card sizing via CSS `zoom` on each zone (confirmed working: the
// battlefield zone resized correctly). Duplicating Moxfield's own
// --card-height/--card-width variables per zone didn't visibly change
// anything, so whatever actually drives card size on the real page isn't a
// plain var() reference we can override that way - `zoom` sidesteps that by
// scaling the rendered box directly, regardless of how sizing works
// internally.
//
// The hand zone alone clipped: its cards are absolutely positioned inside a
// container that doesn't grow to fit the zoomed-up content, so enlarged
// cards got cut off at the container's original bounds. We fix that by
// forcing `overflow: visible` up a few ancestor levels from .hand while it's
// scaled away from 100%, restoring whatever the original overflow value was
// when it goes back to 100%.
const OVERFLOW_OVERRIDE_LEVELS = 4;
const OVERFLOW_MARKER = 'data-scryfall-tagger-overflow';

function setOverflowVisible(el, enable) {
  if (!el || !el.style) return;
  if (enable) {
    if (el.getAttribute(OVERFLOW_MARKER) === null) {
      el.setAttribute(OVERFLOW_MARKER, el.style.overflow || ' empty');
    }
    el.style.overflow = 'visible';
  } else {
    const original = el.getAttribute(OVERFLOW_MARKER);
    if (original === null) return;
    el.style.overflow = original === ' empty' ? '' : original;
    el.removeAttribute(OVERFLOW_MARKER);
  }
}

// Confirmed via measurement: zooming .hand doesn't make its parent row
// reflow to fit (parent height stayed identical at 100% and 150% zoom) -
// that's a known CSS `zoom` limitation, not a bug in the selector. So the
// parent's height is grown explicitly here, proportional to the same scale
// factor, using its true pre-scale height as a stored baseline.
const PARENT_HEIGHT_MARKER = 'data-scryfall-tagger-parent-height';

function growParentToFit(zoneEl, scalePercent) {
  const parent = zoneEl.parentElement;
  if (!parent) return;

  const isDefault = scalePercent === 100;
  const storedBaseline = parent.getAttribute(PARENT_HEIGHT_MARKER);
  let baseline = storedBaseline === null ? null : parseFloat(storedBaseline);

  if (baseline === null) {
    if (isDefault) return;
    baseline = parent.getBoundingClientRect().height;
    parent.setAttribute(PARENT_HEIGHT_MARKER, String(baseline));
  }

  if (isDefault) {
    parent.style.height = '';
    parent.removeAttribute(PARENT_HEIGHT_MARKER);
    return;
  }

  parent.style.height = `${baseline * (scalePercent / 100)}px`;
}

// The hand fans cards out with hardcoded `left: Npx` offsets between them.
// Zoom scales those offsets right along with the cards, so a bigger hand
// needs more total width than its zone was ever allotted - which is what
// was bleeding into the library column. This packs cards tighter (smaller
// gaps, more overlap) whenever the natural spacing would overflow the
// hand's own (zoom-unaffected) width, so the fan stays within its own zone.
const NATURAL_LEFT_MARKER = 'data-scryfall-tagger-natural-left';

function getHandCardElements(hand) {
  const holder = Array.from(hand.children).find(child => !child.classList.contains('dropdown'));
  if (!holder) return [];
  return Array.from(holder.children).filter(el => el.style.position === 'absolute');
}

function repositionHandCards(hand, scalePercent) {
  const cardEls = getHandCardElements(hand);
  if (cardEls.length < 2) return;

  // Cache each card's original left offset the first time we see it (new
  // cards drawn later get their own fresh natural value the first time
  // they're encountered), so repeated calls compute from the true baseline
  // instead of compounding off our own previous override.
  cardEls.forEach(el => {
    if (el.getAttribute(NATURAL_LEFT_MARKER) === null) {
      el.setAttribute(NATURAL_LEFT_MARKER, el.style.left || '0px');
    }
  });
  const naturalLefts = cardEls.map(el => parseFloat(el.getAttribute(NATURAL_LEFT_MARKER)) || 0);

  if (scalePercent === 100) {
    cardEls.forEach((el, i) => {
      el.style.left = `${naturalLefts[i]}px`;
    });
    return;
  }

  const naturalStep = naturalLefts[1] - naturalLefts[0];
  if (naturalStep <= 0) return;

  // `left` values are interpreted in .hand's own (pre-zoom) logical space,
  // but .hand's box and card sizes are measured in physical/on-screen
  // pixels, so convert between the two using the current zoom factor.
  const zoomFactor = scalePercent / 100;
  const availableWidth = hand.getBoundingClientRect().width;
  const cardWidth = cardEls[0].getBoundingClientRect().width;
  if (!availableWidth || !cardWidth) return;

  const naturalStepPhysical = naturalStep * zoomFactor;
  const maxStepPhysical = (availableWidth - cardWidth) / (cardEls.length - 1);
  const stepPhysical = Math.min(naturalStepPhysical, Math.max(maxStepPhysical, 0));
  const stepLogical = stepPhysical / zoomFactor;

  cardEls.forEach((el, i) => {
    el.style.left = `${stepLogical * i}px`;
  });
}

function applyScaleToZone(selector, scalePercent, { fixOverflowClipping = false, growParent = false, repositionCards = false } = {}) {
  const zoneEl = document.querySelector(selector);
  if (!zoneEl) {
    debugLog('applyScaleToZone: no element found', { selector, scalePercent });
    return;
  }

  const isDefault = scalePercent === 100;
  zoneEl.style.zoom = isDefault ? '' : `${scalePercent}%`;
  debugLog('applyScaleToZone applied', { selector, scalePercent, zoomNow: zoneEl.style.zoom });

  if (fixOverflowClipping) {
    let el = zoneEl;
    for (let i = 0; i < OVERFLOW_OVERRIDE_LEVELS && el; i += 1) {
      setOverflowVisible(el, !isDefault);
      el = el.parentElement;
    }
  }

  if (growParent) {
    growParentToFit(zoneEl, scalePercent);
  }

  if (repositionCards) {
    repositionHandCards(zoneEl, scalePercent);
  }
}

function applyPlaytestScaling() {
  debugLog('applyPlaytestScaling running', { playtest: settings.playtest });
  applyScaleToZone('.hand', settings.playtest.handScale, { fixOverflowClipping: true, growParent: true, repositionCards: true });
  applyScaleToZone('.battlefield', settings.playtest.battlefieldScale);
}

let playtestScalingScheduled = false;
function schedulePlaytestScaling() {
  if (playtestScalingScheduled) return;
  playtestScalingScheduled = true;
  requestAnimationFrame(() => {
    playtestScalingScheduled = false;
    applyPlaytestScaling();
  });
}

function startPlaytestObserver() {
  // No page-type check needed: applyPlaytestScaling() is a cheap no-op
  // (two querySelector calls) whenever .hand/.battlefield aren't present,
  // and the SPA may not have rendered the playtest zones yet at document_idle.
  const observer = new MutationObserver(() => schedulePlaytestScaling());
  observer.observe(document.body, { childList: true, subtree: true });
}

loadSettings();
scanCards();
startObserver();
applyPlaytestScaling();
startPlaytestObserver();
