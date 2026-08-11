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

function scheduleTagRetry(cardName, selectEl, retryCount = 1) {
  if (!selectEl || !selectEl.isConnected) {
    debugLog('scheduleTagRetry aborted: select not connected', { cardName, retryCount });
    return;
  }
  if (retryCount > MAX_TAG_REFRESH_RETRIES) {
    debugLog('scheduleTagRetry stopped: max retries reached', { cardName, retryCount });
    populateTagSelect(selectEl, [], 'No tagger tags available');
    selectEl.title = 'Tagger lookup timed out';
    dispatchTaggerEvent('scryfall-tags-error', { error: 'Tagger cache not ready after retries' });
    return;
  }

  debugLog('scheduleTagRetry', { cardName, retryCount });
  setTimeout(() => {
    if (!selectEl || !selectEl.isConnected) {
      debugLog('retry aborted: select detached', { cardName, retryCount });
      return;
    }
    loadScryfallTags(cardName, selectEl, retryCount + 1);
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

async function loadScryfallTags(cardName, selectEl, retryCount = 1) {
  if (!selectEl) return;
  selectEl.classList.remove('scryfall-tag-button-error');
  populateTagSelect(selectEl, [], 'Loading tags...');
  selectEl.title = 'Loading Scryfall tags...';

  try {
    debugLog('fetch card start', { cardName });
    const response = await fetch(`${SCRYFALL_API}${encodeURIComponent(cardName)}`);
    debugLog('fetch card response', { status: response.status });
    if (!response.ok) {
      populateTagSelect(selectEl, []);
      selectEl.title = response.status === 404 ? 'No Scryfall match' : 'Scryfall lookup failed';
      dispatchTaggerEvent('scryfall-tags-error', { error: `Card fetch failed: ${response.status}` });
      return;
    }

    const card = await response.json();
    debugLog('card data', { oracle_id: card.oracle_id, name: card.name, keywords: card.keywords });
    let tags = [];
    let tagSource = 'fallback';

    if (card.oracle_id) {
      const result = await requestOracleTags(card.oracle_id);
      if (result.error) {
        populateTagSelect(selectEl, [], 'No tagger response');
        selectEl.title = 'No tagger response';
        dispatchTaggerEvent('scryfall-tags-debug', { message: 'tagger response error', detail: result });
      }
      if (Array.isArray(result.tags) && result.tags.length) {
        tags = result.tags.map(tag => ({ label: tag, query: `otag:"${escapeSearchValue(tag)}"` }));
        tagSource = 'tagger';
      } else if (result.refreshing) {
        populateTagSelect(selectEl, [], 'Scraping tags...');
        selectEl.title = 'Scraping tag data, please wait';
        dispatchTaggerEvent('scryfall-tags-progress', {
          status: 'refreshing',
          progress: result.progress || { bytes_processed: 0, total_bytes: 0, percent: 0 }
        });
        scheduleTagRetry(cardName, selectEl, retryCount);
        return;
      } else {
        debugLog('Tagger response empty or missing tags', { cardName, result });
        populateTagSelect(selectEl, [], 'No oracle tags found');
        selectEl.title = 'No oracle tags found';
        dispatchTaggerEvent('scryfall-tags-loaded', {
          status: 'none',
          tags: [],
          source: 'none'
        });
        return;
      }
    } else {
      populateTagSelect(selectEl, [], 'No card oracle_id');
      selectEl.title = 'No card oracle_id';
      dispatchTaggerEvent('scryfall-tags-loaded', {
        status: 'none',
        tags: [],
        source: 'none'
      });
      return;
    }

    debugLog('final dropdown tags', { tags, tagSource });
    populateTagSelect(selectEl, tags);
    selectEl.title = tags.length
      ? 'Choose an oracle tag to search (toggle "open in new tab" in the extension popup)'
      : 'No oracle tags available';
    dispatchTaggerEvent('scryfall-tags-loaded', {
      status: tags.length ? 'loaded' : 'fallback',
      tags,
      source: tagSource
    });
  } catch (error) {
    populateTagSelect(selectEl, []);
    selectEl.title = 'Scryfall lookup failed';
    selectEl.classList.add('scryfall-tag-button-error');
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
  loadScryfallTags(cardName, selectEl);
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
