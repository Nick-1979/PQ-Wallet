const status = document.getElementById('status');
const retry = document.getElementById('retry');
const settingsLink = document.getElementById('settings-link');
settingsLink.href = `chrome://settings/content/siteDetails?site=${encodeURIComponent(`chrome-extension://${chrome.runtime.id}`)}`;

async function requestCamera() {
  retry.disabled = true;
  retry.hidden = true;
  settingsLink.style.display = 'none';
  status.textContent = 'Waiting for Chrome’s camera permission prompt…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    stream.getTracks().forEach((track) => track.stop());
    await chrome.storage.local.set({ 'pq-wallet-camera-permission-ready': true });
    await chrome.storage.local.remove('pq-wallet-camera-permission-pending');
    chrome.runtime.sendMessage({ type: 'pq-wallet:camera-permission-granted' }).catch(() => {});
    status.textContent = 'Camera access is ready. Returning to Poqum Wallet…';
    setTimeout(() => window.close(), 350);
  } catch (error) {
    await chrome.storage.local.remove('pq-wallet-camera-permission-pending');
    retry.hidden = false;
    retry.disabled = false;
    const message = error?.name === 'NotFoundError'
      ? 'No camera was found. Connect a camera, then try again.'
      : 'Chrome did not grant camera access. You can try again or allow it in Chrome settings.';
    status.textContent = message;
    settingsLink.style.display = 'inline-block';
    chrome.runtime.sendMessage({ type: 'pq-wallet:camera-permission-failed', message }).catch(() => {});
  }
}

retry.addEventListener('click', () => { void requestCamera(); });
void requestCamera();
