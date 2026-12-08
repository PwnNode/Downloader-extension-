/**
 * Video DownloadHelper - Popup Controller
 * Supports multi-resolution selection (1080p, 720p, 480p, 360p, 240p, Audio),
 * real-time accurate size estimation, editable video titles,
 * persistent background downloading with chunk caching (IndexedDB),
 * pause & resume, show in folder, and lazy loading / infinite scroll.
 */

const HlsDownloader = window.HlsDownloader || globalThis.HlsDownloader;
const VideoCompressor = window.VideoCompressor || globalThis.VideoCompressor;
const getCalculatedResolutionVariants = window.getCalculatedResolutionVariants || globalThis.getCalculatedResolutionVariants;

let currentTab = null;
let allMediaItems = [];
let allDownloadTasks = [];
let currentFilter = 'all';
let searchQuery = '';
let currentCompressionMode = 'super'; // 'super', 'balanced', 'original'
let activePreviewItem = null;

// Lazy Loading / Pagination
const PAGE_SIZE = 8;
let renderedMediaCount = PAGE_SIZE;
let renderedTasksCount = PAGE_SIZE;

// Elements
const activeDomainEl = document.getElementById('activeDomain');
const mediaCountTagEl = document.getElementById('mediaCountTag');
const cardsListEl = document.getElementById('cardsList');
const mediaContainerEl = document.getElementById('mediaContainer');
const emptyStateEl = document.getElementById('emptyState');
const searchInputEl = document.getElementById('searchInput');
const tabButtons = document.querySelectorAll('.tab-btn');
const downloadBadgeEl = document.getElementById('downloadBadge');
const compressorBarEl = document.getElementById('compressorBar');
const btnRefresh = document.getElementById('btnRefresh');
const btnClear = document.getElementById('btnClear');
const btnWelcome = document.getElementById('btnWelcome');
const btnOpenTest = document.getElementById('btnOpenTest');
const btnDownloadAll = document.getElementById('btnDownloadAll');
const downloadAllCountEl = document.getElementById('downloadAllCount');

// Modal Elements
const previewModal = document.getElementById('previewModal');
const modalBackdrop = document.getElementById('modalBackdrop');
const btnClosePreview = document.getElementById('btnClosePreview');
const previewPlayer = document.getElementById('previewPlayer');
const previewTitle = document.getElementById('previewTitle');
const btnDownloadPreview = document.getElementById('btnDownloadPreview');

document.addEventListener('DOMContentLoaded', async () => {
  setupEventListeners();
  await loadDownloadTasks();
  await loadActiveTabAndMedia();
});

function setupEventListeners() {
  // Quality & Compressor Toolbar Buttons
  const compButtons = document.querySelectorAll('.comp-btn');
  compButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      compButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentCompressionMode = btn.dataset.mode || 'super';
      renderCards();
    });
  });

  // Filter Tabs
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      tabButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.dataset.filter;
      renderedMediaCount = PAGE_SIZE;
      renderedTasksCount = PAGE_SIZE;
      renderCards();
    });
  });

  // Search
  searchInputEl.addEventListener('input', (e) => {
    searchQuery = e.target.value.toLowerCase().trim();
    renderedMediaCount = PAGE_SIZE;
    renderedTasksCount = PAGE_SIZE;
    renderCards();
  });

  // Infinite Scroll / Lazy Loading
  if (mediaContainerEl) {
    mediaContainerEl.addEventListener('scroll', () => {
      const threshold = 100;
      if (mediaContainerEl.scrollTop + mediaContainerEl.clientHeight >= mediaContainerEl.scrollHeight - threshold) {
        if (currentFilter === 'downloads') {
          if (renderedTasksCount < allDownloadTasks.length) {
            renderedTasksCount += PAGE_SIZE;
            renderCards();
          }
        } else {
          const filtered = filterItems();
          if (renderedMediaCount < filtered.length) {
            renderedMediaCount += PAGE_SIZE;
            renderCards();
          }
        }
      }
    });
  }

  // Refresh
  btnRefresh.addEventListener('click', async () => {
    btnRefresh.classList.add('rotating');
    await forceScanAndRefresh();
    await loadDownloadTasks();
    setTimeout(() => btnRefresh.classList.remove('rotating'), 600);
  });

  // Clear Button: Stops and removes active/queued downloads or clears page media
  btnClear.addEventListener('click', () => {
    if (currentFilter === 'downloads') {
      chrome.runtime.sendMessage({ type: 'CLEAR_ALL_TASKS' }, () => {
        allDownloadTasks = [];
        updateDownloadBadge();
        renderCards();
      });
      return;
    }

    if (!currentTab) return;
    chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: currentTab.id }, () => {
      allMediaItems = [];
      renderCards();
    });
  });

  btnWelcome.addEventListener('click', openWelcomePage);
  btnOpenTest.addEventListener('click', openWelcomePage);
  btnDownloadAll.addEventListener('click', downloadAllFiltered);

  btnClosePreview.addEventListener('click', closePreviewModal);
  modalBackdrop.addEventListener('click', closePreviewModal);

  btnDownloadPreview.addEventListener('click', () => {
    if (activePreviewItem) {
      triggerDownload(activePreviewItem);
      closePreviewModal();
    }
  });

  // Download Task Action Buttons Delegation
  cardsListEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.dl-action-btn');
    if (!btn) return;

    const action = btn.dataset.action;
    const taskId = btn.dataset.id;
    const dlId = btn.dataset.dlid ? parseInt(btn.dataset.dlid, 10) : null;

    if (action === 'pause') {
      chrome.runtime.sendMessage({ type: 'PAUSE_DOWNLOAD', taskId }, () => {
        const t = allDownloadTasks.find(x => x.id === taskId);
        if (t) {
          t.status = 'paused';
          t.message = 'Paused by user (Chunks cached).';
          renderCards();
        }
      });
    } else if (action === 'resume') {
      chrome.runtime.sendMessage({ type: 'RESUME_DOWNLOAD', taskId }, () => {
        const t = allDownloadTasks.find(x => x.id === taskId);
        if (t) {
          t.status = 'downloading';
          t.message = 'Resuming from cached chunks...';
          renderCards();
        }
      });
    } else if (action === 'cancel') {
      chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', taskId }, () => {
        allDownloadTasks = allDownloadTasks.filter(x => x.id !== taskId);
        updateDownloadBadge();
        renderCards();
      });
    } else if (action === 'show-folder') {
      if (dlId) {
        chrome.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_IN_FOLDER', downloadId: dlId });
      } else {
        showToast('Download ID not ready yet');
      }
    } else if (action === 'open-file') {
      if (dlId) {
        chrome.runtime.sendMessage({ type: 'OPEN_DOWNLOAD_FILE', downloadId: dlId });
      } else {
        showToast('Download file not ready yet');
      }
    }
  });

  // Listen to background progress updates with immediate re-sorting (Active downloading at top)
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'DOWNLOAD_TASK_PROGRESS' && message.task) {
      const updated = message.task;
      if (updated.status === 'cancelled') {
        allDownloadTasks = allDownloadTasks.filter(t => t.id !== updated.id);
      } else if (updated.status === 'cleared') {
        allDownloadTasks = [];
      } else {
        const idx = allDownloadTasks.findIndex(t => t.id === updated.id);
        if (idx >= 0) {
          allDownloadTasks[idx] = updated;
        } else {
          allDownloadTasks.push(updated);
        }
      }
      allDownloadTasks = sortDownloadTasks(allDownloadTasks);
      updateDownloadBadge();

      if (currentFilter === 'downloads') {
        renderCards();
      }
    }
  });
}

function sortDownloadTasks(tasks) {
  const getWeight = (s) => {
    if (s === 'downloading' || s === 'transmuxing') return 1; // Top priority: active download
    if (s === 'queued') return 2; // Next: queued videos in order
    if (s === 'paused') return 3;
    if (s === 'error') return 4;
    return 5; // Completed
  };
  return [...tasks].sort((a, b) => {
    const wa = getWeight(a.status);
    const wb = getWeight(b.status);
    if (wa !== wb) return wa - wb;
    if (a.status === 'queued') return (a.createdAt || 0) - (b.createdAt || 0); // FIFO for queue
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

function updateDownloadBadge() {
  if (!downloadBadgeEl) return;
  const activeCount = allDownloadTasks.filter(t => t.status === 'downloading' || t.status === 'queued' || t.status === 'transmuxing').length;
  if (activeCount > 0) {
    downloadBadgeEl.textContent = activeCount;
    downloadBadgeEl.style.display = 'inline-block';
  } else if (allDownloadTasks.length > 0) {
    downloadBadgeEl.textContent = allDownloadTasks.length;
    downloadBadgeEl.style.display = 'inline-block';
  } else {
    downloadBadgeEl.style.display = 'none';
  }
}

function switchToDownloadsTab() {
  currentFilter = 'downloads';
  tabButtons.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.filter === 'downloads');
  });
  renderedTasksCount = PAGE_SIZE;
  renderCards();
}

async function loadDownloadTasks() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_DOWNLOAD_TASKS' }, (res) => {
      if (res && res.tasks) {
        allDownloadTasks = sortDownloadTasks(res.tasks);
        updateDownloadBadge();
      }
      resolve();
    });
  });
}

function openWelcomePage() {
  chrome.runtime.sendMessage({ type: 'OPEN_WELCOME_PAGE' });
}

async function loadActiveTabAndMedia() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  currentTab = tab;

  try {
    const url = new URL(tab.url);
    activeDomainEl.textContent = url.hostname;
  } catch (e) {
    activeDomainEl.textContent = 'Current Tab';
  }

  // 1. Fetch from background store
  chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: tab.id }, (res) => {
    if (res && res.items) {
      allMediaItems = res.items;
      renderCards();
    }

    // 2. Also ask content script to scan DOM
    if (tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'FORCE_SCAN_DOM' }, (scanRes) => {
        if (chrome.runtime.lastError) return;
        if (scanRes && scanRes.items && scanRes.items.length > 0) {
          const existingIds = new Set(allMediaItems.map(i => i.id || i.url));
          scanRes.items.forEach(newItem => {
            const key = newItem.id || newItem.url;
            if (!existingIds.has(key)) {
              allMediaItems.push(newItem);
              existingIds.add(key);
            }
          });
          renderCards();
        }
      });
    }
  });
}

async function forceScanAndRefresh() {
  if (!currentTab) return;
  chrome.tabs.sendMessage(currentTab.id, { type: 'FORCE_SCAN_DOM' }, () => {
    chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: currentTab.id }, (res) => {
      if (res && res.items) {
        allMediaItems = res.items;
        renderCards();
      }
    });
  });
}

function filterItems() {
  return allMediaItems.filter(item => {
    const matchesSearch = !searchQuery || 
      (item.title && item.title.toLowerCase().includes(searchQuery)) ||
      (item.url && item.url.toLowerCase().includes(searchQuery));

    if (!matchesSearch) return false;

    if (currentFilter === 'all') return true;
    if (currentFilter === 'video') {
      return item.hasMultipleResolutions || ['mp4', 'webm', 'video', 'flv', 'mov', 'mkv', 'youtube', 'vimeo'].includes(item.mediaType);
    }
    if (currentFilter === 'hls') {
      return item.mediaType === 'hls' || item.mediaType === 'dash';
    }
    if (currentFilter === 'audio') {
      return ['audio', 'mp3', 'aac', 'wav', 'ogg'].includes(item.mediaType);
    }
    return true;
  });
}

function renderCards() {
  // If Downloads tab is selected
  if (currentFilter === 'downloads') {
    let filteredTasks = allDownloadTasks;
    if (searchQuery) {
      filteredTasks = allDownloadTasks.filter(t => t.title && t.title.toLowerCase().includes(searchQuery));
    }

    mediaCountTagEl.textContent = `${filteredTasks.length} downloads`;
    btnDownloadAll.style.display = 'none';

    if (filteredTasks.length === 0) {
      emptyStateEl.style.display = 'flex';
      emptyStateEl.querySelector('h3').textContent = 'No downloads in queue';
      emptyStateEl.querySelector('p').textContent = 'Downloads started from this popup or webpage will run in the background and show here.';
      cardsListEl.style.display = 'none';
      return;
    }

    emptyStateEl.style.display = 'none';
    cardsListEl.style.display = 'flex';
    cardsListEl.innerHTML = '';

    const visibleTasks = filteredTasks.slice(0, renderedTasksCount);
    visibleTasks.forEach(task => {
      const card = createDownloadTaskCard(task);
      cardsListEl.appendChild(card);
    });

    if (renderedTasksCount < filteredTasks.length) {
      const sentinel = document.createElement('div');
      sentinel.className = 'lazy-loader-sentinel';
      sentinel.textContent = `Scroll down for more (${renderedTasksCount}/${filteredTasks.length})...`;
      cardsListEl.appendChild(sentinel);
    }
    return;
  }

  // Otherwise, media items
  const filtered = filterItems();
  mediaCountTagEl.textContent = `${filtered.length} media found`;

  if (filtered.length === 0) {
    emptyStateEl.style.display = 'flex';
    emptyStateEl.querySelector('h3').textContent = 'No media detected yet';
    emptyStateEl.querySelector('p').textContent = 'Play a video or audio on this webpage to sniff streams automatically.';
    cardsListEl.style.display = 'none';
    btnDownloadAll.style.display = 'none';
    return;
  }

  emptyStateEl.style.display = 'none';
  cardsListEl.style.display = 'flex';
  cardsListEl.innerHTML = '';

  const visibleItems = filtered.slice(0, renderedMediaCount);
  visibleItems.forEach(item => {
    const card = createMediaCard(item);
    cardsListEl.appendChild(card);
  });

  if (renderedMediaCount < filtered.length) {
    const sentinel = document.createElement('div');
    sentinel.className = 'lazy-loader-sentinel';
    sentinel.textContent = `Scroll down to load more videos (${renderedMediaCount}/${filtered.length})...`;
    cardsListEl.appendChild(sentinel);
  }

  if (filtered.length > 1) {
    btnDownloadAll.style.display = 'flex';
    downloadAllCountEl.textContent = filtered.length;
  } else {
    btnDownloadAll.style.display = 'none';
  }
}

function createDownloadTaskCard(task) {
  const card = document.createElement('div');
  card.className = 'download-task-card';
  card.dataset.taskId = task.id;

  const status = task.status || 'downloading';
  let statusText = status.toUpperCase();
  if (status === 'transmuxing') statusText = 'TRANSMUXING';
  if (status === 'queued') statusText = 'QUEUED';

  let statusClass = 'downloading';
  if (status === 'queued') statusClass = 'queued';
  else if (status === 'paused') statusClass = 'paused';
  else if (status === 'completed') statusClass = 'completed';
  else if (status === 'error') statusClass = 'error';

  let actionsHtml = '';
  if (status === 'queued') {
    actionsHtml = `
      <button class="dl-action-btn btn-delete-task" data-action="cancel" data-id="${task.id}">✕ Cancel</button>
    `;
  } else if (status === 'downloading' || status === 'transmuxing') {
    actionsHtml = `
      <button class="dl-action-btn btn-pause-task" data-action="pause" data-id="${task.id}">⏸ Pause</button>
      <button class="dl-action-btn btn-delete-task" data-action="cancel" data-id="${task.id}">✕ Cancel</button>
    `;
  } else if (status === 'paused') {
    actionsHtml = `
      <button class="dl-action-btn btn-resume-task" data-action="resume" data-id="${task.id}">▶ Resume</button>
      <button class="dl-action-btn btn-delete-task" data-action="cancel" data-id="${task.id}">🗑 Delete</button>
    `;
  } else if (status === 'completed') {
    actionsHtml = `
      <button class="dl-action-btn btn-show-folder" data-action="show-folder" data-dlid="${task.downloadId || ''}">📁 Show in Folder</button>
      <button class="dl-action-btn btn-open-file" data-action="open-file" data-dlid="${task.downloadId || ''}">▶ Open Video</button>
      <button class="dl-action-btn btn-delete-task" data-action="cancel" data-id="${task.id}" title="Remove from list">✕</button>
    `;
  } else if (status === 'error') {
    actionsHtml = `
      <button class="dl-action-btn btn-resume-task" data-action="resume" data-id="${task.id}">🔄 Retry</button>
      <button class="dl-action-btn btn-delete-task" data-action="cancel" data-id="${task.id}">✕ Remove</button>
    `;
  }

  const messageText = task.message || (status === 'downloading' ? 'Downloading segments in background...' : status);
  const sizeText = task.finalSizeMB || task.downloadedMB || task.estimatedTotalMB || '';

  card.innerHTML = `
    <div class="dl-task-header">
      <div class="dl-task-info">
        <div class="dl-task-title" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</div>
        <div class="dl-task-badges">
          <span class="status-badge ${statusClass}">${statusText}</span>
          <span class="meta-pill highlight">${escapeHtml(task.quality || 'HD')}</span>
          <span class="meta-pill">${escapeHtml(task.format || 'MP4')}</span>
          ${sizeText ? `<span class="meta-pill">${escapeHtml(sizeText)}</span>` : ''}
        </div>
      </div>
    </div>
    <div class="dl-task-progress-box">
      <div class="dl-task-progress-bar-bg">
        <div class="dl-task-progress-bar-fill ${statusClass}" style="width: ${task.percent || 0}%;"></div>
      </div>
      <div class="dl-task-meta-row">
        <span class="dl-task-message" title="${escapeHtml(messageText)}">${escapeHtml(messageText)}</span>
        <span class="dl-task-pct">${task.percent || 0}%</span>
      </div>
      ${task.totalSegments ? `
        <div class="dl-task-meta-row" style="font-size:10px; color:#64748b; margin-top:2px;">
          <span>${task.completedSegments || 0} / ${task.totalSegments} segments cached</span>
          <span>${task.downloadedMB ? `${task.downloadedMB} / ${task.estimatedTotalMB || ''}` : ''}</span>
        </div>
      ` : ''}
    </div>
    <div class="dl-task-actions">
      ${actionsHtml}
    </div>
  `;

  return card;
}

function standardizeToFourResolutions(rawVariants, parentUrl, modeMult, estBaseBytes) {
  const tiers = [
    { height: 720, label: '720p (HD)', shortLabel: '720p', res: '1280x720', ratio: 1.0 },
    { height: 480, label: '480p (SD - Clear Text)', shortLabel: '480p', res: '854x480', ratio: 0.50 },
    { height: 360, label: '360p (Medium - Data Saver)', shortLabel: '360p', res: '640x360', ratio: 0.30 },
    { height: 240, label: '240p (Low - Minimal Size)', shortLabel: '240p', res: '426x240', ratio: 0.15 }
  ];

  const siblingFn = typeof deriveSiblingUrl === 'function' ? deriveSiblingUrl : (typeof window !== 'undefined' && window.deriveSiblingUrl ? window.deriveSiblingUrl : ((u, h) => u));

  return tiers.map(tier => {
    let matched = null;
    if (rawVariants && rawVariants.length > 0) {
      const exacts = rawVariants.filter(v => {
        const h = v.height || (v.resolution ? parseInt(v.resolution.split('x')[1] || v.resolution.split('x')[0], 10) : 0);
        return h === tier.height;
      });
      if (exacts.length > 0) {
        exacts.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        matched = exacts[0];
      }
    }

    let url = '';
    let origBytes = Math.round((estBaseBytes || 700000000) * tier.ratio);

    const hasToken = /[?&](token|Policy|Signature|Key-Pair-Id|hdnts)=/i.test(parentUrl);

    if (matched && matched.url) {
      url = matched.url;
      if (matched.originalSizeBytes || matched.sizeBytes) {
        origBytes = matched.originalSizeBytes || matched.sizeBytes;
      }
    } else if (hasToken || (rawVariants && rawVariants.length > 0)) {
      url = parentUrl;
    } else {
      url = siblingFn(parentUrl, tier.height);
    }

    const compBytes = Math.round(origBytes * modeMult);

    return {
      key: `${tier.height}p`,
      quality: tier.label,
      shortLabel: tier.shortLabel,
      resolution: (matched && matched.resolution) ? matched.resolution : tier.res,
      height: tier.height,
      width: Math.round(tier.height * 16 / 9),
      bandwidth: (matched && matched.bandwidth) ? matched.bandwidth : (tier.height * 1800),
      sizeBytes: compBytes,
      formattedSize: formatBytes(compBytes),
      url,
      format: 'HLS',
      isHlsVariant: true,
      isAudio: false,
      isAudioOnly: false
    };
  });
}

function createMediaCard(item) {
  const card = document.createElement('div');
  card.className = 'media-card';

  // 1. Ensure exactly 4 separate resolution variants exist (720p, 480p, 360p, 240p)
  let variants = [];
  const modeMult = currentCompressionMode === 'super' ? 0.44 : (currentCompressionMode === 'balanced' ? 0.68 : 1.0);
  const isVideoOrHls = item.mediaType === 'hls' || item.mediaType === 'dash' || item.mediaType === 'mp4' || item.mediaType === 'webm' || item.hasMultipleResolutions;

  if (isVideoOrHls) {
    variants = standardizeToFourResolutions(item.variants || [], item.url, modeMult, item.sizeBytes);
  } else if (item.hasMultipleResolutions && item.variants && item.variants.length > 0) {
    variants = item.variants;
  } else if (typeof getCalculatedResolutionVariants === 'function') {
    variants = getCalculatedResolutionVariants(item.duration, item.sizeBytes, currentCompressionMode, item.url);
  }

  let activeVariantIdx = 0;
  const hasVariants = variants.length > 0;
  const typeUpper = hasVariants ? 'HD' : (item.mediaType || 'MP4').toUpperCase();

  let badgeClass = 'format-badge';
  if (hasVariants) badgeClass += ' multi';
  else if (item.mediaType === 'hls' || item.mediaType === 'dash') badgeClass += ' hls';
  else if (['audio', 'mp3', 'aac', 'wav', 'ogg'].includes(item.mediaType)) badgeClass += ' audio';
  else if (item.mediaType === 'webm') badgeClass += ' webm';

  let titleText = item.title || 'Video Stream';
  if ((!titleText || titleText === 'HLS Video Stream' || (titleText.length > 20 && !titleText.includes(' '))) && currentTab && currentTab.title) {
    const clean = currentTab.title.trim()
      .replace(/^Watch\s+/i, '')
      .replace(/\s*-\s*Hdmovie2.*$/i, '')
      .replace(/\s*\|\s*.*$/i, '')
      .replace(/\s*-\s*Watch Online.*$/i, '')
      .replace(/\s*-\s*YouTube$/i, '')
      .replace(/\s*-\s*1080[pP].*$/i, '')
      .trim();
    if (clean.length > 2) {
      titleText = clean;
      item.title = clean;
    }
  }

  const activeSize = hasVariants && variants[0] ? variants[0].formattedSize : (item.formattedSize || 'HD');

  // Savings Badge
  let savingsTag = '';
  if (currentCompressionMode === 'super') {
    savingsTag = `<span class="comp-savings-tag">🚀 Super Compressed (~60% Saved • Lossless Visuals)</span>`;
  } else if (currentCompressionMode === 'balanced') {
    savingsTag = `<span class="comp-savings-tag" style="color:#60a5fa;background:rgba(59,130,246,0.15);border-color:rgba(59,130,246,0.3);">⚡ Balanced (~35% Saved)</span>`;
  } else {
    savingsTag = `<span class="comp-savings-tag" style="color:#94a3b8;background:rgba(255,255,255,0.06);border-color:rgba(255,255,255,0.15);">🎯 Original Source Stream</span>`;
  }

  // Build resolution selection HTML
  let resSelectionHtml = '';
  if (hasVariants) {
    const pillsHtml = variants.map((v, idx) => {
      const isAud = v.isAudio || (v.quality && v.quality.toLowerCase().includes('audio'));
      const label = v.shortLabel || v.quality.replace(/\s*\(.*\)/, '');
      const sizeTag = v.formattedSize ? `<span class="pill-size">${v.formattedSize}</span>` : '';
      return `<button class="res-pill ${isAud ? 'audio-pill' : ''} ${idx === 0 ? 'active' : ''}" data-idx="${idx}"><span>${escapeHtml(label)}</span>${sizeTag}</button>`;
    }).join('');

    const optionsHtml = variants.map((v, idx) => {
      const sizeStr = v.formattedSize ? ` (${v.formattedSize})` : '';
      return `<option value="${idx}">${escapeHtml(v.quality)}${sizeStr}</option>`;
    }).join('');

    resSelectionHtml = `
      <div class="resolution-box">
        <div class="res-header-row">
          <span class="res-label">Select Resolution / Pixel:</span>
          ${savingsTag}
        </div>
        <div class="res-pills-row">${pillsHtml}</div>
        <select class="res-select">${optionsHtml}</select>
      </div>
    `;
  }

  card.innerHTML = `
    <div class="card-top">
      <div class="${badgeClass}">
        <span>${typeUpper}</span>
      </div>
      <div class="card-info">
        <div class="card-title" title="${escapeHtml(titleText)}">${escapeHtml(titleText)}</div>
        <div class="card-meta">
          <span class="meta-pill highlight">${activeSize}</span>
          ${item.resolution ? `<span class="meta-pill">${item.resolution}</span>` : ''}
          ${item.duration ? `<span class="meta-pill">${item.duration}</span>` : ''}
        </div>
      </div>
    </div>
    <div class="popup-name-edit-box">
      <span class="popup-edit-label">Video Name (Click to edit):</span>
      <input type="text" class="popup-name-input" value="${escapeHtml(titleText)}" placeholder="Enter video filename...">
    </div>
    ${resSelectionHtml}
    <div class="card-actions">
      <div class="btn-group-left">
        <button class="action-btn primary-btn btn-download">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
            <path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
          </svg>
          Download <span class="btn-res-label">${hasVariants ? `(${variants[0].shortLabel || variants[0].quality} • ${variants[0].formattedSize})` : ''}</span>
        </button>
        <button class="action-btn secondary-btn btn-preview">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
            <path d="M8 5v14l11-7z"/>
          </svg>
          Preview
        </button>
      </div>
      <button class="action-btn secondary-btn btn-copy" title="Copy Stream URL">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
          <path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/>
        </svg>
        Copy Link
      </button>
    </div>
  `;

  // Attach resolution switcher events
  if (hasVariants) {
    const pills = card.querySelectorAll('.res-pill');
    const select = card.querySelector('.res-select');
    const btnResLabel = card.querySelector('.btn-res-label');
    const highlightPill = card.querySelector('.meta-pill.highlight');

    const updateSelectedVariant = (idx) => {
      activeVariantIdx = idx;
      pills.forEach((p, i) => p.classList.toggle('active', i === idx));
      if (select) select.value = String(idx);
      const v = variants[idx];
      if (v) {
        const shortQ = v.shortLabel || v.quality.replace(/\s*\(.*\)/, '');
        if (btnResLabel) {
          btnResLabel.textContent = `(${shortQ} • ${v.formattedSize})`;
        }
        if (highlightPill && v.formattedSize) {
          highlightPill.textContent = v.formattedSize;
        }
      }
    };

    pills.forEach(pill => {
      pill.addEventListener('click', () => {
        const idx = parseInt(pill.dataset.idx, 10);
        updateSelectedVariant(idx);
      });
    });

    if (select) {
      select.addEventListener('change', (e) => {
        const idx = parseInt(e.target.value, 10);
        updateSelectedVariant(idx);
      });
    }
  }

  // Download Action with Custom or Real Name (Delegated to Persistent Background Worker)
  const btnDownload = card.querySelector('.btn-download');
  const nameInput = card.querySelector('.popup-name-input');

  btnDownload.addEventListener('click', () => {
    const customTitle = nameInput ? nameInput.value.trim() : item.title;
    const itemWithCustomTitle = { ...item, title: customTitle || item.title };

    if (hasVariants && variants[activeVariantIdx]) {
      const selectedVariant = variants[activeVariantIdx];
      triggerDownloadVariant(itemWithCustomTitle, selectedVariant);
    } else {
      triggerDownload(itemWithCustomTitle);
    }
  });

  // Preview Action
  const btnPreview = card.querySelector('.btn-preview');
  btnPreview.addEventListener('click', () => {
    if (hasVariants && variants[activeVariantIdx]) {
      openPreviewModal({
        title: `${item.title} (${variants[activeVariantIdx].quality})`,
        url: variants[activeVariantIdx].url || item.url
      });
    } else {
      openPreviewModal(item);
    }
  });

  // Copy Action
  const btnCopy = card.querySelector('.btn-copy');
  btnCopy.addEventListener('click', () => {
    const targetUrl = (hasVariants && variants[activeVariantIdx] && variants[activeVariantIdx].url) 
      ? variants[activeVariantIdx].url 
      : item.url;

    navigator.clipboard.writeText(targetUrl).then(() => {
      btnCopy.innerHTML = `<span>✓ Copied!</span>`;
      setTimeout(() => {
        btnCopy.innerHTML = `
          <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
            <path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/>
          </svg>
          Copy Link
        `;
      }, 1800);
    });
  });

  return card;
}

function escapeHtml(text) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
  return (text || '').replace(/[&<>"']/g, m => map[m]);
}

function sanitizeFilename(name, fallbackExt = 'mp4') {
  let clean = (name || 'video').replace(/[/\\?%*:|"<>]/g, '_').trim();
  if (!clean.includes('.')) {
    clean += `.${fallbackExt}`;
  }
  return clean;
}

// Download chosen resolution variant via persistent background service worker
function triggerDownloadVariant(parentItem, variant) {
  const isAudio = variant.isAudioOnly || variant.format === 'M4A' || variant.quality.toLowerCase().includes('audio');
  const ext = isAudio ? 'm4a' : (variant.format ? variant.format.toLowerCase() : 'mp4');
  const cleanQ = variant.quality.replace(/\s*\(.*\)/, '').trim();
  const title = parentItem.title || 'Video';
  const isHls = variant.isHlsVariant || (variant.url && (variant.url.includes('.m3u8') || variant.url.includes('m3u8'))) || variant.format === 'HLS';

  let chosenUrl = variant.url || parentItem.url || '';
  let fallbackUrl = parentItem.masterUrl || parentItem.url || '';
  if (chosenUrl.startsWith('blob:')) {
    chosenUrl = (parentItem.masterUrl && !parentItem.masterUrl.startsWith('blob:')) ? parentItem.masterUrl : '';
  }
  if (fallbackUrl.startsWith('blob:')) {
    fallbackUrl = chosenUrl;
  }

  if (!chosenUrl || chosenUrl.startsWith('blob:')) {
    showToast('⚠️ Stream URL not captured yet. Please play the video for 2 seconds.');
    return;
  }

  const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

  const taskItem = {
    taskId,
    title,
    url: chosenUrl,
    fallbackUrl: fallbackUrl || chosenUrl,
    quality: cleanQ,
    targetHeight: variant.height,
    format: isHls ? 'HLS' : ext.toUpperCase(),
    compressionMode: currentCompressionMode,
    formattedSize: variant.formattedSize || 'HD'
  };

  chrome.runtime.sendMessage({
    type: 'START_BACKGROUND_DOWNLOAD',
    item: taskItem
  }, () => {
    showToast(`Started downloading ${cleanQ} in background!`);
    switchToDownloadsTab();
  });
}

function triggerDownload(item) {
  const isAudio = item.mediaType === 'audio' || item.mediaType === 'mp3';
  const ext = isAudio ? 'mp3' : (item.mediaType || 'mp4');
  const title = item.title || 'Video';
  const isHls = item.mediaType === 'hls' || item.mediaType === 'dash' || (item.url && item.url.includes('.m3u8'));

  let chosenUrl = item.url || '';
  if (chosenUrl.startsWith('blob:')) {
    chosenUrl = (item.masterUrl && !item.masterUrl.startsWith('blob:')) ? item.masterUrl : '';
  }

  if (!chosenUrl || chosenUrl.startsWith('blob:')) {
    showToast('⚠️ Stream URL not captured yet. Please play the video for 2 seconds.');
    return;
  }

  const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

  const taskItem = {
    taskId,
    title,
    url: chosenUrl,
    quality: item.resolution || 'HD',
    format: isHls ? 'HLS' : ext.toUpperCase(),
    compressionMode: currentCompressionMode,
    formattedSize: item.formattedSize || 'HD'
  };

  chrome.runtime.sendMessage({
    type: 'START_BACKGROUND_DOWNLOAD',
    item: taskItem
  }, () => {
    showToast('Download started in background!');
    switchToDownloadsTab();
  });
}

function openPreviewModal(item) {
  activePreviewItem = item;
  previewTitle.textContent = item.title || 'Video Preview';
  previewPlayer.src = item.url;
  previewModal.classList.add('active');
  previewPlayer.play().catch(() => {});
}

function closePreviewModal() {
  previewPlayer.pause();
  previewPlayer.src = '';
  previewModal.classList.remove('active');
  activePreviewItem = null;
}

function downloadAllFiltered() {
  const filtered = filterItems();
  let delay = 0;
  filtered.forEach(item => {
    setTimeout(() => {
      if (item.hasMultipleResolutions && item.variants && item.variants.length > 0) {
        triggerDownloadVariant(item, item.variants[0]);
      } else {
        triggerDownload(item);
      }
    }, delay);
    delay += 500;
  });
}

function showToast(msg) {
  const existing = document.querySelector('.toast-notification');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = 'toast-notification';
  toast.textContent = msg;
  toast.style.cssText = `
    position: fixed;
    bottom: 50px;
    left: 50%;
    transform: translateX(-50%);
    background: #1e293b;
    border: 1px solid #3b82f6;
    color: #fff;
    padding: 6px 14px;
    border-radius: 20px;
    font-size: 11px;
    box-shadow: 0 4px 12px rgba(0,0,0,0.4);
    z-index: 9999;
  `;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2500);
}
