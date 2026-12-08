/**
 * Video DownloadHelper - Welcome & Test Playground Controller
 */

document.addEventListener('DOMContentLoaded', () => {
  initExtensionStatus();
  initTestPlayground();
  initSettings();
});

function initExtensionStatus() {
  const statusText = document.getElementById('extStatusText');
  if (window.chrome && chrome.runtime && chrome.runtime.id) {
    statusText.textContent = `Extension Active & Monitoring (ID: ${chrome.runtime.id.slice(0, 8)}...)`;
  } else {
    statusText.textContent = 'Extension Active in Browser';
  }
}

function initTestPlayground() {
  const playButtons = document.querySelectorAll('.test-play-btn');

  playButtons.forEach(btn => {
    const targetId = btn.getAttribute('data-target');
    const mediaEl = document.getElementById(targetId);

    if (!mediaEl) return;

    btn.addEventListener('click', () => {
      if (mediaEl.paused) {
        // Pause all other media elements first
        document.querySelectorAll('video, audio').forEach(el => {
          if (el !== mediaEl) el.pause();
        });

        mediaEl.play().then(() => {
          btn.textContent = 'Pause';
          btn.style.background = '#ef4444';
          btn.style.borderColor = '#ef4444';
          btn.style.color = '#fff';
        }).catch(err => {
          console.warn('Playback error:', err);
        });
      } else {
        mediaEl.pause();
        btn.textContent = mediaEl.tagName === 'AUDIO' ? 'Play Audio' : 'Play Video';
        btn.style.background = '';
        btn.style.borderColor = '';
        btn.style.color = '';
      }
    });

    // Update button text if user uses native video controls
    mediaEl.addEventListener('play', () => {
      btn.textContent = 'Pause';
      btn.style.background = '#ef4444';
      btn.style.borderColor = '#ef4444';
      btn.style.color = '#fff';
    });

    mediaEl.addEventListener('pause', () => {
      btn.textContent = mediaEl.tagName === 'AUDIO' ? 'Play Audio' : 'Play Video';
      btn.style.background = '';
      btn.style.borderColor = '';
      btn.style.color = '';
    });
  });
}

function initSettings() {
  const prefFolder = document.getElementById('prefFolder');
  const prefMinSize = document.getElementById('prefMinSize');
  const prefHlsQuality = document.getElementById('prefHlsQuality');
  const btnSave = document.getElementById('btnSaveSettings');
  const saveStatus = document.getElementById('saveStatus');

  if (window.chrome && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['vdh_settings'], (result) => {
      if (result && result.vdh_settings) {
        const s = result.vdh_settings;
        if (s.defaultFolder) prefFolder.value = s.defaultFolder;
        if (s.minFileSizeKB !== undefined) prefMinSize.value = s.minFileSizeKB;
        if (s.hlsQualityPreference) prefHlsQuality.value = s.hlsQualityPreference;
      }
    });

    btnSave.addEventListener('click', () => {
      const updated = {
        defaultFolder: prefFolder.value.trim() || 'VideoDownloads',
        minFileSizeKB: parseInt(prefMinSize.value, 10),
        hlsQualityPreference: prefHlsQuality.value,
        theme: 'dark'
      };

      chrome.storage.local.set({ vdh_settings: updated }, () => {
        saveStatus.classList.add('visible');
        setTimeout(() => {
          saveStatus.classList.remove('visible');
        }, 2200);
      });
    });
  } else {
    btnSave.addEventListener('click', () => {
      saveStatus.textContent = 'Saved in local storage!';
      saveStatus.classList.add('visible');
      setTimeout(() => saveStatus.classList.remove('visible'), 2200);
    });
  }
}
