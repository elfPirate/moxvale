const runtime = window.browser || window.chrome || null;
const output = document.getElementById('debugOutput');
const runtimeStatus = document.getElementById('runtimeStatus');

function append(message) {
  output.textContent += '\n' + message;
  output.scrollTop = output.scrollHeight;
}

function clearOutput() {
  output.textContent = 'Waiting for commands...';
}

function log(message, type = 'INFO') {
  append(`[${new Date().toLocaleTimeString()}] ${type}: ${message}`);
  console.log(type, message);
}

function setButtonsEnabled(enabled) {
  document.querySelectorAll('.controls button').forEach(button => {
    if (button.id !== 'clearLogButton') {
      button.disabled = !enabled;
      button.style.opacity = enabled ? '1' : '0.5';
      button.style.cursor = enabled ? 'pointer' : 'not-allowed';
    }
  });
}

async function sendMessage(msg) {
  if (!runtime?.runtime?.sendMessage) {
    log('Extension runtime not available. This page must be opened inside extension context.', 'ERROR');
    setButtonsEnabled(false);
    throw new Error('runtime unavailable');
  }

  return new Promise((resolve, reject) => {
    runtime.runtime.sendMessage(msg, response => {
      if (runtime.runtime.lastError) {
        log(`Runtime error: ${runtime.runtime.lastError.message}`, 'ERROR');
        reject(new Error(runtime.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function inspectDatabase() {
  log('Inspecting database...');
  try {
    const result = await sendMessage({ type: 'debugInspectDatabase' });
    log(`Database count: ${result?.total_records ?? 'unknown'}`);
    if (result?.sample) {
      result.sample.forEach(r => log(`Sample: ${r.oracle_id} = ${r.tag_count} tags`));
    }
  } catch (e) {
    log(`Inspect failed: ${e.message}`, 'ERROR');
  }
}

async function getCacheInfo() {
  log('Requesting cache info...');
  try {
    const result = await sendMessage({ type: 'getTagCacheInfo' });
    log(JSON.stringify(result, null, 2));
  } catch (e) {
    log(`Cache info failed: ${e.message}`, 'ERROR');
  }
}

async function testCardLookup() {
  const oracleId = 'e0445c80-fa53-4c3e-881e-940e9fce7f57';
  log(`Testing lookup for ${oracleId}...`);
  try {
    const result = await sendMessage({ type: 'getOracleTags', oracle_id: oracleId });
    log(JSON.stringify(result, null, 2));
    if (Array.isArray(result?.tags)) {
      log(`Returned ${result.tags.length} tags.`);
    }
  } catch (e) {
    log(`Card lookup failed: ${e.message}`, 'ERROR');
  }
}

async function runLocalTest() {
  log('Running local JSONL test...');
  try {
    const result = await sendMessage({ type: 'testLocalJSONL' });
    log(JSON.stringify(result, null, 2));
  } catch (e) {
    log(`Local test failed: ${e.message}`, 'ERROR');
  }
}

async function refreshData() {
  log('Starting forced refresh...');
  try {
    const result = await sendMessage({ type: 'startRefreshOracleTags' });
    log(JSON.stringify(result, null, 2));
  } catch (e) {
    log(`Refresh failed: ${e.message}`, 'ERROR');
  }
}

function initDebugPage() {
  document.getElementById('inspectDbBtn').addEventListener('click', inspectDatabase);
  document.getElementById('getCacheBtn').addEventListener('click', getCacheInfo);
  document.getElementById('testCardBtn').addEventListener('click', testCardLookup);
  document.getElementById('runLocalTestBtn').addEventListener('click', runLocalTest);
  document.getElementById('refreshBtn').addEventListener('click', refreshData);
  document.getElementById('clearLogButton').addEventListener('click', clearOutput);

  const runtimeAvailable = !!runtime?.runtime?.sendMessage;
  runtimeStatus.textContent = `Runtime: ${runtimeAvailable ? 'available' : 'missing'}`;
  if (!runtimeAvailable) {
    setButtonsEnabled(false);
    append('This page must be opened inside extension context to use the buttons.');
  }
  clearOutput();
}

window.addEventListener('load', initDebugPage);