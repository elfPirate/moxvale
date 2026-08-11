# Moxvale

A browser extension toolkit for [Moxfield](https://www.moxfield.com/), with each tool managed as its own feature from the popup.

Works in both Firefox and Chrome (Manifest V3).

## Features

### Search Tagger

Adds oracle tags from the Scryfall Tagger community to Moxfield card search results. Each card shows a dropdown with relevant tags that you can click to add to your search, or open in a new tab.

- ✨ Displays Scryfall Tagger community tags for Magic cards
- 📝 Click any tag to add it to your Moxfield search
- 💾 Caches tag data locally for fast access
- 🔄 Automatically refreshes tag data daily
- 🛠️ Includes debugging tools for troubleshooting

### Playtest Helper

Independent size sliders for hand and battlefield cards on Moxfield's playtest page, separate from Moxfield's own (single, global) zoom control.

## Installation

### Development Install (Chrome / Edge / other Chromium browsers)

1. Open Chrome and go to `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select this folder
5. Open a [Moxfield search page](https://www.moxfield.com/) and look for tag dropdowns on cards

### Development Install (Firefox)

1. Open Firefox
2. Go to `about:debugging#/runtime/this-firefox`
3. Click **Load Temporary Add-on...**
4. Select the `manifest.json` file in this folder
5. Open a [Moxfield search page](https://www.moxfield.com/) and look for tag dropdowns on cards

### Troubleshooting

If tags don't appear, see **[DEBUG.md](DEBUG.md)** for diagnosis steps.

## File Structure

```
├── manifest.json           # Extension configuration (MV3, Chrome + Firefox)
├── background.js           # Background worker: downloads Scryfall tags, manages cache
├── content_script.js       # Injects dropdowns into Moxfield pages
├── popup.html/js/css       # Extension popup UI (refresh button, cache status)
├── styles.css              # Dropdown styling
├── test-page.html          # Test page for local development
├── test-debug.html         # Alternative debug interface
├── test-diagnostic.html    # Original diagnostic page
├── DEBUG.md                # Detailed debugging guide
└── README.md               # This file
```

## How It Works

1. **Background Script** (`background.js`):
   - Downloads the Scryfall Tagger bulk data file on startup
   - Parses the JSONL data and stores tags in IndexedDB
   - Responds to content script queries for specific cards
   - Caches data for 24 hours

2. **Content Script** (`content_script.js`):
   - Detects Magic cards on Moxfield.com
   - Fetches card data from Scryfall API
   - Requests tags from background script
   - Displays dropdown with tags
   - Adds tags to Moxfield search on selection

3. **Popup UI** (`popup.html`):
   - Manual refresh button
   - Shows cache status and last update time

## Debugging

### Quick Start

**Open Firefox Developer Tools while on a Moxfield page:**

1. Press `F12` to open Developer Tools
2. Go to **Console** tab
3. Look for logs starting with `[Scryfall Tagger]`

**Run a quick test in the console:**

```javascript
// Test tag lookup for Braids, Arisen Nightmare
// Use `browser` in Firefox, `chrome` in Chrome
(window.browser || window.chrome).runtime.sendMessage({
  type: 'getOracleTags',
  oracle_id: 'e0445c80-fa53-4c3e-881e-940e9fce7f57'
})
.then(result => console.log('Tags:', result.tags))
.catch(e => console.error('Error:', e))
```

In Chrome, background script logs appear in the service worker console: go to `chrome://extensions`, find this extension, and click **service worker** under "Inspect views".

### Detailed Debugging

See **[DEBUG.md](DEBUG.md)** for:
- Step-by-step diagnosis guide
- Common issues and solutions
- Console commands for testing
- How to inspect the background worker
- Database inspection tools

## Development

### Local Testing

1. Create a Moxfield search page simulation using `test-page.html`
2. Load it with the extension active
3. Check the debug log panel for events

### Console Commands (for development)

```javascript
const rt = (window.browser || window.chrome).runtime;

// Run local test (checks JSONL parsing and storage)
rt.sendMessage({ type: 'testLocalJSONL' })

// Inspect database contents
rt.sendMessage({ type: 'debugInspectDatabase' })

// Get cache info
rt.sendMessage({ type: 'getTagCacheInfo' })

// Start a forced refresh
rt.sendMessage({ type: 'startRefreshOracleTags' })
```

## Technical Details

- **Manifest Version**: 3 (Chrome + Firefox 121+ compatibility)
- **Storage**: IndexedDB (`scryfallTaggerDB`)
- **Data Source**: [Scryfall Tagger](https://scryfall.com/docs/api/bulk-data) (oracle_tags endpoint)
- **Compression**: Handles gzip-compressed bulk data with DecompressionStream
- **Data Format**: JSONL (JSON Lines) with ~3800 unique oracle_id mappings
- **Update Frequency**: Every 24 hours (via alarm)
- **Cache Size**: ~5.8 MB compressed, ~100 KB extracted

## Known Limitations

- Only works on Moxfield.com (as configured in manifest)
- Requires Scryfall API access
- Bulk data takes a few seconds to download initially
- Very new cards may not have tags yet in Scryfall Tagger

## License

This extension uses data from [Scryfall](https://scryfall.com/) and the [Scryfall Tagger](https://tagger.scryfall.com/) project.

## Support

If tags aren't showing:
1. Check **[DEBUG.md](DEBUG.md)** for diagnosis steps
2. Verify the extension is enabled in `about:addons`
3. Check that you're on a Moxfield.com page
4. Try clearing the database and forcing a refresh

