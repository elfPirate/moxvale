# Moxvale

A Manifest V3 browser extension for Moxfield that adds Scryfall Tagger oracle tags to card search results and provides a separate playtest size control.

## Features

- Adds community oracle tags to Moxfield card search results
- Auto-tags untagged deck cards by learning from your deck's existing custom tags (experimental, popup button)
- Supports Chrome and Firefox
- Provides manual refresh and cache status in the popup
- Includes local test and debug pages

## Installation

### Chrome / Edge / Chromium
1. Open `chrome://extensions`
2. Enable Developer mode
3. Click Load unpacked
4. Select this folder

### Firefox
1. Open `about:debugging#/runtime/this-firefox`
2. Click Load Temporary Add-on...
3. Select `manifest.json`

## Files

- `manifest.json` — extension configuration
- `background.js` — tag download and cache management
- `content_script.js` — page integration on Moxfield
- `popup.html`, `popup.js`, `popup.css` — popup UI
- `styles.css` — dropdown styling
- `DEBUG.md` — debug guide
- `test-page.html`, `test-diagnostic.html` — local test pages

## Usage

1. Load the extension in your browser
2. Open Moxfield and run a card search
3. Use the tag dropdowns on card entries to add tags to your search

## Debugging

If tags do not appear, check `DEBUG.md` for troubleshooting steps and console diagnostics.

## License

This extension uses data from [Scryfall](https://scryfall.com/) and [Scryfall Tagger](https://tagger.scryfall.com/).
