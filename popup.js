const runtime = window.browser || window.chrome;
let pollTimer = null;

const SETTINGS_STORAGE_KEY = 'extensionSettings';
const DEFAULT_SETTINGS = {
  searchTagger: { openInNewTab: false },
  playtest: { handScale: 100, battlefieldScale: 100 }
};

function mergeSettings(stored) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    searchTagger: { ...DEFAULT_SETTINGS.searchTagger, ...(stored && stored.searchTagger) },
    playtest: { ...DEFAULT_SETTINGS.playtest, ...(stored && stored.playtest) }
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
  'deck-tags': 'Deck Tags'
};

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
}

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('refreshButton').addEventListener('click', startRefresh);

  document.getElementById('backButton').addEventListener('click', () => showScreen('menu'));

  document.querySelectorAll('[data-feature]').forEach(el => {
    el.addEventListener('click', () => showScreen(el.dataset.feature));
  });

  const settings = await getSettings();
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

  showScreen('menu');
});
