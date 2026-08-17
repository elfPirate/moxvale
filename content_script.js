const SCRYFALL_API = 'https://api.scryfall.com/cards/named?fuzzy=';
const SCRYFALL_CARD_BY_ID_API = 'https://api.scryfall.com/cards/';
const MOXFIELD_DECK_API = 'https://api2.moxfield.com/v3/decks/all/';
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
  playtest: { handScale: 100, battlefieldScale: 100 },
  customFormats: { formats: [], activeFormatId: null }
};

let settings = DEFAULT_SETTINGS;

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

function loadSettings() {
  if (!browserApi?.storage?.local) return;
  browserApi.storage.local.get(SETTINGS_STORAGE_KEY, result => {
    settings = mergeSettings(result?.[SETTINGS_STORAGE_KEY]);
    applyPlaytestScaling();
    formatRuleIndexCache.clear();
    scanCards();
  });
}

if (browserApi?.storage?.onChanged) {
  browserApi.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_STORAGE_KEY]) return;
    settings = mergeSettings(changes[SETTINGS_STORAGE_KEY].newValue);
    applyPlaytestScaling();
    formatRuleIndexCache.clear();
    scanCards();
  });
}

function escapeSearchValue(value) {
  return value.replace(/"/g, '\\"');
}

function dispatchTaggerEvent(eventName, detail) {
  window.dispatchEvent(new CustomEvent(eventName, { detail }));
}

// Console output is opt-in only (run `window.__moxvaleDebug = true` in
// devtools) - scanCards/applyPlaytestScaling re-run on every DOM mutation,
// so logging by default flooded the page console during normal browsing.
// The CustomEvent still always fires for test-page.html's listeners.
function debugLog(message, data = null) {
  if (window.__moxvaleDebug) {
    console.log('ScryfallTagger', message, data);
  }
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

// Resolves a card name to its oracle_id purely from the locally cached
// name index (background.js's cardNameIndex store, populated from Scryfall's
// oracle_cards bulk data) - no live Scryfall API call. Returns null if the
// name isn't in the cache yet (e.g. a very recently released card before the
// next daily refresh), letting callers fall back to a live lookup.
async function requestCardOracleId(cardName) {
  if (!extensionRuntime || !extensionRuntime.runtime || !extensionRuntime.runtime.sendMessage) {
    return null;
  }
  try {
    const response = await new Promise((resolve, reject) => {
      extensionRuntime.runtime.sendMessage({ type: 'getCardOracleId', name: cardName.toLowerCase() }, res => {
        if (extensionRuntime.runtime.lastError) {
          reject(extensionRuntime.runtime.lastError);
          return;
        }
        resolve(res);
      });
    });
    return response?.oracle_id || null;
  } catch (error) {
    debugLog('requestCardOracleId error', { cardName, error: error.message });
    return null;
  }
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
// Applies Moxfield's own custom deck tags to untagged cards, by inferring
// which tag fits best from cards that are already tagged.
//
// Moxfield has no public API for reading/writing tags, but the deck's Bulk
// Edit view (https://moxfield.com/decks/{id}/edit) renders a
// <textarea id="board"> holding the whole decklist as plain text, one card
// per line (e.g. "1 Carpet of Flowers (WHO) 229 #ramp"), with any existing
// custom tags already inlined as trailing #tag tokens - confirmed by
// inspecting a real deck's edit page. That lets both reading current tags
// and writing new ones happen through a single textarea edit + Save, in the
// same tab, instead of opening a dialog per card.

// Moxfield's own deck API (the same endpoint the site itself calls to render
// the page) gives an authoritative card list with each card's exact
// scryfall_id - confirmed by inspection to NOT include Moxfield's custom
// tags anywhere in the response (that's why tags are read from the Bulk
// Edit textarea instead), but it lets card identification skip the fuzzy
// name-based Scryfall search (which can mismatch on split cards, accented
// names, etc.) in favor of an exact ID lookup.
function getDeckPublicIdFromUrl() {
  const match = location.pathname.match(/\/decks\/([^/]+)/);
  return match ? match[1] : null;
}

const DECK_BOARD_KEYS = [
  'mainboard', 'commanders', 'companions', 'signatureSpells',
  'attractions', 'stickers', 'contraptions', 'planes', 'schemes'
];

let deckDataCache = null;
let deckDataCachePromise = null;

async function fetchDeckData() {
  const publicId = getDeckPublicIdFromUrl();
  if (!publicId) return null;
  if (deckDataCache && deckDataCache.publicId === publicId) return deckDataCache.data;
  if (deckDataCachePromise) return deckDataCachePromise;

  deckDataCachePromise = (async () => {
    try {
      const response = await fetch(`${MOXFIELD_DECK_API}${publicId}`, { credentials: 'include' });
      if (!response.ok) {
        debugLog('fetchDeckData failed', { status: response.status });
        return null;
      }
      const data = await response.json();
      deckDataCache = { publicId, data };
      return data;
    } catch (error) {
      debugLog('fetchDeckData error', { error: error.message });
      return null;
    } finally {
      deckDataCachePromise = null;
    }
  })();

  return deckDataCachePromise;
}

// Maps card name (lowercased) -> { scryfallId, oracleId }, built once per
// deck fetch. Moxfield's deck API sometimes already includes oracle_id
// directly on the card, which (when present) skips both the local name-index
// lookup and any live Scryfall call entirely.
function buildScryfallIdMap(deckData) {
  const map = new Map();
  if (!deckData || !deckData.boards) return map;

  DECK_BOARD_KEYS.forEach(boardKey => {
    const cards = deckData.boards[boardKey]?.cards;
    if (!cards) return;
    Object.values(cards).forEach(entry => {
      const name = entry?.card?.name;
      const scryfallId = entry?.card?.scryfall_id;
      const oracleId = entry?.card?.oracle_id;
      if (name && (scryfallId || oracleId)) {
        map.set(name.toLowerCase(), { scryfallId, oracleId });
      }
    });
  });

  return map;
}

// ---- Custom formats ----
// A "custom format" is a house-rule set (deck size, singleton, points
// budget, banned/restricted/points card lists, and optionally a raw
// Scryfall/Moxfield query defining the legal card pool) the user pastes in
// via the popup's Custom Formats screen (see popup.js's parseFormatText for
// the text syntax) and stores in settings.customFormats. At most one is
// "active" at a time. While a format is active:
//   1. Cards that are explicitly banned are hidden from Moxfield's own
//      search-result UI entirely (not just flagged), via
//      applyCustomFormatToCard()/isWithinSearchContext(), and
//   2. Banned cards shown elsewhere (e.g. already in a decklist) get our own
//      `moxvale-format-violation` class added to their card tile (styled in
//      styles.css with a red outline/overlay). An earlier version of this
//      reused Moxfield's own `img-card-visual-violation` class instead, on
//      the theory that its already-loaded stylesheet would render the exact
//      native treatment - confirmed live that the class name matches a real
//      banned card, but in practice it produced no visible styling at all
//      (the matching/banned logic ran correctly; only the visual was
//      missing), so that class is evidently insufficient on its own -
//      Moxfield's real rendering must depend on additional state (a
//      build-specific companion class, inline style, or JS-rendered overlay)
//      this extension can't reproduce by adding one class name. Back to a
//      self-contained treatment we fully control.
//   3. The format's "Legal Pool" query, plus a `-!"Card Name"` exclusion
//      term for every entry in its Banned list, gets merged into Moxfield's
//      own "Default Scryfall Query (Deck Building)" account setting
//      (`#customScryfallDeckQuery`) whenever that field is on the page -
//      see syncFormatDefaultQuery(). Moxfield already applies that field's
//      value as the baseline filter on every deckbuilder search, so this
//      makes the pool/ban restrictions apply everywhere the user searches
//      for cards to add, without this extension reimplementing Scryfall's
//      query syntax or re-querying Scryfall per card. The user's own
//      original text in that field is preserved and restored if the format
//      is later deactivated or its rules change.
// (1)/(2) are per-card-name lookups, so this reuses findCardName/scanCards
// rather than needing its own DOM traversal.

const CUSTOM_FORMAT_VIOLATION_CLASS = 'moxvale-format-violation';
const CUSTOM_FORMAT_HIDDEN_FLAG = 'data-moxvale-format-hidden';
const FORMAT_QUERY_PREFIX_FLAG = 'data-moxvale-format-query-prefix';

const BASIC_LAND_NAMES = new Set([
  'plains', 'island', 'swamp', 'mountain', 'forest', 'wastes',
  'snow-covered plains', 'snow-covered island', 'snow-covered swamp',
  'snow-covered mountain', 'snow-covered forest'
]);

function isBasicLand(name) {
  return BASIC_LAND_NAMES.has(name.toLowerCase());
}

function getActiveCustomFormat() {
  const cf = settings.customFormats;
  if (!cf || !cf.activeFormatId) return null;
  return (cf.formats || []).find(f => f.id === cf.activeFormatId) || null;
}

// name (lowercased) -> { banned, maxCopies, points }
function buildFormatRuleIndex(format) {
  const rules = new Map();

  (format.banned || []).forEach(name => {
    rules.set(name.toLowerCase(), { banned: true, maxCopies: 0, points: 0 });
  });

  (format.restricted || []).forEach(({ name, maxCopies }) => {
    const key = name.toLowerCase();
    const existing = rules.get(key) || {};
    rules.set(key, { ...existing, maxCopies, banned: existing.banned || maxCopies === 0 });
  });

  (format.points || []).forEach(({ name, points }) => {
    const key = name.toLowerCase();
    const existing = rules.get(key) || {};
    rules.set(key, { ...existing, points });
  });

  return rules;
}

// Rebuilding the index is cheap but pointless on every scanCards() pass
// (which fires on every DOM mutation) - cached per format id and cleared
// whenever settings reload, since a stored format's contents may have
// changed under the same id.
const formatRuleIndexCache = new Map();
function formatRuleIndex(format) {
  let rules = formatRuleIndexCache.get(format.id);
  if (!rules) {
    rules = buildFormatRuleIndex(format);
    formatRuleIndexCache.set(format.id, rules);
  }
  return rules;
}

function getCardFormatStatus(format, cardName) {
  const rules = formatRuleIndex(format);
  const rule = rules.get(cardName.toLowerCase());

  if (rule && (rule.banned || rule.maxCopies === 0)) {
    return { banned: true, maxCopies: rule.maxCopies, points: rule.points || 0 };
  }
  return { banned: false, maxCopies: rule?.maxCopies ?? null, points: rule?.points || 0 };
}

// Best-effort: Moxfield doesn't expose a documented "is this a search
// results view" hook, so this guesses from nearby class/attribute names the
// same way CARD_SELECTORS/NAME_SELECTORS already do elsewhere in this file.
function isWithinSearchContext(card) {
  return !!card.closest(
    '[class*="search" i], [class*="autocomplete" i], [class*="typeahead" i], [data-testid*="search" i]'
  );
}

function clearCustomFormatFlagsOnCard(card) {
  if (card.getAttribute(CUSTOM_FORMAT_HIDDEN_FLAG) === '1') {
    card.style.display = '';
    card.removeAttribute(CUSTOM_FORMAT_HIDDEN_FLAG);
  }
  card.classList.remove(CUSTOM_FORMAT_VIOLATION_CLASS);
}

function applyCustomFormatToCard(card, cardName) {
  const format = getActiveCustomFormat();
  if (!format) {
    clearCustomFormatFlagsOnCard(card);
    return;
  }

  const status = getCardFormatStatus(format, cardName);
  debugLog('applyCustomFormatToCard status', { cardName, formatId: format.id, status });

  if (!status.banned) {
    clearCustomFormatFlagsOnCard(card);
    return;
  }

  if (isWithinSearchContext(card)) {
    card.style.display = 'none';
    card.setAttribute(CUSTOM_FORMAT_HIDDEN_FLAG, '1');
    debugLog('applyCustomFormatToCard hid card (search context)', { cardName });
    return;
  }

  card.style.display = '';
  card.removeAttribute(CUSTOM_FORMAT_HIDDEN_FLAG);
  if (!card.classList.contains(CUSTOM_FORMAT_VIOLATION_CLASS)) {
    card.classList.add(CUSTOM_FORMAT_VIOLATION_CLASS);
    debugLog('applyCustomFormatToCard added violation class', { cardName, classList: card.className });
  }
}

// Builds the text to merge into Moxfield's "Default Scryfall Query (Deck
// Building)" field: the format's raw Legal Pool query, plus one `-!"Name"`
// exact-name exclusion per Banned entry (Scryfall/Moxfield search syntax
// for "exclude this exact card"), space-joined. Empty string if the format
// has neither.
function buildFormatQueryPrefix(format) {
  if (!format) return '';
  const parts = [];
  if (format.legalPoolQuery) parts.push(format.legalPoolQuery.trim());
  (format.banned || []).forEach(name => {
    parts.push(`-!"${name.replace(/"/g, '\\"')}"`);
  });
  return parts.join(' ').trim();
}

// Moxfield's deckbuilder preferences page has a "Default Scryfall Query
// (Deck Building)" field (#customScryfallDeckQuery) that Moxfield itself
// then applies as the baseline filter on every deckbuilder card search - so
// merging the active format's Legal Pool query + banned-card exclusions
// into it makes those restrictions apply everywhere the user searches for
// cards to add. Only runs when that field is actually present on the page
// (i.e. the user has it open - scanCards() calls this on every pass so it
// picks the field up as soon as it appears), and only ever touches its own
// previously-injected prefix - tracked verbatim on the element via
// FORMAT_QUERY_PREFIX_FLAG - so the user's own custom query text is never
// clobbered and gets cleanly restored if the format is later deactivated or
// its rules change. Dispatches the same input/change events
// setSearchInputValue() uses elsewhere for React-controlled inputs, but
// deliberately does NOT call form.requestSubmit(): this field likely lives
// in a larger settings form, and auto-submitting the whole form just to
// persist this one field hasn't been verified safe.
function syncFormatDefaultQuery() {
  const input = document.getElementById('customScryfallDeckQuery');
  if (!input) return;

  const format = getActiveCustomFormat();
  const newPrefix = buildFormatQueryPrefix(format);
  const oldPrefix = input.getAttribute(FORMAT_QUERY_PREFIX_FLAG) || '';
  if (newPrefix === oldPrefix) return;

  let base = input.value;
  if (oldPrefix && base.startsWith(oldPrefix)) {
    base = base.slice(oldPrefix.length).trimStart();
  }

  const newValue = newPrefix ? (base ? `${newPrefix} ${base}` : newPrefix) : base;
  if (newValue !== input.value) {
    setNativeInputValue(input, newValue);
    input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  }

  if (newPrefix) {
    input.setAttribute(FORMAT_QUERY_PREFIX_FLAG, newPrefix);
  } else {
    input.removeAttribute(FORMAT_QUERY_PREFIX_FLAG);
  }
}

// Aggregate rule checks (deck size, singleton, points budget) need the
// whole decklist at once, unlike the per-card banned check above - reuses
// fetchDeckData()/DECK_BOARD_KEYS, the same authoritative source
// runBulkAutoTag() relies on. Legal Pool isn't checked here: it's enforced
// proactively (see syncFormatDefaultQuery() above) rather than by
// re-validating cards already in a saved deck, since there's no local copy
// of Scryfall's live pool results to check them against.
async function checkCustomFormatDeck() {
  const format = getActiveCustomFormat();
  if (!format) {
    return { ok: false, error: 'No active custom format selected in the extension popup.' };
  }

  const publicId = getDeckPublicIdFromUrl();
  if (!publicId) {
    return { ok: false, error: 'Not on a Moxfield deck page.' };
  }

  const deckData = await fetchDeckData();
  if (!deckData || !deckData.boards) {
    return { ok: false, error: "Could not read this deck's card data." };
  }

  const counted = new Map(); // name -> total quantity across counted boards
  let totalCards = 0;

  DECK_BOARD_KEYS.forEach(boardKey => {
    const cards = deckData.boards[boardKey]?.cards;
    if (!cards) return;
    Object.values(cards).forEach(entry => {
      const name = entry?.card?.name;
      const quantity = entry?.quantity || 0;
      if (!name || !quantity) return;

      if (boardKey === 'commanders') return; // commander(s) don't count toward deck size/points in most point-based formats
      totalCards += quantity;
      counted.set(name, (counted.get(name) || 0) + quantity);
    });
  });

  const bannedFound = [];
  const overCopyLimit = [];
  const pointsBreakdown = [];
  let pointsUsed = 0;

  counted.forEach((quantity, name) => {
    const status = getCardFormatStatus(format, name);

    if (status.banned) {
      bannedFound.push({ name, quantity });
      return;
    }

    const maxCopies = status.maxCopies ?? (format.singleton ? 1 : null);
    if (maxCopies != null && quantity > maxCopies && !isBasicLand(name)) {
      overCopyLimit.push({ name, quantity, maxCopies });
    }

    if (status.points) {
      const subtotal = status.points * quantity;
      pointsUsed += subtotal;
      pointsBreakdown.push({ name, quantity, points: status.points, subtotal });
    }
  });

  pointsBreakdown.sort((a, b) => b.subtotal - a.subtotal);

  const deckSizeOk =
    (format.deckSizeMin == null || totalCards >= format.deckSizeMin) &&
    (format.deckSizeMax == null || totalCards <= format.deckSizeMax);
  const pointsOk = format.pointsBudget == null || pointsUsed <= format.pointsBudget;

  return {
    ok: true,
    formatName: format.name,
    totalCards,
    deckSizeMin: format.deckSizeMin,
    deckSizeMax: format.deckSizeMax,
    deckSizeOk,
    singleton: format.singleton,
    bannedFound,
    overCopyLimit,
    pointsBudget: format.pointsBudget,
    pointsUsed,
    pointsOk,
    pointsBreakdown
  };
}

async function fetchScryfallCardById(scryfallId) {
  const response = await fetch(`${SCRYFALL_CARD_BY_ID_API}${scryfallId}`);
  if (!response.ok) return null;
  return response.json();
}

async function fetchScryfallCardByName(cardName) {
  const response = await fetch(`${SCRYFALL_API}${encodeURIComponent(cardName)}`);
  if (!response.ok) return null;
  return response.json();
}

// Returns { oracleId, tags } rather than just tags, so callers can tell
// "oracle_id never resolved" apart from "resolved fine, but the local
// community-tag database has nothing stored for it" - those need different
// fixes and look identical if you only see an empty tag list.
async function getCardOracleTags(cardName, scryfallIdMap = null) {
  try {
    const deckEntry = scryfallIdMap?.get(cardName.toLowerCase());

    let oracleId = deckEntry?.oracleId || null;

    if (!oracleId) {
      oracleId = await requestCardOracleId(cardName);
    }

    if (!oracleId) {
      // Local cache miss (name not in the downloaded oracle_cards index yet) -
      // fall back to a live Scryfall lookup so the card still gets tagged.
      const cardData = deckEntry?.scryfallId
        ? await fetchScryfallCardById(deckEntry.scryfallId)
        : await fetchScryfallCardByName(cardName);
      oracleId = cardData?.oracle_id || null;
    }

    if (!oracleId) return { oracleId: null, tags: [] };
    const result = await requestOracleTags(oracleId);
    return { oracleId, tags: Array.isArray(result.tags) ? result.tags : [] };
  } catch (error) {
    debugLog('getCardOracleTags error', { cardName, error: error.message });
    return { oracleId: null, tags: [] };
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

const BULK_TEXTAREA_SELECTOR = 'textarea#board';

function getDeckEditUrl(publicId) {
  return `${location.origin}/decks/${publicId}/edit`;
}

function isOnDeckEditPage(doc = document) {
  return /\/decks\/[^/]+\/edit\/?$/.test(doc.location.pathname);
}

// textarea may belong to the visible document or to a hidden same-origin
// iframe's document, each with its own HTMLTextAreaElement/window - the
// native setter has to come from whichever window actually owns the node.
function setNativeTextareaValue(textarea, value) {
  const win = textarea.ownerDocument.defaultView || window;
  const nativeSetter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')?.set;
  if (nativeSetter) {
    nativeSetter.call(textarea, value);
  } else {
    textarea.value = value;
  }
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

// Matches "<qty> <name> (<set>) <collector#>" followed by zero or more
// trailing "#tag" tokens (# for deck-scoped, #! for account-global tags, per
// Moxfield's own convention). Card names essentially never contain
// parentheses, so the first "(SETCODE)" after the name is a reliable split
// point between name and print/tag metadata.
const DECK_LINE_RE = /^(\d+)\s+(.+?)\s+\(([A-Za-z0-9]+)\)\s+(\S+)((?:\s+#\S+)*)\s*$/;

function parseDeckLine(line) {
  const match = line.match(DECK_LINE_RE);
  if (!match) return null;
  const [, quantity, name, setCode, collectorNumber, tagsBlob] = match;
  const tags = (tagsBlob.match(/#!?[^\s#]+/g) || []).map(t => t.replace(/^#!?/, ''));
  return { quantity, name, setCode, collectorNumber, tags };
}

function appendTagToLine(line, tagName) {
  const parsed = parseDeckLine(line);
  if (!parsed) return line;
  if (parsed.tags.some(t => t.toLowerCase() === tagName.toLowerCase())) return line;
  return `${line} #${tagName}`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function removeTagFromLine(line, tagName) {
  const parsed = parseDeckLine(line);
  if (!parsed) return line;
  const pattern = new RegExp(`\\s+#!?${escapeRegExp(tagName)}(?=\\s|$)`, 'i');
  return line.replace(pattern, '');
}

async function waitForBulkEditTextarea(doc = document, timeoutMs = 8000) {
  return waitFor(() => {
    const el = doc.querySelector(BULK_TEXTAREA_SELECTOR);
    return el && el.value.trim() ? el : null;
  }, timeoutMs, 150);
}

function findSaveContinueButton(doc = document) {
  const buttons = Array.from(doc.querySelectorAll('button'));
  return (
    buttons.find(b => /^save\s*&\s*continue editing$/i.test(b.textContent.trim())) ||
    buttons.find(b => /^save\b/i.test(b.textContent.trim())) ||
    null
  );
}

function showAutoTagToast(message) {
  const toast = document.createElement('div');
  toast.className = 'moxvale-autotag-toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 8000);
}

function normalizeTagWord(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[n];
}

// How close an oracle tag's wording is to a Moxfield deck tag's name, 0-1.
// Exact match (case/punctuation-insensitive) scores highest, substring
// containment ("spot-removal" vs "removal") scores next, otherwise falls
// back to normalized edit distance.
function nameSimilarity(oracleTag, moxfieldTag) {
  const a = normalizeTagWord(oracleTag);
  const b = normalizeTagWord(moxfieldTag);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  const distance = levenshteinDistance(a, b);
  return 1 - distance / Math.max(a.length, b.length);
}

// Picks a single representative oracle tag for a Moxfield deck tag from the
// oracle tags of the cards already carrying it. With one tagged card, every
// oracle tag on that card counts as "shared by all cards" so the winner is
// whichever reads closest to the deck tag's own name. With multiple tagged
// cards, first narrow to whichever oracle tag(s) are most common across
// them (the broadest shared tag), then break ties the same way.
function pickRepresentativeOracleTag(moxfieldTag, oracleTagLists) {
  if (!oracleTagLists.length) return null;

  let candidates;
  if (oracleTagLists.length === 1) {
    candidates = oracleTagLists[0];
  } else {
    const counts = new Map();
    oracleTagLists.forEach(oracleTags => {
      oracleTags.forEach(oracleTag => counts.set(oracleTag, (counts.get(oracleTag) || 0) + 1));
    });
    const maxCount = Math.max(...counts.values());
    candidates = Array.from(counts.entries())
      .filter(([, count]) => count === maxCount)
      .map(([oracleTag]) => oracleTag);
  }

  return candidates.reduce((best, candidate) => (
    best === null || nameSimilarity(candidate, moxfieldTag) > nameSimilarity(best, moxfieldTag) ? candidate : best
  ), null);
}

// Builds, per existing Moxfield tag, one representative Scryfall oracle tag
// learned from the cards already carrying that tag (see
// pickRepresentativeOracleTag for the selection rule).
async function buildTagSignatures(taggedLines, scryfallIdMap) {
  const oracleTagListsByTag = new Map();

  for (const { name, tags } of taggedLines) {
    const { tags: oracleTags } = await getCardOracleTags(name, scryfallIdMap);
    // Register every deck tag seen, even from a sample card with zero oracle
    // tags - otherwise that deck tag never enters `signatures` at all, and
    // the name-similarity fallback in pickMatchingTags never gets a chance
    // to run for it.
    tags.forEach(tag => {
      if (!oracleTagListsByTag.has(tag)) oracleTagListsByTag.set(tag, []);
      if (oracleTags.length) oracleTagListsByTag.get(tag).push(oracleTags);
    });
  }

  const signatures = new Map();
  oracleTagListsByTag.forEach((oracleTagLists, moxfieldTag) => {
    signatures.set(moxfieldTag, pickRepresentativeOracleTag(moxfieldTag, oracleTagLists));
  });

  return signatures;
}

// A card only needs to share the exact representative oracle tag for the
// fallback below to be skipped - see pickMatchingTags.
const NAME_MATCH_FALLBACK_THRESHOLD = 0.8;

// Every deck tag whose representative oracle tag appears on this card is a
// match - a card can legitimately earn more than one deck tag (e.g. both
// "Removal" and "Ramp"). Sorted by name-similarity score, best first. Keeps
// the matched oracle tag alongside each deck tag so callers (the "copy
// added oracle tags" debug button) can show which oracle tag drove the pick.
function pickMatchingTags(oracleTags, signatures) {
  const matches = [];
  signatures.forEach((representativeTag, moxfieldTag) => {
    if (representativeTag && oracleTags.includes(representativeTag)) {
      matches.push({ moxfieldTag, oracleTag: representativeTag, score: nameSimilarity(representativeTag, moxfieldTag) });
      return;
    }

    // Fallback for signatures learned from too few/too narrow sample cards
    // (e.g. a single "Tutor"-tagged card whose only oracle tag is something
    // specific like "land-tutor" locks the signature onto that exact
    // string, so a different card carrying "enchantment-tutor" would never
    // match on equality alone) or no signature at all (sample cards had zero
    // oracle tags). Instead, credit any card whose own oracle tag
    // independently reads as a strong match for the deck tag's name.
    let bestOracleTag = null;
    let bestScore = 0;
    oracleTags.forEach(oracleTag => {
      const score = nameSimilarity(oracleTag, moxfieldTag);
      if (score > bestScore) {
        bestScore = score;
        bestOracleTag = oracleTag;
      }
    });
    if (bestOracleTag && bestScore >= NAME_MATCH_FALLBACK_THRESHOLD) {
      matches.push({ moxfieldTag, oracleTag: bestOracleTag, score: bestScore });
    }
  });
  matches.sort((a, b) => b.score - a.score);
  return matches;
}

// Reads the bulk-edit textarea, learns tag signatures from already-tagged
// lines, appends the best-guess tag to each untagged line, then writes the
// textarea back and clicks Save - all within the deck's own edit page, no
// new tab and no per-card dialogs. `doc` is either the visible document (if
// we're already on the Bulk Edit page) or a hidden iframe's document.
async function runBulkAutoTag(doc = document) {
  const textarea = await waitForBulkEditTextarea(doc, 20000);
  if (!textarea) {
    const allTextareas = Array.from(doc.querySelectorAll('textarea'));
    const diagnostics = {
      docUrl: doc.location ? doc.location.href : null,
      docReadyState: doc.readyState,
      docTitle: doc.title,
      textareaCount: allTextareas.length,
      textareaIds: allTextareas.map(t => t.id || '(no id)'),
      bodyTextPreview: doc.body ? doc.body.textContent.trim().slice(0, 200) : null
    };
    debugLog('runBulkAutoTag: textarea not found', diagnostics);
    return {
      ok: false,
      error: `Could not find the decklist textarea on the Bulk Edit page (found ${allTextareas.length} textarea(s) at ${diagnostics.docUrl || 'unknown URL'}). Check the page console for a "runBulkAutoTag: textarea not found" log with more detail.`
    };
  }

  const deckData = await fetchDeckData();
  const scryfallIdMap = buildScryfallIdMap(deckData);

  const lines = textarea.value.split('\n');
  const parsedLines = lines.map(line => parseDeckLine(line));

  const tagged = parsedLines.filter(p => p && p.tags.length);
  const untaggedIndices = parsedLines
    .map((parsed, i) => ({ i, parsed }))
    .filter(entry => entry.parsed && !entry.parsed.tags.length);

  debugLog('runBulkAutoTag scan', { taggedCount: tagged.length, untaggedCount: untaggedIndices.length });

  if (!tagged.length) {
    return { ok: false, error: 'No cards with existing tags found in this deck - need at least one tagged card to learn from.' };
  }
  if (!untaggedIndices.length) {
    return { ok: true, taggedCount: 0, skippedCount: 0, total: 0, message: 'No untagged cards found.' };
  }

  const signatures = await buildTagSignatures(tagged, scryfallIdMap);

  let taggedCount = 0;
  let skippedCount = 0;
  const details = [];
  const newLines = lines.slice();

  for (const { i, parsed } of untaggedIndices) {
    const { oracleId, tags: oracleTags } = await getCardOracleTags(parsed.name, scryfallIdMap);
    const matchingTags = oracleTags.length ? pickMatchingTags(oracleTags, signatures) : [];

    if (!matchingTags.length) {
      skippedCount += 1;
      // Keep the resolved oracle_id and the card's actual oracle tags even
      // on a skip - the "copy added oracle tags" debug button surfaces
      // these too, so a miss can be diagnosed (oracle_id never resolved vs.
      // resolved fine but the tag database has nothing for it vs. wrong
      // similarity threshold) instead of guessed at.
      details.push({ name: parsed.name, status: 'skipped', reason: 'no matching signature', oracleId, oracleTags });
      continue;
    }

    const tagNames = matchingTags.map(m => m.moxfieldTag);
    newLines[i] = tagNames.reduce((line, tag) => appendTagToLine(line, tag), lines[i]);
    taggedCount += 1;
    details.push({
      name: parsed.name,
      status: 'tagged',
      tags: tagNames,
      oracleTags: matchingTags.map(m => m.oracleTag),
      // Kept alongside name so runBulkUndo can disambiguate two different
      // printings of the same card name (otherwise undo would match every
      // line with that name, not just the one this run actually tagged).
      setCode: parsed.setCode,
      collectorNumber: parsed.collectorNumber
    });
  }

  if (!taggedCount) {
    return { ok: true, taggedCount, skippedCount, total: untaggedIndices.length, details, message: 'No confident tag matches found; nothing changed.' };
  }

  setNativeTextareaValue(textarea, newLines.join('\n'));

  const saveButton = findSaveContinueButton(doc);
  if (!saveButton) {
    return { ok: false, error: 'Updated the decklist text but could not find the Save button - changes are NOT saved.', details };
  }
  saveButton.click();
  await wait(800);

  debugLog('runBulkAutoTag done', { taggedCount, skippedCount, details });
  return { ok: true, taggedCount, skippedCount, total: untaggedIndices.length, details };
}

// Debug-only counterpart to runBulkAutoTag: removes exactly the deck tags a
// previous auto-tag run added (matched by card name, not line index, so it
// still works if the decklist has been reordered/edited since), then saves.
async function runBulkUndo(doc, taggedDetails) {
  const textarea = await waitForBulkEditTextarea(doc, 20000);
  if (!textarea) {
    return { ok: false, error: 'Could not find the decklist textarea on the Bulk Edit page.' };
  }

  const lines = textarea.value.split('\n');
  const newLines = lines.slice();
  let undoneCount = 0;

  taggedDetails.forEach(({ name, tags, setCode, collectorNumber }) => {
    lines.forEach((line, i) => {
      const parsed = parseDeckLine(line);
      if (!parsed || parsed.name.toLowerCase() !== name.toLowerCase()) return;
      // setCode/collectorNumber narrow the match to the exact printing that
      // was tagged, so two different printings of the same card name don't
      // both get undone. Older stored runs (before this field existed) omit
      // them - fall back to name-only matching for those.
      if (setCode && parsed.setCode.toLowerCase() !== setCode.toLowerCase()) return;
      if (collectorNumber && parsed.collectorNumber !== collectorNumber) return;
      const updated = tags.reduce((current, tag) => removeTagFromLine(current, tag), newLines[i]);
      if (updated !== newLines[i]) {
        newLines[i] = updated;
        undoneCount += 1;
      }
    });
  });

  if (!undoneCount) {
    return { ok: false, error: 'None of the previously tagged cards still have those tags - the deck may have changed since.' };
  }

  setNativeTextareaValue(textarea, newLines.join('\n'));

  const saveButton = findSaveContinueButton(doc);
  if (!saveButton) {
    return { ok: false, error: 'Removed the tags but could not find the Save button - changes are NOT saved.' };
  }
  saveButton.click();
  await wait(800);

  debugLog('runBulkUndo done', { undoneCount });
  return { ok: true, undoneCount };
}

// Deck-tag actions (auto-tag / undo) need to run on the deck's Bulk Edit
// page, but the user is usually looking at a different page when they click
// the button. Rather than opening a separate background window, we stash
// what to do in sessionStorage (persists across same-tab navigations, per
// origin) and navigate the current tab there directly; runPendingDeckAction-
// IfAny() below picks it back up once the edit page has loaded, then
// navigates back to where the user started.
const PENDING_ACTION_KEY = 'moxvalePendingDeckAction';
const TOAST_ON_RETURN_KEY = 'moxvaleToastOnReturn';

function finishAutoTag(result, publicId) {
  if (browserApi?.storage?.local) {
    browserApi.storage.local.set({ moxvaleLastAutoTagResult: { ...result, publicId, completedAt: Date.now() } });
  }
  return !result.ok
    ? `Auto-tag failed: ${result.error}`
    : result.total
      ? `Auto-tagged ${result.taggedCount} of ${result.total} untagged cards (${result.skippedCount} skipped).`
      : (result.message || 'No untagged cards found.');
}

function finishUndo(result) {
  if (result.ok && browserApi?.storage?.local) {
    browserApi.storage.local.remove('moxvaleLastAutoTagResult');
  }
  return result.ok ? `Undid tags on ${result.undoneCount} card(s).` : `Undo failed: ${result.error}`;
}

// Entry point invoked from the popup. If we're not already on the deck's
// Bulk Edit page, redirects the current tab there; the actual tagging runs
// after reload via runPendingDeckActionIfAny(), which then navigates back.
async function autoTagDeck() {
  const publicId = getDeckPublicIdFromUrl();
  if (!publicId) {
    return { ok: false, error: 'Not on a Moxfield deck page.' };
  }

  debugLog('autoTagDeck: starting', { publicId, onEditPage: isOnDeckEditPage() });

  if (!isOnDeckEditPage()) {
    sessionStorage.setItem(PENDING_ACTION_KEY, JSON.stringify({ action: 'autoTag', publicId, returnUrl: location.href }));
    location.href = getDeckEditUrl(publicId);
    return { ok: true, redirecting: true, message: 'Redirecting to the Bulk Edit page to auto-tag...' };
  }

  let result;
  try {
    result = await runBulkAutoTag(document);
  } catch (error) {
    debugLog('autoTagDeck: threw', { error: error.message, stack: error.stack });
    result = { ok: false, error: error.message };
  }

  showAutoTagToast(finishAutoTag(result, publicId));
  return result;
}

// Debug entry point invoked from the popup's "Undo last auto-tag" button.
// Reads the last stored auto-tag result (which carries the deck's publicId
// and, per card, exactly which deck tags were added) and removes those tags.
// Same redirect-to-edit-page-and-back approach as autoTagDeck() when we're
// not already there.
async function undoLastAutoTag() {
  if (!browserApi?.storage?.local) {
    return { ok: false, error: 'Extension storage unavailable.' };
  }

  const stored = await new Promise(resolve => {
    browserApi.storage.local.get('moxvaleLastAutoTagResult', r => resolve(r?.moxvaleLastAutoTagResult || null));
  });

  if (!stored || !stored.publicId || !Array.isArray(stored.details)) {
    return { ok: false, error: 'No previous auto-tag run to undo.' };
  }

  const taggedDetails = stored.details.filter(d => d.status === 'tagged' && Array.isArray(d.tags) && d.tags.length);
  if (!taggedDetails.length) {
    return { ok: false, error: 'Previous run made no tag changes to undo.' };
  }

  if (!isOnDeckEditPage() || getDeckPublicIdFromUrl() !== stored.publicId) {
    sessionStorage.setItem(PENDING_ACTION_KEY, JSON.stringify({
      action: 'undo', publicId: stored.publicId, returnUrl: location.href, taggedDetails
    }));
    location.href = getDeckEditUrl(stored.publicId);
    return { ok: true, redirecting: true, message: 'Redirecting to the Bulk Edit page to undo...' };
  }

  let result;
  try {
    result = await runBulkUndo(document, taggedDetails);
  } catch (error) {
    debugLog('undoLastAutoTag: threw', { error: error.message, stack: error.stack });
    result = { ok: false, error: error.message };
  }

  showAutoTagToast(finishUndo(result));
  return result;
}

// Runs on every page load. If a redirect-to-edit-page action is pending
// (stashed by autoTagDeck()/undoLastAutoTag() above just before navigating),
// picks it up, runs it, and navigates back to where the user started.
async function runPendingDeckActionIfAny() {
  const raw = sessionStorage.getItem(PENDING_ACTION_KEY);
  if (!raw) return;

  let pending;
  try {
    pending = JSON.parse(raw);
  } catch (error) {
    sessionStorage.removeItem(PENDING_ACTION_KEY);
    return;
  }
  sessionStorage.removeItem(PENDING_ACTION_KEY);

  if (!isOnDeckEditPage() || getDeckPublicIdFromUrl() !== pending.publicId) {
    // Didn't land where expected (redirected to login, deck moved, etc.) -
    // drop the pending action rather than retrying forever.
    debugLog('runPendingDeckActionIfAny: not on expected edit page, dropping', pending);
    return;
  }

  let message;
  try {
    if (pending.action === 'autoTag') {
      const result = await runBulkAutoTag(document);
      message = finishAutoTag(result, pending.publicId);
    } else if (pending.action === 'undo') {
      const result = await runBulkUndo(document, pending.taggedDetails || []);
      message = finishUndo(result);
    }
  } catch (error) {
    debugLog('runPendingDeckActionIfAny: threw', { error: error.message, stack: error.stack });
    message = `${pending.action === 'undo' ? 'Undo' : 'Auto-tag'} failed: ${error.message}`;
  }

  // This tab is about to navigate away, so a toast shown here wouldn't be
  // seen - hand it off to the page we're returning to instead.
  if (pending.returnUrl) {
    sessionStorage.setItem(TOAST_ON_RETURN_KEY, message || '');
    location.href = pending.returnUrl;
  }
}

function showPendingReturnToastIfAny() {
  const message = sessionStorage.getItem(TOAST_ON_RETURN_KEY);
  if (!message) return;
  sessionStorage.removeItem(TOAST_ON_RETURN_KEY);
  showAutoTagToast(message);
}

if (extensionRuntime && extensionRuntime.runtime && extensionRuntime.runtime.onMessage) {
  extensionRuntime.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'autoTagDeck') {
      autoTagDeck()
        .then(sendResponse)
        .catch(error => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message?.type === 'undoLastAutoTag') {
      undoLastAutoTag()
        .then(sendResponse)
        .catch(error => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message?.type === 'checkCustomFormatDeck') {
      checkCustomFormatDeck()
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
    debugLog('resolve oracle_id start', { cardName });
    let oracleId = await requestCardOracleId(cardName);

    if (!oracleId) {
      // Local cache miss - fall back to a live Scryfall lookup (covers cards
      // released after our last daily index refresh).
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
      oracleId = cardData.oracle_id || null;
    }

    debugLog('card oracle_id resolved', { cardName, oracleId });
    let dropdownTags = [];

    if (oracleId) {
      const result = await requestOracleTags(oracleId);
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

// Moxfield's SPA recycles DOM nodes (e.g. virtualized search result rows)
// rather than always creating fresh ones, so a card element that already has
// our flag set may since have been repurposed for a *different* card - and
// the wrapper we appended earlier can also have been wiped out on its own if
// it lived inside a container React re-rendered. The flag therefore stores
// the name it was last tagged for (not just a boolean), and both the missing-
// wrapper and changed-name cases trigger a fresh tag load rather than being
// silently skipped, which is what previously left some cards with a blank
// dropdown after searching for something new.
function attachTagButton(card) {
  const cardName = findCardName(card);
  if (!cardName) {
    debugLog('attachTagButton skipped, no card name found', { card });
    return;
  }

  const existingWrapper = card.querySelector('.scryfall-tag-wrapper');
  if (existingWrapper && card.getAttribute(INJECTED_FLAG) === cardName) {
    return;
  }

  debugLog('attachTagButton card identified', { cardName, card });

  let wrapper = existingWrapper;
  if (!wrapper) {
    const container = findActionContainer(card);
    if (!container) {
      return;
    }

    wrapper = createTagButton();
    if (container === card) {
      card.appendChild(wrapper);
    } else {
      container.appendChild(wrapper);
    }
  }

  card.setAttribute(INJECTED_FLAG, cardName);
  const selectEl = wrapper.querySelector('.scryfall-tag-select');
  loadScryfallTags(cardName, card, selectEl);
}

function scanCards() {
  syncFormatDefaultQuery();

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
    if (cardName) {
      applyCustomFormatToCard(card, cardName);
    }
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
// Moxfield recomputes its own natural fan spacing for the WHOLE hand
// whenever the card count changes (draw, discard, or a card returning to
// hand all re-space every card, not just the one that moved), resetting
// each card's `left` style back to a fresh natural value on that render.
// This tracks the count our per-card cache below was captured under, so a
// change invalidates it instead of repositioning a mix of old and new cards
// off stale spacing - which is what caused cards to overlap after a card
// was drawn or returned to hand.
const NATURAL_COUNT_MARKER = 'data-scryfall-tagger-natural-count';

function getHandCardElements(hand) {
  const holder = Array.from(hand.children).find(child => !child.classList.contains('dropdown'));
  if (!holder) return [];
  return Array.from(holder.children).filter(el => el.style.position === 'absolute');
}

function repositionHandCards(hand, scalePercent) {
  const cardEls = getHandCardElements(hand);
  if (cardEls.length < 2) return;

  const previousCount = hand.getAttribute(NATURAL_COUNT_MARKER);
  if (previousCount === null || Number(previousCount) !== cardEls.length) {
    cardEls.forEach(el => el.removeAttribute(NATURAL_LEFT_MARKER));
    hand.setAttribute(NATURAL_COUNT_MARKER, String(cardEls.length));
  }

  // A card Moxfield hasn't positioned yet (e.g. mid-animation back into
  // hand) has no real `left` to learn from - skip this pass entirely rather
  // than caching a wrong "0px" baseline for it, which would collapse every
  // card's computed spacing to zero and freeze them stacked on top of
  // each other until something else triggers another pass.
  if (cardEls.some(el => el.getAttribute(NATURAL_LEFT_MARKER) === null && !el.style.left)) {
    return;
  }

  // Cache each card's natural left offset the first time we see it after an
  // invalidation above, so repeated calls compute from the true baseline
  // instead of compounding off our own previous override.
  cardEls.forEach(el => {
    if (el.getAttribute(NATURAL_LEFT_MARKER) === null) {
      el.setAttribute(NATURAL_LEFT_MARKER, el.style.left);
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
runPendingDeckActionIfAny();
showPendingReturnToastIfAny();
