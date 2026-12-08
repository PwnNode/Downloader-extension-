/**
 * Video DownloadHelper - Background Service Worker
 * Sniffs network requests, bypasses 403 Forbidden via declarativeNetRequest rules,
 * parses multi-resolution HLS manifests, maintains real tab titles, and runs
 * full background stream downloads with persistent chunk caching, pause/resume, and queueing.
 */

try {
  importScripts(
    '../lib/mux.min.js',
    '../lib/chunk-db.js',
    '../lib/hls-parser.js',
    '../lib/video-compressor.js'
  );
} catch (e) {
  console.warn('[Background] importScripts error:', e);
}

// In-memory tab media store: tabId -> Map<id, MediaItem>
const tabMediaCache = new Map();

// Active declarativeNetRequest rules: domain -> ruleId
const activeDnrRules = new Map();
let nextDnrRuleId = 1000;

// Persistent background download queue: taskId -> task
const downloadTasks = new Map();
const activeDownloaders = new Map();

// Restore tasks on background worker startup
chrome.storage.local.get(['vdh_download_tasks'], (res) => {
  if (res && res.vdh_download_tasks) {
    for (const [id, t] of Object.entries(res.vdh_download_tasks)) {
      if (t.status === 'downloading' || t.status === 'queued') {
        t.status = 'paused';
      }
      downloadTasks.set(id, t);
    }
  }
});

let lastSaveStorageTime = 0;
function saveTasksToStorage(force = false) {
  const now = Date.now();
  if (!force && now - lastSaveStorageTime < 1200) {
    return;
  }
  lastSaveStorageTime = now;
  const obj = {};
  for (const [id, t] of downloadTasks.entries()) {
    const cleanTask = { ...t, objectUrl: null };
    obj[id] = cleanTask;
  }
  try {
    chrome.storage.local.set({ vdh_download_tasks: obj });
  } catch (e) {}
}

let lastBroadcastTime = 0;
function broadcastTaskProgress(task, force = false) {
  if (!task) return;
  const now = Date.now();
  if (!force && task.status === 'downloading' && now - lastBroadcastTime < 200) {
    return;
  }
  lastBroadcastTime = now;

  // 1. Send to extension popup / views
  try {
    chrome.runtime.sendMessage({
      type: 'DOWNLOAD_TASK_PROGRESS',
      task
    }, () => {
      if (chrome.runtime.lastError) {}
    });
  } catch (e) {}

  // 2. Send to content scripts (all active http/https tabs including Classplus)
  try {
    chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, (tabs) => {
      if (chrome.runtime.lastError || !tabs) return;
      for (const t of tabs) {
        if (t.id && t.id > 0) {
          try {
            chrome.tabs.sendMessage(t.id, {
              type: 'DOWNLOAD_TASK_PROGRESS',
              task
            }, () => {
              if (chrome.runtime.lastError) {}
            });
          } catch (err) {}
        }
      }
    });
  } catch (e) {}
}

function sanitizeFilename(name, fallbackExt = 'mp4') {
  let clean = (name || 'video').replace(/[/\\?%*:|"<>]/g, '_').trim();
  const ext = fallbackExt.replace(/^\./, '');
  if (!new RegExp(`\\.${ext}$`, 'i').test(clean)) {
    clean += `.${ext}`;
  }
  return clean;
}

// Registry to track desired filenames for downloads initiated by the extension
const pendingDownloadFilenames = new Map();

function registerPendingFilename(key, filename) {
  if (!key || !filename) return;
  if (pendingDownloadFilenames.size > 200) {
    const firstKey = pendingDownloadFilenames.keys().next().value;
    pendingDownloadFilenames.delete(firstKey);
  }
  pendingDownloadFilenames.set(key, filename);
}

function formatDownloadFilename(title, quality, fallbackExt = 'mp4') {
  let cleanTitle = (title || 'Video')
    .replace(/[/\\?%*:|"<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanTitle || cleanTitle.toLowerCase() === 'content store') {
    cleanTitle = 'Lecture Video';
  }

  const q = (quality || '').trim();
  if (q && !cleanTitle.toLowerCase().includes(q.toLowerCase())) {
    cleanTitle = `${cleanTitle} - ${q}`;
  }

  return sanitizeFilename(cleanTitle, fallbackExt);
}

// Intercept browser filename determination to ensure Edge and Chrome always use
// the real video title in Save As dialogs, download shelves, and disk paths (not blob GUIDs like 81761abc...)
if (chrome.downloads && chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    try {
      let desired = pendingDownloadFilenames.get(item.url) || 
                    pendingDownloadFilenames.get(item.id) ||
                    (item.finalUrl && pendingDownloadFilenames.get(item.finalUrl));

      if (!desired) {
        for (const task of downloadTasks.values()) {
          if (task.downloadId === item.id || 
              (task.blobUrl && task.blobUrl === item.url) || 
              (task.url && task.url === item.url)) {
            desired = formatDownloadFilename(task.title, task.quality, 'mp4');
            break;
          }
        }
      }

      if (desired) {
        suggest({ filename: desired, conflictAction: 'uniquify' });
        return;
      }
    } catch (err) {
      console.error('[VDH] Error in onDeterminingFilename:', err);
    }
    suggest();
  });
}

// Cleanup pending filenames after downloads finish
if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
      setTimeout(() => {
        pendingDownloadFilenames.delete(delta.id);
      }, 30000);
    }
  });
}

let offscreenCreatingPromise = null;

async function ensureOffscreenDocument() {
  if (offscreenCreatingPromise) {
    await offscreenCreatingPromise;
    return;
  }

  try {
    if (chrome.runtime.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT']
      });
      if (contexts && contexts.length > 0) return;
    } else if (chrome.offscreen && chrome.offscreen.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return;
    }
  } catch (e) {}

  if (chrome.offscreen && chrome.offscreen.createDocument) {
    offscreenCreatingPromise = (async () => {
      try {
        await chrome.offscreen.createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Create Blob URL for saving assembled video files to Downloads'
        });
        await new Promise(r => setTimeout(r, 150));
      } catch (err) {
        if (!err.message || !err.message.includes('Only a single offscreen document')) {
          console.warn('[Background] offscreen create error:', err);
        }
      } finally {
        offscreenCreatingPromise = null;
      }
    })();

    await offscreenCreatingPromise;
  }
}

async function requestBlobUrlFromOffscreen(taskId, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    await ensureOffscreenDocument();
    try {
      const res = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'CREATE_BLOB_URL',
          taskId
        }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (response && response.success && response.blobUrl) {
            resolve(response.blobUrl);
          } else {
            reject(new Error((response && response.error) || 'Failed to create Blob URL in offscreen document'));
          }
        });
      });
      return res;
    } catch (err) {
      if (attempt === retries - 1) throw err;
      await new Promise(r => setTimeout(r, 250));
    }
  }
  throw new Error('Unable to create Blob URL in offscreen document');
}

// Sequential Download Queue Helpers
function isAnyTaskRunning() {
  for (const t of downloadTasks.values()) {
    if (t.status === 'downloading' || t.status === 'transmuxing') {
      return true;
    }
  }
  return false;
}

function checkAndStartNextQueuedTask() {
  if (isAnyTaskRunning()) {
    return; // Already one task actively downloading, wait for it
  }

  // Find oldest task with status === 'queued'
  let nextTask = null;
  for (const t of downloadTasks.values()) {
    if (t.status === 'queued') {
      if (!nextTask || (t.createdAt || 0) < (nextTask.createdAt || 0)) {
        nextTask = t;
      }
    }
  }

  if (nextTask) {
    executeBackgroundDownloadTask(nextTask);
  }
}

function enqueueDownloadTask(item) {
  const taskId = item.taskId || item.id || ('task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
  const quality = item.quality || 'HD';
  const format = item.format || 'HLS';
  const compressionMode = item.compressionMode || 'super';
  const title = item.title || 'Video Stream';

  let streamUrl = item.url || '';
  let fallbackUrl = item.fallbackUrl || item.masterUrl || item.parentUrl || '';

  // Recover from invalid blob URLs using cached network streams
  if (!streamUrl || streamUrl.startsWith('blob:')) {
    let candidate = null;
    for (const items of tabMediaCache.values()) {
      const list = Array.from(items.values()).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      for (const it of list) {
        if (it.url && it.url.includes('.m3u8') && !it.url.startsWith('blob:')) {
          if (it.title && item.title && (it.title.toLowerCase().includes(item.title.toLowerCase()) || item.title.toLowerCase().includes(it.title.toLowerCase()))) {
            candidate = it;
            break;
          }
          if (!candidate && (!item.title || item.title === 'Video Stream' || item.title === 'Lecture Video')) {
            candidate = it;
          }
        }
      }
      if (candidate) break;
    }
    if (candidate) {
      streamUrl = candidate.masterUrl || candidate.url;
      fallbackUrl = streamUrl;
    }
  }

  if (fallbackUrl && fallbackUrl.startsWith('blob:')) {
    fallbackUrl = (!streamUrl || streamUrl.startsWith('blob:')) ? '' : streamUrl;
  }

  let task = downloadTasks.get(taskId);
  const alreadyRunning = isAnyTaskRunning();

  if (!task) {
    task = {
      id: taskId,
      taskId: taskId,
      title,
      url: streamUrl,
      fallbackUrl: fallbackUrl || streamUrl,
      targetHeight: item.targetHeight || 0,
      quality,
      format,
      compressionMode,
      status: alreadyRunning ? 'queued' : 'downloading',
      percent: alreadyRunning ? 0 : 5,
      completedSegments: 0,
      totalSegments: 0,
      downloadedMB: '0 MB',
      estimatedTotalMB: item.formattedSize || 'Calculating...',
      downloadId: null,
      createdAt: Date.now(),
      error: null,
      message: alreadyRunning ? 'Queued (Waiting for previous download to finish...)' : 'Starting download...'
    };
    downloadTasks.set(taskId, task);
  } else {
    task.title = title;
    if (streamUrl && !streamUrl.startsWith('blob:')) task.url = streamUrl;
    if (fallbackUrl && !fallbackUrl.startsWith('blob:')) task.fallbackUrl = fallbackUrl;
    if (item.targetHeight) task.targetHeight = item.targetHeight;
    task.error = null;
    if (alreadyRunning && task.status !== 'downloading' && task.status !== 'transmuxing') {
      task.status = 'queued';
      task.message = 'Queued (Waiting for previous download to finish...)';
    } else {
      task.status = 'downloading';
      task.message = 'Starting download...';
    }
  }

  saveTasksToStorage();
  broadcastTaskProgress(task);

  if (!alreadyRunning) {
    executeBackgroundDownloadTask(task);
  }

  return task;
}

async function executeBackgroundDownloadTask(task) {
  const taskId = task.id;
  task.status = 'downloading';
  task.error = null;
  saveTasksToStorage();
  broadcastTaskProgress(task);

  // If direct file download (non-HLS)
  if (task.format !== 'HLS' && !task.url.includes('.m3u8')) {
    const filename = formatDownloadFilename(task.title, task.quality, 'mp4');
    task.filename = filename;
    registerPendingFilename(task.url, filename);

    chrome.downloads.download({
      url: task.url,
      filename,
      saveAs: false
    }, (downloadId) => {
      if (downloadId) {
        task.downloadId = downloadId;
        registerPendingFilename(downloadId, filename);
      }
      if (chrome.runtime.lastError) {
        task.status = 'error';
        task.error = chrome.runtime.lastError.message;
        task.message = 'Error: ' + task.error;
      } else {
        task.status = 'completed';
        task.percent = 100;
        task.downloadId = downloadId;
        task.message = 'Finished! Saved to Downloads.';
      }
      saveTasksToStorage();
      broadcastTaskProgress(task);
      checkAndStartNextQueuedTask();
    });
    return task;
  }

  // HLS stream background download
  try {
    // Guard against invalid blob URLs (service workers cannot fetch web page blob URLs)
    if (!task.url || task.url.startsWith('blob:')) {
      let recovered = '';
      for (const items of tabMediaCache.values()) {
        const list = Array.from(items.values()).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        for (const it of list) {
          if (it.url && it.url.includes('.m3u8') && !it.url.startsWith('blob:')) {
            recovered = it.masterUrl || it.url;
            break;
          }
        }
        if (recovered) break;
      }
      if (recovered) {
        task.url = recovered;
        task.fallbackUrl = recovered;
      } else {
        throw new Error('Video stream manifest not detected yet. Please play the video for 2 seconds to capture stream.');
      }
    }

    if (task.fallbackUrl && task.fallbackUrl.startsWith('blob:')) {
      task.fallbackUrl = task.url;
    }

    // Ensure Anti-403 & CORS rules for Classplus are active before fetching manifest
    try {
      const u = new URL(task.url);
      await ensureRefererRuleForDomain(u.hostname, 'https://web.classplusapp.com/');
    } catch (e) {}

    const HlsDownloaderClass = typeof HlsDownloader !== 'undefined' ? HlsDownloader : (typeof self !== 'undefined' ? self.HlsDownloader : globalThis.HlsDownloader);
    if (!HlsDownloaderClass) {
      throw new Error('HLS Downloader engine not initialized');
    }

    const downloader = new HlsDownloaderClass({
      concurrency: 4,
      taskId,
      compressionMode: task.compressionMode,
      quality: task.quality || '',
      fallbackUrl: task.fallbackUrl || task.url
    });
    activeDownloaders.set(taskId, downloader);

    const result = await downloader.downloadStream(task.url, (prog) => {
      task.status = prog.status === 'transmuxing' ? 'transmuxing' : 'downloading';
      task.percent = prog.percent;
      task.completedSegments = prog.completed || 0;
      task.totalSegments = prog.total || 0;
      if (prog.downloadedMB) task.downloadedMB = prog.downloadedMB;
      if (prog.estimatedTotalMB) task.estimatedTotalMB = prog.estimatedTotalMB;
      task.message = prog.message;

      saveTasksToStorage();
      broadcastTaskProgress(task);
    });

    task.status = 'transmuxing';
    task.percent = 96;
    task.message = 'Saving video file to Downloads...';
    broadcastTaskProgress(task);

    const ext = result.ext || 'mp4';
    const filename = formatDownloadFilename(task.title, task.quality, ext);
    task.filename = filename;

    // Save final assembled blob to IndexedDB
    if (typeof ChunkDB !== 'undefined' && result.blob) {
      await ChunkDB.saveFinalBlob(taskId, result.blob);
    }

    // Obtain valid Blob URL created in offscreen document context
    const blobUrl = await requestBlobUrlFromOffscreen(taskId);
    task.blobUrl = blobUrl;

    // Register blob URL and original stream URL with exact sanitized filename
    registerPendingFilename(blobUrl, filename);
    if (task.url) registerPendingFilename(task.url, filename);

    // Call chrome.downloads.download from service worker
    chrome.downloads.download({
      url: blobUrl,
      filename,
      saveAs: false
    }, (downloadId) => {
      activeDownloaders.delete(taskId);
      if (downloadId) {
        task.downloadId = downloadId;
        registerPendingFilename(downloadId, filename);
      }
      if (chrome.runtime.lastError) {
        task.status = 'error';
        task.error = chrome.runtime.lastError.message;
        task.message = 'Error: ' + task.error;
      } else {
        task.status = 'completed';
        task.percent = 100;
        task.downloadId = downloadId;
        task.finalSizeMB = result.sizeMB;
        task.message = `Finished! Saved to Downloads (${result.sizeMB})`;
      }
      saveTasksToStorage();
      broadcastTaskProgress(task);
      checkAndStartNextQueuedTask();
    });

  } catch (err) {
    activeDownloaders.delete(taskId);

    // If task was cancelled or deleted by user, clean up completely and do not resurrect it
    if (!downloadTasks.has(taskId) || (err.message && err.message.includes('cancelled'))) {
      downloadTasks.delete(taskId);
      if (typeof ChunkDB !== 'undefined') {
        ChunkDB.clearTaskChunks(taskId).catch(() => {});
        ChunkDB.deleteFinalBlob(taskId).catch(() => {});
      }
      saveTasksToStorage();
      broadcastTaskProgress({ id: taskId, status: 'cancelled' });
      return;
    }

    if (err.message === 'DOWNLOAD_PAUSED' || task.status === 'paused') {
      task.status = 'paused';
      task.message = 'Paused by user (Chunks cached).';
    } else {
      task.status = 'error';
      task.error = err.message;
      task.message = 'Error: ' + err.message;
    }
    saveTasksToStorage();
    broadcastTaskProgress(task);
  }

  return task;
}

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes) || bytes <= 0) return null;
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function isRandomHash(str) {
  if (!str) return true;
  if (str.length > 20 && !str.includes(' ') && /^[A-Za-z0-9+/=_-]+$/.test(str)) {
    return true;
  }
  return false;
}

function cleanFilenameFromUrl(urlStr, fallback = 'video') {
  try {
    const u = new URL(urlStr);
    const pathParts = u.pathname.split('/').filter(Boolean);
    if (pathParts.length > 0) {
      let fname = decodeURIComponent(pathParts[pathParts.length - 1]);
      fname = fname.replace(/[?#].*$/, '');
      if (fname.length > 2 && !isRandomHash(fname)) return fname;
    }
  } catch (e) {}
  return `${fallback}_${Date.now()}`;
}

function cleanTabTitle(rawTitle) {
  if (!rawTitle) return '';
  return rawTitle.replace(/^Watch\s+/i, '')
                 .replace(/\s*-\s*Hdmovie2.*$/i, '')
                 .replace(/\s*\|\s*.*$/i, '')
                 .replace(/\s*-\s*Watch Online.*$/i, '')
                 .replace(/\s*-\s*YouTube$/i, '')
                 .replace(/\s*-\s*1080[pP].*$/i, '')
                 .replace(/[/?%*:|"<>]/g, '_')
                 .replace(/\s+/g, ' ')
                 .trim();
}

function getHeader(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name && h.name.toLowerCase() === target) {
      return h.value;
    }
  }
  return null;
}

function determineMediaType(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  const cleanUrl = (url || '').split('?')[0].toLowerCase();

  if (ct.includes('application/vnd.apple.mpegurl') || ct.includes('application/x-mpegurl') || cleanUrl.endsWith('.m3u8') || cleanUrl.includes('/playlist/')) {
    return 'hls';
  }
  if (ct.includes('application/dash+xml') || cleanUrl.endsWith('.mpd')) {
    return 'dash';
  }
  if (ct.includes('video/mp4') || cleanUrl.endsWith('.mp4') || cleanUrl.endsWith('.m4v')) {
    return 'mp4';
  }
  if (ct.includes('video/webm') || cleanUrl.endsWith('.webm')) {
    return 'webm';
  }
  if (ct.includes('video/x-flv') || cleanUrl.endsWith('.flv')) {
    return 'flv';
  }
  if (ct.includes('video/quicktime') || cleanUrl.endsWith('.mov')) {
    return 'mov';
  }
  if (ct.includes('video/x-matroska') || cleanUrl.endsWith('.mkv')) {
    return 'mkv';
  }
  if (ct.includes('audio/mpeg') || ct.includes('audio/mp3') || cleanUrl.endsWith('.mp3')) {
    return 'mp3';
  }
  if (ct.includes('audio/aac') || ct.includes('audio/m4a') || cleanUrl.endsWith('.m4a') || cleanUrl.endsWith('.aac')) {
    return 'aac';
  }
  if (ct.includes('audio/wav') || cleanUrl.endsWith('.wav')) {
    return 'wav';
  }
  if (ct.includes('audio/ogg') || cleanUrl.endsWith('.ogg')) {
    return 'ogg';
  }
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  return null;
}

function getQualityLabelFromHeight(h) {
  const height = parseInt(h, 10);
  if (!height) return 'HD';
  if (height >= 2160) return '4K (2160p)';
  if (height >= 1440) return '2K (1440p)';
  if (height >= 1080) return '1080p (Full HD)';
  if (height >= 720) return '720p (HD)';
  if (height >= 480) return '480p (SD)';
  if (height >= 360) return '360p';
  if (height >= 240) return '240p';
  return `${height}p`;
}

function resolveUrl(rel, base) {
  try {
    return new URL(rel, base).href;
  } catch (e) {
    return rel;
  }
}

/**
 * Universal Anti-403 Forbidden Protection:
 * Automatically injects Referer and Origin headers using declarativeNetRequest
 */
async function ensureRefererRuleForDomain(domain, refererUrl) {
  if (!chrome.declarativeNetRequest || !domain) return;
  try {
    const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
    let ruleId = activeDnrRules.get(domain);

    const foundRule = existingRules.find(r => r.condition && (
      r.condition.urlFilter === `||${domain}*` ||
      r.condition.urlFilter === `||${domain}` ||
      (r.condition.requestDomains && r.condition.requestDomains.includes(domain))
    ));
    if (foundRule) {
      ruleId = foundRule.id;
      activeDnrRules.set(domain, ruleId);
    } else if (!ruleId) {
      const maxId = existingRules.reduce((max, r) => Math.max(max, r.id), 1000);
      ruleId = Math.max(nextDnrRuleId++, maxId + 1);
      activeDnrRules.set(domain, ruleId);
    }

    const ref = (refererUrl && !refererUrl.includes('cloudfront.net') && !refererUrl.includes('amazonaws.com') && !refererUrl.includes('akamai-cdn') && !refererUrl.startsWith('blob:'))
      ? refererUrl 
      : 'https://web.classplusapp.com/';

    // Modify request headers (Referer) to bypass 403 Forbidden without breaking CORS
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 2,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              { header: 'Referer', operation: 'set', value: ref }
            ]
          },
          condition: {
            requestDomains: [domain],
            resourceTypes: ['xmlhttprequest', 'media', 'other', 'main_frame', 'sub_frame']
          }
        }
      ]
    });
  } catch (err) {
    console.warn('[DNR] Rule error for domain:', domain, err);
  }
}

try {
  globalThis.ensureRefererRuleForDomain = ensureRefererRuleForDomain;
} catch (e) {}

// Parse HLS Master Playlist into variants with resolutions
function parseMasterPlaylistVariants(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
      const info = lines[i];
      const nextLine = lines[i + 1];

      if (nextLine && !nextLine.startsWith('#')) {
        const resMatch = info.match(/RESOLUTION=(\d+x(\d+))/i);
        const bwMatch = info.match(/BANDWIDTH=(\d+)/i);
        const nameMatch = info.match(/NAME="([^"]+)"/i);

        const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
        const resolution = resMatch ? resMatch[1] : '';
        const height = resMatch ? resMatch[2] : (nameMatch ? nameMatch[1].replace(/\D/g, '') : '');
        const quality = height ? getQualityLabelFromHeight(height) : (nameMatch ? nameMatch[1] : `${Math.round(bandwidth / 1000)}k`);

        // Super Compressor estimated size (~60% smaller, calibrated for high-efficiency)
        const estDuration = 7200; // 2 hour baseline
        const rawBytes = bandwidth > 0 ? Math.round((bandwidth / 8) * estDuration) : (parseInt(height, 10) >= 1080 ? 1800000000 : 700000000);
        const superBytes = Math.round(rawBytes * 0.44);

        variants.push({
          quality,
          shortLabel: height ? `${height}p` : quality,
          resolution,
          height: parseInt(height || '0', 10),
          bandwidth,
          url: resolveUrl(nextLine, baseUrl),
          format: 'HLS',
          isHlsVariant: true,
          sizeBytes: superBytes,
          formattedSize: formatBytes(superBytes),
          originalSizeBytes: rawBytes,
          originalFormattedSize: formatBytes(rawBytes)
        });
      }
    }
  }

  if (variants.length > 0) {
    // Sort highest resolution first, and for the same resolution, highest bandwidth first!
    variants.sort((a, b) => {
      const hA = a.height || 0;
      const hB = b.height || 0;
      if (hB !== hA) return hB - hA;
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });

    // Deduplicate: Keep only the highest-bitrate variant for each resolution tier
    // so 480p and 360p always use the crystal-clear rendition, never the starved/blurry one!
    const seenHeights = new Set();
    const unique = [];
    for (const v of variants) {
      const h = v.height || 0;
      if (!seenHeights.has(h)) {
        seenHeights.add(h);
        unique.push(v);
      }
    }
    return unique;
  }
  return variants;
}

function updateTabBadge(tabId) {
  if (!tabId || tabId < 0) return;
  const items = tabMediaCache.get(tabId);
  const count = items ? items.size : 0;
  
  chrome.action.setBadgeText({
    tabId,
    text: count > 0 ? String(count) : ''
  });

  chrome.action.setBadgeBackgroundColor({
    tabId,
    color: '#2563EB'
  });
}

function addMediaItem(tabId, item) {
  if (!tabId || tabId < 0) return;
  if (!tabMediaCache.has(tabId)) {
    tabMediaCache.set(tabId, new Map());
  }

  const map = tabMediaCache.get(tabId);
  const key = item.id || (item.url ? item.url.split('?')[0] : String(Date.now()));

  let finalItem = item;
  if (map.has(key)) {
    const existing = map.get(key);
    finalItem = {
      ...existing,
      ...item,
      variants: (item.variants && item.variants.length > 0) ? item.variants : existing.variants,
      hasMultipleResolutions: item.hasMultipleResolutions || existing.hasMultipleResolutions,
      sizeBytes: item.sizeBytes || existing.sizeBytes,
      formattedSize: item.formattedSize || existing.formattedSize,
      resolution: item.resolution || existing.resolution,
      title: (existing.title && existing.title !== 'Media File' && !isRandomHash(existing.title)) ? existing.title : item.title,
      timestamp: Date.now()
    };
  } else {
    finalItem = { ...item, timestamp: Date.now() };
  }
  map.set(key, finalItem);

  updateTabBadge(tabId);

  // Real-time broadcast to active tab so content script instantly binds new stream to the active video!
  try {
    chrome.tabs.sendMessage(tabId, {
      type: 'STREAM_DETECTED_BY_BACKGROUND',
      item: finalItem
    }).catch(() => {});
  } catch (e) {}
}

// 1. Listen for Network Requests with media headers
chrome.webRequest.onHeadersReceived.addListener(
  async (details) => {
    if (details.tabId < 0) return;
    const url = details.url;

    if (/doubleclick|googlesyndication|google-analytics|scorecardresearch|analytics/i.test(url)) {
      return;
    }

    const contentType = getHeader(details.responseHeaders, 'Content-Type') || '';
    const contentLength = getHeader(details.responseHeaders, 'Content-Length');
    const contentDisposition = getHeader(details.responseHeaders, 'Content-Disposition');

    const mediaType = determineMediaType(contentType, url);
    if (!mediaType) return;

    // Fetch tab info to get real movie/video title
    let pageTitle = '';
    try {
      const tab = await chrome.tabs.get(details.tabId);
      if (tab && tab.title) {
        pageTitle = cleanTabTitle(tab.title);
      }
    } catch (e) {}

    // Handle HLS playlists: fetch and parse variants with Anti-403 protection
    if (mediaType === 'hls') {
      try {
        const urlObj = new URL(url);
        await ensureRefererRuleForDomain(urlObj.hostname, `${urlObj.origin}/`);

        const res = await fetch(url);
        if (res.ok) {
          const text = await res.text();
          if (text.includes('#EXT-X-STREAM-INF')) {
            const variants = parseMasterPlaylistVariants(text, url);
            if (variants.length > 0) {
              const multiItem = {
                id: btoa(encodeURIComponent(url.split('?')[0])).replace(/=/g, '').slice(0, 32),
                url,
                masterUrl: url,
                title: pageTitle || cleanFilenameFromUrl(url, 'HLS Video Stream'),
                mediaType: 'hls',
                sourceType: 'NETWORK_HLS_MASTER',
                hasMultipleResolutions: true,
                variants,
                tabId: details.tabId,
                timestamp: Date.now()
              };
              addMediaItem(details.tabId, multiItem);
              return;
            }
          } else if (text.includes('#EXTM3U') || text.includes('#EXTINF:')) {
            // Direct media playlist (e.g. 720p_000.m3u8, 720p.m3u8, prog_index.m3u8)
            const siblingFn = typeof deriveSiblingUrl === 'function' ? deriveSiblingUrl : (typeof self !== 'undefined' && self.deriveSiblingUrl ? self.deriveSiblingUrl : ((u, h) => u));
            const hasToken = /[?&](token|Policy|Signature|Key-Pair-Id|hdnts)=/i.test(url);
            const estBaseBytes = contentLength ? parseInt(contentLength, 10) : 700000000;
            const siblingVariants = [
              { quality: '720p (HD)', shortLabel: '720p', resolution: '1280x720', height: 720, url: hasToken ? url : siblingFn(url, 720), ratio: 1.0 },
              { quality: '480p (SD - Clear Text)', shortLabel: '480p', resolution: '854x480', height: 480, url: hasToken ? url : siblingFn(url, 480), ratio: 0.50 },
              { quality: '360p (Medium - Data Saver)', shortLabel: '360p', resolution: '640x360', height: 360, url: hasToken ? url : siblingFn(url, 360), ratio: 0.30 },
              { quality: '240p (Low - Minimal Size)', shortLabel: '240p', resolution: '426x240', height: 240, url: hasToken ? url : siblingFn(url, 240), ratio: 0.15 }
            ].map(v => {
              const sBytes = Math.round(estBaseBytes * v.ratio * 0.44);
              return {
                ...v,
                format: 'HLS',
                isHlsVariant: true,
                bandwidth: v.height * 1800,
                sizeBytes: sBytes,
                formattedSize: formatBytes(sBytes)
              };
            });

            const multiItem = {
              id: btoa(encodeURIComponent(url.split('?')[0])).replace(/=/g, '').slice(0, 32),
              url,
              masterUrl: url,
              title: pageTitle || cleanFilenameFromUrl(url, 'HLS Video Stream'),
              mediaType: 'hls',
              sourceType: 'NETWORK_HLS_VARIANTS',
              hasMultipleResolutions: true,
              variants: siblingVariants,
              tabId: details.tabId,
              timestamp: Date.now()
            };
            addMediaItem(details.tabId, multiItem);
            return;
          }
        }
      } catch (e) {}
    }

    const sizeBytes = contentLength ? parseInt(contentLength, 10) : 0;
    if (sizeBytes > 0 && sizeBytes < 40960 && mediaType !== 'hls' && mediaType !== 'dash') {
      return;
    }

    let title = pageTitle;
    if (!title || title.length < 2) {
      if (contentDisposition && /filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']*)['"]?/i.test(contentDisposition)) {
        const match = contentDisposition.match(/filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']*)['"]?/i);
        if (match && match[1]) {
          title = decodeURIComponent(match[1]);
        }
      } else {
        const clean = cleanFilenameFromUrl(url, mediaType);
        title = isRandomHash(clean) ? (pageTitle || 'Video Stream') : clean;
      }
    }

    const item = {
      id: btoa(encodeURIComponent(url.split('?')[0])).replace(/=/g, '').slice(0, 32),
      url,
      title: title || 'Video Stream',
      mediaType,
      sourceType: 'NETWORK',
      contentType,
      sizeBytes,
      formattedSize: formatBytes(sizeBytes),
      tabId: details.tabId,
      timestamp: Date.now()
    };

    addMediaItem(details.tabId, item);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// 2. Tab Lifecycle Management
chrome.tabs.onRemoved.addListener((tabId) => {
  tabMediaCache.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    tabMediaCache.delete(tabId);
    updateTabBadge(tabId);
  }
});

// 3. Message Dispatcher
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const senderTabId = (sender && sender.tab) ? sender.tab.id : null;

  if (message.type === 'ENSURE_STREAM_HEADERS') {
    (async () => {
      try {
        if (message.url) {
          const u = new URL(message.url);
          const ref = message.referer || `${u.origin}/`;
          await ensureRefererRuleForDomain(u.hostname, ref);
        }
        sendResponse({ success: true });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (message.type === 'MULTI_RESOLUTION_DETECTED') {
    const tabId = senderTabId || message.tabId;
    if (tabId && message.payload) {
      const p = message.payload;
      const keyId = btoa(encodeURIComponent((p.masterUrl || p.title || p.pageUrl || String(Date.now())).split('?')[0])).replace(/=/g, '').slice(0, 32);

      const item = {
        id: keyId,
        title: p.title || 'Video Stream',
        url: p.masterUrl || (p.variants && p.variants[0] ? p.variants[0].url : ''),
        masterUrl: p.masterUrl,
        mediaType: p.mediaType || 'hls',
        sourceType: 'PAGE_SNIFFER',
        hasMultipleResolutions: true,
        variants: p.variants || [],
        duration: p.duration,
        pageUrl: p.pageUrl,
        tabId,
        timestamp: Date.now()
      };
      addMediaItem(tabId, item);
    }
    sendResponse({ received: true });
    return true;
  }

  if (message.type === 'MEDIA_DETECTED_BY_CONTENT') {
    if (senderTabId) {
      addMediaItem(senderTabId, message.item);
    }
    sendResponse({ received: true });
    return true;
  }

  if (message.type === 'GET_TAB_MEDIA') {
    const tabId = message.tabId || senderTabId;
    const mediaMap = tabMediaCache.get(tabId);
    const list = mediaMap ? Array.from(mediaMap.values()) : [];
    sendResponse({ items: list, count: list.length });
    return true;
  }

  if (message.type === 'GET_LATEST_TAB_STREAM') {
    const tabId = message.tabId || senderTabId;
    let latest = null;
    if (tabId && tabMediaCache.has(tabId)) {
      const items = Array.from(tabMediaCache.get(tabId).values());
      items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      latest = items[0] || null;
    }
    if (!latest) {
      for (const map of tabMediaCache.values()) {
        const items = Array.from(map.values());
        items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        if (items[0] && (!latest || (items[0].timestamp || 0) > (latest.timestamp || 0))) {
          latest = items[0];
        }
      }
    }
    sendResponse({ item: latest });
    return true;
  }

  if (message.type === 'CLEAR_TAB_MEDIA') {
    const tabId = message.tabId;
    if (tabId) {
      tabMediaCache.delete(tabId);
      updateTabBadge(tabId);
    }
    sendResponse({ success: true });
    return true;
  }

  // Background Download Queue Management
  if (message.type === 'START_BACKGROUND_DOWNLOAD') {
    enqueueDownloadTask(message.item);
    sendResponse({ success: true, taskId: message.item.taskId });
    return true;
  }

  if (message.type === 'PAUSE_DOWNLOAD') {
    const d = activeDownloaders.get(message.taskId);
    if (d) d.pause();
    const t = downloadTasks.get(message.taskId);
    if (t) {
      t.status = 'paused';
      t.message = 'Paused by user (Chunks cached).';
      saveTasksToStorage();
      broadcastTaskProgress(t);
    }
    checkAndStartNextQueuedTask();
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'RESUME_DOWNLOAD') {
    const t = downloadTasks.get(message.taskId);
    if (t) {
      t.error = null;
      // If task had an invalid or broken speculative URL, find the active working stream URL
      let workingUrl = t.fallbackUrl;
      if (!workingUrl || workingUrl.startsWith('blob:')) {
        for (const items of tabMediaCache.values()) {
          for (const it of items.values()) {
            if (it.url && it.url.includes('.m3u8')) {
              workingUrl = it.masterUrl || it.url;
              break;
            }
          }
          if (workingUrl) break;
        }
      }
      if (workingUrl) {
        t.url = workingUrl;
        t.fallbackUrl = workingUrl;
      }

      if (isAnyTaskRunning()) {
        t.status = 'queued';
        t.message = 'Queued (Waiting for current download to finish...)';
        saveTasksToStorage();
        broadcastTaskProgress(t);
      } else {
        executeBackgroundDownloadTask(t);
      }
    }
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'CANCEL_DOWNLOAD') {
    const taskId = message.taskId;
    const d = activeDownloaders.get(taskId);
    if (d) {
      d.abort();
      activeDownloaders.delete(taskId);
    }
    if (typeof ChunkDB !== 'undefined') {
      ChunkDB.clearTaskChunks(taskId).catch(() => {});
      ChunkDB.deleteFinalBlob(taskId).catch(() => {});
    }
    downloadTasks.delete(taskId);
    saveTasksToStorage();
    broadcastTaskProgress({ id: taskId, status: 'cancelled' });
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'CLEAR_ALL_TASKS') {
    for (const [id, d] of activeDownloaders.entries()) {
      try { d.abort(); } catch (e) {}
    }
    activeDownloaders.clear();

    for (const id of downloadTasks.keys()) {
      if (typeof ChunkDB !== 'undefined') {
        ChunkDB.clearTaskChunks(id).catch(() => {});
        ChunkDB.deleteFinalBlob(id).catch(() => {});
      }
    }
    downloadTasks.clear();
    saveTasksToStorage();
    broadcastTaskProgress({ id: 'all', status: 'cleared' });
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'GET_DOWNLOAD_TASKS') {
    sendResponse({ tasks: Array.from(downloadTasks.values()) });
    return true;
  }

  if (message.type === 'SHOW_DOWNLOAD_IN_FOLDER') {
    if (message.downloadId) {
      try {
        chrome.downloads.show(message.downloadId);
      } catch (e) {}
    }
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'OPEN_DOWNLOAD_FILE') {
    if (message.downloadId) {
      try {
        chrome.downloads.open(message.downloadId);
      } catch (e) {}
    }
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'CLEAR_COMPLETED_TASKS') {
    for (const [id, t] of downloadTasks.entries()) {
      if (t.status === 'completed' || t.status === 'error') {
        downloadTasks.delete(id);
      }
    }
    saveTasksToStorage();
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'DOWNLOAD_FILE') {
    const { url, filename } = message;
    const safeName = sanitizeFilename(filename || 'video.mp4');
    registerPendingFilename(url, safeName);
    chrome.downloads.download({
      url,
      filename: safeName,
      saveAs: true
    }, (downloadId) => {
      if (downloadId) {
        registerPendingFilename(downloadId, safeName);
      }
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ success: true, downloadId });
      }
    });
    return true;
  }

  if (message.type === 'OPEN_WELCOME_PAGE') {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
    sendResponse({ success: true });
    return true;
  }

  return true;
});

// 4. On Install / Update
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
    chrome.storage.local.set({
      vdh_settings: {
        autoPinPrompt: true,
        defaultFolder: 'VideoDownloads',
        minFileSizeKB: 50,
        hlsQualityPreference: 'highest',
        theme: 'dark'
      }
    });
  }
});
