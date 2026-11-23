const apiBaseUrlInput = document.getElementById('apiBaseUrl');
const extensionTokenInput = document.getElementById('extensionToken');
const saveButton = document.getElementById('save');
const msg = document.getElementById('msg');

function setMessage(text, bad = false) {
  msg.textContent = text;
  msg.className = bad ? 'bad' : '';
}

async function load() {
  const stored = await chrome.storage.sync.get({
    apiBaseUrl: 'http://130.210.34.20:3000',
    extensionToken: '',
  });
  apiBaseUrlInput.value = stored.apiBaseUrl === 'http://127.0.0.1:3000'
    ? 'http://130.210.34.20:3000'
    : (stored.apiBaseUrl || 'http://130.210.34.20:3000');
  extensionTokenInput.value = stored.extensionToken || '';
}

saveButton.addEventListener('click', async () => {
  const apiBaseUrl = apiBaseUrlInput.value.trim().replace(/\/$/, '') || 'http://130.210.34.20:3000';
  const extensionToken = extensionTokenInput.value.trim();
  try {
    await chrome.storage.sync.set({ apiBaseUrl, extensionToken });
    setMessage('Saved. Open Flipkart and turn the switch on.');
  } catch (error) {
    setMessage(error instanceof Error ? error.message : 'Could not save', true);
  }
});

void load();
