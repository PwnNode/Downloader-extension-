/**
 * Video DownloadHelper - In-page Content Script (Isolated World)
 * Injects page sniffer, scans DOM, extracts real video titles,
 * provides live editable title renaming, real-time pixel size computation,
 * and runs in-page smooth MP4 HLS stream downloading with live progress.
 */

(function () {
  'use strict';

  if (window.__VDH_CONTENT_ISOLATED_INJECTED__) return;
  window.__VDH_CONTENT_ISOLATED_INJECTED__ = true;

  // 1. Inject page-sniffer into DOM as an additional fallback
  try {
    const s = document.createElement('script');
    s.src = chrome.runtime.getURL('content/page-sniffer.js');
    s.onload = () => s.remove();
    (document.head || document.documentElement).appendChild(s);
  } catch (e) {}

  const multiResDataMap = new Map();
  let latestMultiResPayload = null;
  const cachedUrlSizes = new Map();
  let activePopover = null;
  let activeInPageTaskId = null;
  let inPageCompressionMode = 'super'; // 'super', 'balanced', 'original'

  // Persistent resolution preference (Only resets on manual page reload F5)
  let persistentQualityKey = sessionStorage.getItem('vdh_persistent_quality') || '480p';

  // Active Lecture Tracking & Unique Stream Map (Keyed by lecture title and lecture number)
  let activeLecture = { id: null, title: null, num: null };
  const lectureStreamMap = new Map();
  let currentActiveStream = null;

  function findLectureStream(title, num) {
    const titleNumMatch = title ? String(title).match(/^(\d{1,3})\./) : null;
    const targetNum = num || (titleNumMatch ? parseInt(titleNumMatch[1], 10) : null);

    // If lecture number is known, strictly match ONLY streams belonging to that lecture number!
    if (targetNum) {
      if (lectureStreamMap.has(`num_${targetNum}`)) return lectureStreamMap.get(`num_${targetNum}`);
      for (const [k, v] of lectureStreamMap.entries()) {
        const km = k.match(/^(\d{1,3})\./);
        if (km && parseInt(km[1], 10) === targetNum) return v;
      }
      for (const payload of multiResDataMap.values()) {
        if (payload && payload.title) {
          const pm = payload.title.match(/^(\d{1,3})\./);
          if (pm && parseInt(pm[1], 10) === targetNum) return payload;
        }
      }
      return null;
    }

    if (title && lectureStreamMap.has(title)) return lectureStreamMap.get(title);

    // Exact title match only (prevents accidental matching across lectures with shared words like Noun/Class)
    if (title) {
      const cleanT = title.toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const [k, v] of lectureStreamMap.entries()) {
        const cleanK = k.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cleanK && cleanK === cleanT) return v;
      }
      for (const payload of multiResDataMap.values()) {
        if (payload && payload.title) {
          const cleanP = payload.title.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (cleanP && cleanP === cleanT) return payload;
        }
      }
    }
    return null;
  }

  function findCoursePlaylistItems() {
    const items = [];
    const elements = Array.from(document.querySelectorAll('div, li, [role="button"], a'));
    for (const el of elements) {
      // STRICT: Never match elements inside our own extension widgets!
      if (el.closest('.vdh-course-batch-widget') || el.closest('.vdh-inpage-bar') || el.closest('#vdhBatchWidget')) {
        continue;
      }
      const text = el.innerText?.trim() || '';
      const m = text.match(/^(\d{1,3})\.\s*([^\n\r]+)/);
      if (m && el.children.length <= 6 && !el.querySelector('video')) {
        const num = parseInt(m[1], 10);
        let fullLine = m[0].split('\n')[0].trim();
        const title = fullLine.replace(/\s*\d{1,2}:\d{2}(:\d{2})?.*$/, '').trim();

        if (!items.some(it => it.num === num)) {
          let clickable = el.closest('[role="button"], li, div[class*="item"], div[class*="card"], div[class*="row"]') || el;
          if (clickable.closest('.vdh-course-batch-widget') || clickable.closest('.vdh-inpage-bar')) {
            clickable = el;
          }

          let durStr = '';
          const durMatch = (el.innerText || '').match(/\b(?:(\d{1,2}):)?(\d{2}):(\d{2})\b/);
          if (durMatch) {
            durStr = durMatch[0];
          }

          let thumbSrc = '';
          const img = clickable.querySelector('img') || clickable.parentElement?.querySelector('img');
          if (img && img.src && !img.src.includes('data:image/svg')) {
            thumbSrc = img.src;
          }

          items.push({ num, title, duration: durStr, thumbSrc, element: clickable });
        }
      }
    }
    items.sort((a, b) => a.num - b.num);
    return items;
  }

  function detectCurrentPageLecture(vid) {
    // 1. Look for active/playing item in the course playlist on the webpage
    const items = findCoursePlaylistItems();
    for (const it of items) {
      if (it.element) {
        const cls = (it.element.className || '') + ' ' + (it.element.parentElement ? it.element.parentElement.className : '');
        if (/active|selected|playing|current/i.test(cls)) {
          return { num: it.num, title: it.title, id: `lecture_${it.num}` };
        }
      }
      if (vid && vid.duration && vid.duration > 15 && it.duration) {
        const tm = it.duration.match(/\b(?:(\d{1,2}):)?(\d{2}):(\d{2})\b/);
        if (tm) {
          const totalSec = parseInt(tm[1] || '0', 10) * 3600 + parseInt(tm[2] || '0', 10) * 60 + parseInt(tm[3] || '0', 10);
          if (Math.abs(totalSec - Math.round(vid.duration)) <= 4) {
            return { num: it.num, title: it.title, id: `lecture_${it.num}` };
          }
        }
      }
    }

    // 2. Look for headings or titles near the player or main area
    const candidates = Array.from(document.querySelectorAll('h1, h2, h3, h4, [class*="title"], [class*="Title"], [class*="lecture"], [class*="Header"], [class*="header"]'));
    for (const el of candidates) {
      if (el.closest && (el.closest('.vdh-inpage-bar') || el.closest('.vdh-course-batch-widget'))) continue;
      const text = (el.innerText || el.textContent || '').replace(/\s*\d{1,2}:\d{2}(:\d{2})?.*$/, '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      const m = text.match(/(?:^|\b)(\d{1,3})\.\s*(.+)/);
      if (m) {
        const num = parseInt(m[1], 10);
        const title = `${m[1]}. ${m[2]}`.trim();
        if (title && !title.toLowerCase().includes('content store')) {
          return { num, title, id: `lecture_${num}` };
        }
      }
    }

    return null;
  }

  function triggerClassplusLectureClick(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (e) {}

    const opts = { bubbles: true, cancelable: true, composed: true, view: window };
    const targets = [el, el.parentElement, el.querySelector('button, [role="button"], a, span, p, div')].filter(Boolean);
    for (const t of targets) {
      if (t.closest && (t.closest('.vdh-course-batch-widget') || t.closest('.vdh-inpage-bar') || t.closest('#vdhBatchWidget'))) continue;
      try {
        t.dispatchEvent(new MouseEvent('mousedown', opts));
        t.dispatchEvent(new MouseEvent('mouseup', opts));
        t.click();
      } catch (e) {}
    }
  }

  function formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes <= 0) return '0 MB';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
  }

  function getVariantsForMode(durationSec, knownBaseSize, mode = 'super', sourceUrl = '') {
    if (typeof window.getCalculatedResolutionVariants === 'function') {
      return window.getCalculatedResolutionVariants(durationSec, knownBaseSize, mode, sourceUrl);
    }
    const modeMult = mode === 'super' ? 0.44 : (mode === 'balanced' ? 0.68 : 1.0);
    const dur = (durationSec && isFinite(durationSec) && durationSec > 0) ? durationSec : 7200;
    const profiles = [
      { key: '720p',  label: '720p (HD)',                res: '1280x720',  kbps: mode === 'super' ? 600  : (mode === 'balanced' ? 1100 : 2000), height: 720 },
      { key: '480p',  label: '480p (SD - Clear Text)',   res: '854x480',   kbps: mode === 'super' ? 320  : (mode === 'balanced' ? 580  : 1000), height: 480 },
      { key: '360p',  label: '360p (Medium - Data Saver)', res: '640x360', kbps: mode === 'super' ? 190  : (mode === 'balanced' ? 330  : 550),  height: 360 },
      { key: '240p',  label: '240p (Low - Minimal Size)', res: '426x240',   kbps: mode === 'super' ? 95   : (mode === 'balanced' ? 160  : 280),  height: 240 }
    ];

    const siblingFn = typeof window.deriveSiblingUrl === 'function' ? window.deriveSiblingUrl : ((u, h) => u);

    return profiles.map(p => {
      const bytes = Math.round((p.kbps * 1000 / 8) * dur);
      return {
        key: p.key,
        quality: p.label,
        shortLabel: p.key,
        resolution: p.res,
        height: p.height,
        sizeBytes: bytes,
        formattedSize: formatBytes(bytes),
        url: sourceUrl ? siblingFn(sourceUrl, p.height) : '',
        isAudio: false,
        isAudioOnly: false
      };
    });
  }

  // Global click listener to track active lecture clicked by the user
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (target.closest('.vdh-course-batch-widget') || target.closest('.vdh-inpage-bar')) return;
    const row = target.closest('[class*="item"], [class*="card"], [class*="row"], [class*="content"], [role="button"], li, div, a');
    if (row) {
      const text = (row.innerText || row.textContent || '').trim();
      const m = text.match(/(?:^|\n)\s*(\d{1,3})\.\s*([^\n\r]+)/);
      if (m) {
        const num = parseInt(m[1], 10);
        let t = `${m[1]}. ${m[2]}`.replace(/\s*\d{1,2}:\d{2}(:\d{2})?.*$/, '').trim();
        if (t && !t.toLowerCase().includes('content store')) {
          activeLecture = { num, title: t, id: `lecture_${num}` };
          window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = t;
          document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
            b._vdh_custom_title = null;
            b._vdh_lecture = activeLecture;
            b._vdh_stream = null; // Clear old video's stream
          });
          document.querySelectorAll('.vdh-bar-title').forEach(tEl => {
            tEl.textContent = t;
            tEl.title = t + ' (Double click to rename)';
          });
        }
      }
    }
  }, true);

  function findLectureTitleForVideo(vid) {
    const cur = detectCurrentPageLecture(vid);
    if (cur && cur.title) return cur.title;

    if (window.__VDH_LAST_CLICKED_LECTURE_TITLE__ && !window.__VDH_LAST_CLICKED_LECTURE_TITLE__.toLowerCase().includes('content store')) {
      return window.__VDH_LAST_CLICKED_LECTURE_TITLE__;
    }

    const items = findCoursePlaylistItems();
    if (items && items.length > 0) {
      if (vid && vid.duration && vid.duration > 15) {
        const durInt = Math.round(vid.duration);
        for (const it of items) {
          const txt = (it.element ? (it.element.innerText || it.element.textContent || '') : '') || it.title || '';
          const m = txt.match(/\b(?:(\d{1,2}):)?(\d{2}):(\d{2})\b/);
          if (m) {
            const h = parseInt(m[1] || '0', 10);
            const min = parseInt(m[2] || '0', 10);
            const sec = parseInt(m[3] || '0', 10);
            const totalSec = h * 3600 + min * 60 + sec;
            if (Math.abs(totalSec - durInt) <= 5) {
              return it.title;
            }
          }
        }
      }

      for (const it of items) {
        if (it.element) {
          const cl = (it.element.className || '') + ' ' + (it.element.parentElement ? it.element.parentElement.className : '');
          if (/active|selected|playing|current|highlight/i.test(cl)) {
            return it.title;
          }
        }
      }
    }

    const allTitles = Array.from(document.querySelectorAll('h1, h2, h3, h4, [class*="title"], [class*="Title"], [class*="name"], [role="button"], li, div'));
    for (const el of allTitles) {
      if (el.children.length > 3) continue;
      const txt = (el.innerText || el.textContent || '').trim();
      const m = txt.match(/^(\d{1,3}\.\s*[^\n\r]+)/);
      if (m) {
        const candidate = m[1].replace(/\s*\d{1,2}:\d{2}(:\d{2})?.*$/, '').trim();
        if (candidate && !candidate.toLowerCase().includes('content store')) {
          if (vid && vid.duration && vid.duration > 15) {
            const durInt = Math.round(vid.duration);
            const pText = el.parentElement ? (el.parentElement.innerText || '') : '';
            const tm = pText.match(/\b(?:(\d{1,2}):)?(\d{2}):(\d{2})\b/);
            if (tm) {
              const h = parseInt(tm[1] || '0', 10);
              const min = parseInt(tm[2] || '0', 10);
              const sec = parseInt(tm[3] || '0', 10);
              const totalSec = h * 3600 + min * 60 + sec;
              if (Math.abs(totalSec - durInt) <= 5) {
                return candidate;
              }
            }
          }
        }
      }
    }

    return null;
  }

  // 100% Accurate Real Video Title Fetcher
  function getRealVideoTitle(srcUrl, element) {
    if (element && element.__vdh_bar__ && element.__vdh_bar__._vdh_custom_title) {
      return element.__vdh_bar__._vdh_custom_title;
    }

    // 1. Try finding lecture title from course playlist or duration
    const lectureTitle = findLectureTitleForVideo(element);
    if (lectureTitle && !lectureTitle.toLowerCase().includes('content store')) {
      return lectureTitle;
    }

    // 2. Modal header / dialog heading
    const modalHeading = document.querySelector('[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] h3, .modal-title, [class*="modal"] [class*="title"], [class*="header"] [class*="title"]');
    if (modalHeading) {
      const mt = (modalHeading.innerText || modalHeading.textContent || '').trim();
      if (mt && !mt.toLowerCase().includes('content store') && mt.length > 2) {
        return mt.split('\n')[0].trim();
      }
    }

    // 3. YouTube specific
    const ytTitle = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, ytd-video-primary-info-renderer h1, #title h1');
    if (ytTitle && ytTitle.innerText.trim()) {
      return ytTitle.innerText.trim();
    }

    // 4. OpenGraph / Twitter meta tags
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content ||
                    document.querySelector('meta[name="twitter:title"]')?.content;
    if (ogTitle && ogTitle.trim() && !ogTitle.includes('YouTube') && !ogTitle.includes('Welcome to Video') && !ogTitle.toLowerCase().includes('content store')) {
      return ogTitle.trim();
    }

    // 5. Clean URL filename extraction
    if (srcUrl && !srcUrl.startsWith('blob:')) {
      try {
        const u = new URL(srcUrl);
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts.length > 0) {
          let last = decodeURIComponent(parts[parts.length - 1]).replace(/[?#].*$/, '');
          last = last.replace(/\.(mp4|webm|m3u8|mpd|ts|flv|mov|mkv|mp3|m4a|aac)$/i, '');
          if (last && last.length > 2 && !/^[0-9a-f]{20,}$/i.test(last)) {
            return last.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
          }
        }
      } catch (e) {}
    }

    return 'Lecture Video';
  }

  function getQualityKey(height) {
    const h = parseInt(height, 10);
    if (!h) return '720p';
    if (h >= 1080) return '1080p';
    if (h >= 720) return '720p';
    if (h >= 480) return '480p';
    if (h >= 360) return '360p';
    return '240p';
  }

  function getQualityLabel(height) {
    const h = parseInt(height, 10);
    if (!h) return 'HD';
    if (h >= 2160) return '4K (2160p)';
    if (h >= 1440) return '2K (1440p)';
    if (h >= 1080) return '1080p (Full HD)';
    if (h >= 720) return '720p (HD)';
    if (h >= 480) return '480p (SD)';
    if (h >= 360) return '360p';
    if (h >= 240) return '240p';
    return `${h}p`;
  }

  function probeVideoUrlSize(url, callback) {
    if (!url || url.startsWith('blob:') || url.startsWith('data:')) return;
    if (cachedUrlSizes.has(url)) {
      if (callback) callback(cachedUrlSizes.get(url));
      return;
    }

    fetch(url, { method: 'HEAD' })
      .then(res => {
        const cl = res.headers.get('content-length');
        if (cl) {
          const bytes = parseInt(cl, 10);
          cachedUrlSizes.set(url, bytes);
          if (callback) callback(bytes);
        }
      })
      .catch(() => {});
  }

  // 2. Listen to messages from page-sniffer (running in MAIN world)
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'VDH_SNIFFER') return;

    if (event.data.type === 'MULTI_RESOLUTION_STREAM') {
      const payload = event.data.payload;
      if (payload) {
        currentActiveStream = payload;
        latestMultiResPayload = payload;

        // Detect current lecture dynamically from video element and page
        const vid = document.querySelector('video');
        const cur = detectCurrentPageLecture(vid);
        if (cur) {
          activeLecture = cur;
          window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = cur.title;
        }

        const snifferTitle = payload.title && !payload.title.toLowerCase().includes('content store') ? payload.title : '';
        const realTitle = (cur?.title || snifferTitle || activeLecture.title || 'Lecture Video').replace(/[/\\?%*:|"<>]/g, '_').trim();
        if (realTitle && !realTitle.toLowerCase().includes('content store')) {
          payload.title = realTitle;
        }
        if (payload.masterUrl) {
          multiResDataMap.set(payload.masterUrl, payload);
        }

        const numMatch = realTitle.match(/^(\d{1,3})\./);
        const resolvedNum = cur?.num || activeLecture.num || (numMatch ? parseInt(numMatch[1], 10) : null);

        if (realTitle) {
          lectureStreamMap.set(realTitle, payload);
        }
        if (resolvedNum) {
          lectureStreamMap.set(`num_${resolvedNum}`, payload);
        }
        document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
          b._vdh_stream = payload;
          const titleEl = b.querySelector('.vdh-bar-title');
          if (titleEl && !b._vdh_custom_title) {
            titleEl.textContent = realTitle;
            titleEl.title = realTitle;
          }
        });
      }
      try {
        chrome.runtime.sendMessage({
          type: 'MULTI_RESOLUTION_DETECTED',
          payload
        });
      } catch (e) {}
    } else if (event.data.type === 'SINGLE_MEDIA_DETECTED') {
      const item = event.data.payload;
      if (item && item.url) {
        currentActiveStream = item;
        if (activeLecture.title) lectureStreamMap.set(activeLecture.title, item);
      }
      try {
        chrome.runtime.sendMessage({
          type: 'MEDIA_DETECTED_BY_CONTENT',
          item
        });
      } catch (e) {}
    }
  });

  // 3. Attach In-Page Download Bar & Popover to EVERY Video on Page
  function closeActivePopover() {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
    activeInPageTaskId = null;
  }

  document.addEventListener('click', (e) => {
    if (activePopover) {
      if (!activePopover.contains(e.target) && !e.target.closest('.vdh-bar-btn')) {
        closeActivePopover();
      }
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeActivePopover();
    }
  });

  const RESOLUTION_CYCLE = [
    { key: '1080p', height: 1080, label: 'HD 1080p', shortLabel: '1080p', cls: 'vdh-badge-1080p' },
    { key: '720p',  height: 720,  label: '720p HD',  shortLabel: '720p',  cls: 'vdh-badge-720p' },
    { key: '480p',  height: 480,  label: '480p SD',  shortLabel: '480p',  cls: 'vdh-badge-480p' },
    { key: '360p',  height: 360,  label: '360p',     shortLabel: '360p',  cls: 'vdh-badge-360p' }
  ];

  function showToast(html) {
    let container = document.getElementById('vdhToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'vdhToastContainer';
      container.className = 'vdh-toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = 'vdh-toast';
    toast.innerHTML = html;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      setTimeout(() => toast.remove(), 400);
    }, 3500);
  }

  function attachDownloadBarsToAllVideos() {
    const videos = document.querySelectorAll('video');

    videos.forEach((vid) => {
      const src = vid.currentSrc || vid.src || vid.querySelector('source')?.src || '';

      // Check if bar is ALREADY active and present in document body
      if (vid.__vdh_bar__ && document.body.contains(vid.__vdh_bar__)) {
        const bar = vid.__vdh_bar__;
        const cur = detectCurrentPageLecture(vid);
        if (cur && (!bar._vdh_lecture || bar._vdh_lecture.num !== cur.num)) {
          bar._vdh_lecture = cur;
          bar._vdh_stream = null; // Clear stale stream from previous video!
          activeLecture = cur;
          window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = cur.title;
          const titleEl = bar.querySelector('.vdh-bar-title');
          if (titleEl && (!bar._vdh_custom_title || bar._vdh_custom_title === bar._vdh_last_auto_title)) {
            titleEl.textContent = cur.title;
            titleEl.title = cur.title + ' (Double click to rename)';
            bar._vdh_last_auto_title = cur.title;
          }
        }
        return;
      }

      // Bar is missing or detached from DOM: create and insert!
      if (vid.__vdh_last_src__ && src !== vid.__vdh_last_src__ && vid.__vdh_bar__) {
        vid.__vdh_bar__._vdh_custom_title = null;
      }
      vid.__vdh_last_src__ = src;
      const initialLecture = detectCurrentPageLecture(vid);
      if (initialLecture) {
        activeLecture = initialLecture;
        window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = initialLecture.title;
      }
      const realTitle = (initialLecture?.title || getRealVideoTitle(src, vid) || 'Lecture Video').replace(/[/\\?%*:|"<>]/g, '_').trim();

      if (!vid.__vdh_play_listener_attached__) {
        vid.__vdh_play_listener_attached__ = true;
        const handleNewVideo = () => {
          setTimeout(() => {
            const cur = detectCurrentPageLecture(vid);
            if (cur) {
              activeLecture = cur;
              window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = cur.title;
              const bar = vid.__vdh_bar__;
              if (bar) {
                if (!bar._vdh_lecture || bar._vdh_lecture.num !== cur.num) {
                  bar._vdh_stream = null; // Clear old video's stream
                }
                bar._vdh_lecture = cur;
                const titleEl = bar.querySelector('.vdh-bar-title');
                if (titleEl && (!bar._vdh_custom_title || bar._vdh_custom_title === bar._vdh_last_auto_title)) {
                  titleEl.textContent = cur.title;
                  titleEl.title = cur.title + ' (Double click to rename)';
                  bar._vdh_last_auto_title = cur.title;
                }
              }
            }
          }, 300);
        };

        vid.addEventListener('play', handleNewVideo);
        vid.addEventListener('loadedmetadata', handleNewVideo);
        vid.addEventListener('durationchange', handleNewVideo);
      }

      if (src) {
        probeVideoUrlSize(src);
      }

      // Persistent quality: Respect locked resolution choice (e.g. 480p) across all videos
      let currentQualityIdx = RESOLUTION_CYCLE.findIndex(q => q.key === persistentQualityKey);
      if (currentQualityIdx === -1) currentQualityIdx = 2; // Default 480p
      let selectedQuality = RESOLUTION_CYCLE[currentQualityIdx];

      const bar = document.createElement('div');
      bar.className = 'vdh-inpage-bar';
      bar._vdh_selected_quality = selectedQuality;
      bar._vdh_vid = vid;
      vid.__vdh_bar__ = bar;

      let iconHtml = '';
      try {
        const iconUrl = chrome.runtime && chrome.runtime.getURL ? chrome.runtime.getURL('icons/icon32.png') : '';
        if (iconUrl) iconHtml = `<img src="${iconUrl}" class="vdh-bar-icon" alt="VDH">`;
      } catch (e) {}
      if (!iconHtml) {
        iconHtml = `<svg class="vdh-bar-icon" viewBox="0 0 24 24" width="18" height="18" fill="#38bdf8"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 14.5v-9l6 4.5-6 4.5z"/></svg>`;
      }

      bar.innerHTML = `
        <div class="vdh-bar-left">
          ${iconHtml}
          <span class="vdh-bar-title" title="${realTitle} (Double click to rename)">${realTitle}</span>
          <button class="vdh-bar-badge ${selectedQuality.cls}" type="button" title="Click to cycle quality: 1080p ➔ 720p ➔ 480p ➔ 360p">
            <span class="vdh-badge-text">${selectedQuality.label}</span>
            <span class="vdh-badge-arrow">⟳</span>
          </button>
        </div>
        <div class="vdh-bar-right">
          <button class="vdh-bar-btn" type="button" title="Download video in ${selectedQuality.shortLabel}">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
              <path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
            </svg>
            <span class="vdh-btn-text">Download (${selectedQuality.shortLabel})</span>
          </button>
          <button class="vdh-bar-opt-btn" type="button" title="More Options (Rename, Compressor Mode)">⚙️</button>
        </div>
        <div class="vdh-bar-mini-progress">
          <div class="vdh-mini-fill"></div>
        </div>
      `;

      // Smart DOM Placement: directly below video player or inside modal
      const playerWrapper = vid.closest('.video-js, .jwplayer, [class*="player-container"], [class*="playerWrapper"], [class*="videoPlayer"], [class*="video-wrapper"], [class*="player"]') || vid.parentElement;

      try {
        if (playerWrapper && playerWrapper.parentNode && playerWrapper.parentNode !== document.body) {
          playerWrapper.parentNode.insertBefore(bar, playerWrapper.nextSibling);
        } else if (vid.nextSibling) {
          vid.parentNode.insertBefore(bar, vid.nextSibling);
        } else {
          vid.parentNode.appendChild(bar);
        }
      } catch (e) {
        try {
          if (vid.parentElement) vid.parentElement.appendChild(bar);
        } catch (e2) {}
      }

      const badgeBtn = bar.querySelector('.vdh-bar-badge');
      const badgeText = bar.querySelector('.vdh-badge-text');
      const badgeArrow = bar.querySelector('.vdh-badge-arrow');
      const dlBtn = bar.querySelector('.vdh-bar-btn');
      const dlBtnText = bar.querySelector('.vdh-btn-text');
      const optBtn = bar.querySelector('.vdh-bar-opt-btn');
      const titleEl = bar.querySelector('.vdh-bar-title');

      // 1. Cycle Resolution on Badge Click & PERSIST across all videos on page until refresh
      badgeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        currentQualityIdx = (currentQualityIdx + 1) % RESOLUTION_CYCLE.length;
        selectedQuality = RESOLUTION_CYCLE[currentQualityIdx];
        persistentQualityKey = selectedQuality.key;
        sessionStorage.setItem('vdh_persistent_quality', persistentQualityKey);

        // Update all video bars on the page to lock this chosen resolution
        document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
          b._vdh_selected_quality = selectedQuality;
          const bText = b.querySelector('.vdh-badge-text');
          const dlText = b.querySelector('.vdh-btn-text');
          const badge = b.querySelector('.vdh-bar-badge');
          if (bText) bText.textContent = selectedQuality.label;
          if (dlText) dlText.textContent = `Download (${selectedQuality.shortLabel})`;
          if (badge) {
            RESOLUTION_CYCLE.forEach(r => badge.classList.remove(r.cls));
            badge.classList.add(selectedQuality.cls);
          }
        });

        badgeArrow.classList.remove('spin-once');
        void badgeArrow.offsetWidth; // trigger reflow
        badgeArrow.classList.add('spin-once');
      });

      // 2. Direct 1-Click Download Button: ALWAYS downloads the CURRENT UNIQUE video!
      dlBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const currentSrc = vid.currentSrc || vid.src || vid.querySelector('source')?.src || '';
        const cur = detectCurrentPageLecture(vid);
        if (cur) {
          activeLecture = cur;
          window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = cur.title;
          bar._vdh_lecture = cur;
        }

        const realVidTitle = (cur?.title || activeLecture.title || getRealVideoTitle(currentSrc, vid) || 'Lecture Video').replace(/[/\\?%*:|"<>]/g, '_').trim();
        const chosenTitle = (bar._vdh_custom_title || realVidTitle).replace(/[/\\?%*:|"<>]/g, '_').trim();

        // Retrieve stream specific to THIS current video
        let targetUrl = '';
        let fallbackUrl = '';

        if (cur) {
          const matched = findLectureStream(cur.title, cur.num);
          if (matched && (matched.masterUrl || matched.url)) {
            const u = matched.masterUrl || matched.url;
            if (u && !u.startsWith('blob:')) targetUrl = u;
          }
        }

        if (!targetUrl) {
          const matchedStream = findLectureStream(chosenTitle, activeLecture.num);
          if (matchedStream && (matchedStream.masterUrl || matchedStream.url)) {
            const u = matchedStream.masterUrl || matchedStream.url;
            if (u && !u.startsWith('blob:')) targetUrl = u;
          }
        }

        if (!targetUrl && bar._vdh_stream && bar._vdh_stream.masterUrl && !bar._vdh_stream.masterUrl.startsWith('blob:')) {
          if (!cur || (bar._vdh_stream.title && (bar._vdh_stream.title.includes(cur.title) || cur.title.includes(bar._vdh_stream.title)))) {
            targetUrl = bar._vdh_stream.masterUrl;
          }
        }

        if (!targetUrl && currentActiveStream && currentActiveStream.masterUrl && !currentActiveStream.masterUrl.startsWith('blob:')) {
          if (!cur || (currentActiveStream.title && (currentActiveStream.title.includes(cur.title) || cur.title.includes(currentActiveStream.title)))) {
            targetUrl = currentActiveStream.masterUrl;
          }
        }

        // If stream URL is still not captured, actively poll up to 4s and trigger play
        if (!targetUrl || targetUrl.startsWith('blob:')) {
          dlBtnText.textContent = `Detecting stream...`;
          if (vid && vid.paused) {
            try { vid.play().catch(() => {}); } catch (e) {}
          }
          const waitStart = Date.now();
          while (Date.now() - waitStart < 4000) {
            await new Promise(r => setTimeout(r, 250));
            if (cur) {
              const matched = findLectureStream(cur.title, cur.num);
              if (matched && (matched.masterUrl || matched.url)) {
                const u = matched.masterUrl || matched.url;
                if (u && !u.startsWith('blob:')) {
                  targetUrl = u;
                  break;
                }
              }
            }
            if (bar._vdh_stream && bar._vdh_stream.masterUrl && !bar._vdh_stream.masterUrl.startsWith('blob:')) {
              targetUrl = bar._vdh_stream.masterUrl;
              break;
            }
            if (lectureStreamMap.has(chosenTitle)) {
              const s = lectureStreamMap.get(chosenTitle);
              targetUrl = s.masterUrl || s.url;
              if (targetUrl && !targetUrl.startsWith('blob:')) break;
            }
            if (currentActiveStream && currentActiveStream.masterUrl && !currentActiveStream.masterUrl.startsWith('blob:')) {
              if (currentActiveStream.timestamp && currentActiveStream.timestamp >= waitStart - 500) {
                targetUrl = currentActiveStream.masterUrl;
                break;
              }
            }
            try {
              const resp = await new Promise(res => {
                chrome.runtime.sendMessage({ type: 'GET_LATEST_TAB_STREAM' }, res);
              });
              if (resp && resp.item && resp.item.masterUrl && !resp.item.masterUrl.startsWith('blob:')) {
                if (resp.item.timestamp && resp.item.timestamp >= waitStart - 500) {
                  targetUrl = resp.item.masterUrl;
                  break;
                }
              }
            } catch (err) {}
          }
        }

        if (!targetUrl || targetUrl.startsWith('blob:')) {
          dlBtnText.textContent = 'Play video to capture stream';
          showToast('⚠️ Please play the video for 2 seconds to capture its stream URL before downloading.');
          setTimeout(() => {
            dlBtnText.textContent = `Download (${selectedQuality.shortLabel})`;
          }, 3500);
          return;
        }

        fallbackUrl = targetUrl;

        const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        bar._vdh_active_task_id = taskId;
        activeInPageTaskId = taskId;

        dlBtnText.textContent = `Queuing (${selectedQuality.shortLabel})...`;
        dlBtn.classList.add('vdh-btn-queued');

        try {
          if (targetUrl && !targetUrl.startsWith('blob:')) {
            await chrome.runtime.sendMessage({
              type: 'ENSURE_STREAM_HEADERS',
              url: targetUrl
            });
          }
        } catch (err) {}

        chrome.runtime.sendMessage({
          type: 'START_BACKGROUND_DOWNLOAD',
          item: {
            taskId,
            title: chosenTitle,
            url: targetUrl,
            fallbackUrl: fallbackUrl || targetUrl,
            quality: selectedQuality.key,
            targetHeight: selectedQuality.height,
            format: 'HLS',
            compressionMode: inPageCompressionMode || 'super'
          }
        }, (res) => {
          if (chrome.runtime.lastError || (res && res.error)) {
            dlBtnText.textContent = 'Error starting download';
            setTimeout(() => {
              dlBtn.classList.remove('vdh-btn-queued');
              dlBtnText.textContent = `Download (${selectedQuality.shortLabel})`;
            }, 2000);
          } else {
            dlBtnText.textContent = `✓ Queued (${selectedQuality.shortLabel})`;
            showToast(`📥 Queued: <b>${chosenTitle}</b> (${selectedQuality.shortLabel}) — Download started! Check Queue in popup.`);
            setTimeout(() => {
              dlBtn.classList.remove('vdh-btn-queued');
              dlBtnText.textContent = `Download (${selectedQuality.shortLabel})`;
            }, 2500);
          }
        });
      });

      // 3. Double-Click Title to Rename in Place
      titleEl.addEventListener('dblclick', () => {
        const orig = titleEl.textContent;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = orig;
        inp.style.cssText = 'background: #0f172a; color: #fff; border: 1px solid #3b82f6; border-radius: 4px; padding: 2px 6px; font-size: 11px; width: 180px; outline: none;';
        const commit = () => {
          const val = inp.value.trim() || orig;
          titleEl.textContent = val;
          titleEl.title = val + ' (Double click to rename)';
          bar._vdh_custom_title = val;
        };
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') commit();
          if (ev.key === 'Escape') titleEl.textContent = orig;
        });
        titleEl.innerHTML = '';
        titleEl.appendChild(inp);
        inp.focus();
        inp.select();
      });

      // 4. Update title on video metadata load
      vid.addEventListener('loadedmetadata', () => {
        const curSrc = vid.currentSrc || vid.src || '';
        const t = getRealVideoTitle(curSrc, vid);
        if (t && !t.toLowerCase().includes('content store')) {
          titleEl.textContent = t;
          titleEl.title = t + ' (Double click to rename)';
        }
      });

      // 5. Options Button: Opens Popover for Custom Bitrate & Rename Field
      const btnContainer = bar.querySelector('.vdh-bar-right');

      optBtn.addEventListener('click', (e) => {
        e.stopPropagation();

        if (activePopover && activePopover.parentElement === btnContainer) {
          closeActivePopover();
          return;
        }
        closeActivePopover();

        const currentSrc = vid.currentSrc || vid.src || vid.querySelector('source')?.src || '';
        const currentTitle = getRealVideoTitle(currentSrc, vid);
        const durationSec = (vid.duration && isFinite(vid.duration)) ? vid.duration : 180;
        const knownBaseSize = cachedUrlSizes.get(currentSrc) || null;

        // Check if multi-resolution variants exist or generate via compressor engine
        let variants = getVariantsForMode(durationSec, knownBaseSize, inPageCompressionMode);

        // If page sniffer captured real variants from HLS, calibrate with them
        for (const [key, val] of multiResDataMap.entries()) {
          if (val.variants && val.variants.length > 0) {
            const sorted = [...val.variants].sort((a, b) => {
              const hA = a.height || 0;
              const hB = b.height || 0;
              if (hB !== hA) return hB - hA;
              return (b.bandwidth || 0) - (a.bandwidth || 0);
            });
            const seenHeights = new Set();
            const unique = [];
            for (const v of sorted) {
              const hKey = v.shortLabel || (v.height ? `${v.height}p` : v.quality);
              if (!seenHeights.has(hKey)) {
                seenHeights.add(hKey);
                unique.push(v);
              }
            }

            const modeMult = inPageCompressionMode === 'super' ? 0.44 : (inPageCompressionMode === 'balanced' ? 0.68 : 1.0);
            variants = unique.map(v => {
              const origBytes = v.originalSizeBytes || v.sizeBytes || 800000000;
              const compBytes = Math.round(origBytes * modeMult);
              const isAudio = v.isAudioOnly || v.quality.toLowerCase().includes('audio');
              const shortLabel = v.shortLabel || (v.height ? `${v.height}p` : v.quality.replace(/\s*\(.*\)/, ''));
              return {
                ...v,
                shortLabel,
                sizeBytes: compBytes,
                formattedSize: formatBytes(compBytes),
                isAudio
              };
            });
            break;
          }
        }

        let selectedVariantIdx = 0;

        const buildPillsHtml = (vList, activeIdx) => {
          return vList.map((v, idx) => {
            const isAud = v.isAudio || (v.quality && v.quality.toLowerCase().includes('audio'));
            const qLabel = v.shortLabel || v.quality.replace(/\s*\(.*\)/, '');
            const sizeBadge = v.formattedSize ? `<span class="vdh-pill-size">${v.formattedSize}</span>` : '';
            return `
              <button class="vdh-popover-pill ${isAud ? 'audio-pill' : ''} ${idx === activeIdx ? 'active' : ''}" data-idx="${idx}">
                <span>${qLabel}</span>
                ${sizeBadge}
              </button>
            `;
          }).join('');
        };

        const popover = document.createElement('div');
        popover.className = 'vdh-popover';

        popover.innerHTML = `
          <div class="vdh-popover-header">
            <span class="vdh-popover-title" title="${currentTitle}">Download Options</span>
            <button class="vdh-popover-close" title="Close (Esc)">&times;</button>
          </div>

          <!-- Video Rename Input Field -->
          <div class="vdh-name-edit-box">
            <span class="vdh-edit-label">Video Name (Change name if you want):</span>
            <input type="text" class="vdh-name-input" value="${currentTitle}" placeholder="Enter video filename...">
          </div>

          <!-- Smart Quality Compressor Selector -->
          <div class="vdh-comp-mode-bar">
            <span class="vdh-comp-label">⚡ Compressor:</span>
            <div class="vdh-comp-group">
              <button type="button" class="vdh-comp-btn ${inPageCompressionMode === 'super' ? 'active' : ''}" data-mode="super">🚀 Super (~60% Low Size)</button>
              <button type="button" class="vdh-comp-btn ${inPageCompressionMode === 'balanced' ? 'active' : ''}" data-mode="balanced">⚡ Balanced (~35%)</button>
              <button type="button" class="vdh-comp-btn ${inPageCompressionMode === 'original' ? 'active' : ''}" data-mode="original">🎯 Original</button>
            </div>
          </div>

          <!-- Pixel / Resolution Selector -->
          <div class="vdh-pills-label">Select Resolution / Pixel:</div>
          <div class="vdh-pills-container">${buildPillsHtml(variants, 0)}</div>
          <div class="vdh-popover-meta">
            <span id="vdhPopResText">${variants[0].quality}</span>
            <span id="vdhPopSizeText" class="vdh-popover-size">${variants[0].formattedSize ? 'Size: ' + variants[0].formattedSize : ''}</span>
          </div>

          <!-- Download Button -->
          <button class="vdh-popover-dl-btn" type="button">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
              <path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
            </svg>
            <span id="vdhDlBtnLabel">Download ${variants[0].shortLabel || variants[0].quality.replace(/\s*\(.*\)/, '')} (${variants[0].formattedSize})</span>
          </button>

          <!-- In-Page Live Progress Box -->
          <div class="vdh-popover-progress" id="vdhProgressBox">
            <div class="vdh-progress-status-text" id="vdhProgressStatus">Preparing stream download...</div>
            <div class="vdh-progress-bar-bg">
              <div class="vdh-progress-bar-fill" id="vdhProgressBar"></div>
            </div>
            <div class="vdh-progress-meta">
              <span id="vdhProgressSegs">0 / 0 segs</span>
              <span id="vdhProgressPct">0%</span>
            </div>
          </div>
        `;

        btnContainer.appendChild(popover);
        activePopover = popover;

        // Close button
        popover.querySelector('.vdh-popover-close').addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeActivePopover();
        });

        // Elements
        const pillsContainer = popover.querySelector('.vdh-pills-container');
        const resText = popover.querySelector('#vdhPopResText');
        const sizeText = popover.querySelector('#vdhPopSizeText');
        const nameInput = popover.querySelector('.vdh-name-input');
        const dlBtnLabel = popover.querySelector('#vdhDlBtnLabel');
        const dlBtn = popover.querySelector('.vdh-popover-dl-btn');
        const progressBox = popover.querySelector('#vdhProgressBox');
        const progressStatus = popover.querySelector('#vdhProgressStatus');
        const progressBar = popover.querySelector('#vdhProgressBar');
        const progressSegs = popover.querySelector('#vdhProgressSegs');
        const progressPct = popover.querySelector('#vdhProgressPct');

        const updateSelectedVariantUI = (idx) => {
          selectedVariantIdx = idx;
          const pills = popover.querySelectorAll('.vdh-popover-pill');
          pills.forEach((p, i) => p.classList.toggle('active', i === idx));
          const v = variants[idx];
          if (v) {
            resText.textContent = v.quality;
            sizeText.textContent = `Size: ${v.formattedSize || ''}`;
            const shortQ = v.shortLabel || v.quality.replace(/\s*\(.*\)/, '');
            dlBtnLabel.textContent = `Download ${shortQ} (${v.formattedSize})`;
          }
        };

        const attachPillListeners = () => {
          const pills = popover.querySelectorAll('.vdh-popover-pill');
          pills.forEach(pill => {
            pill.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const idx = parseInt(pill.dataset.idx, 10);
              updateSelectedVariantUI(idx);
            });
          });
        };

        attachPillListeners();

        // Compressor Mode Switchers
        const compBtns = popover.querySelectorAll('.vdh-comp-btn');
        compBtns.forEach(cbtn => {
          cbtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            compBtns.forEach(b => b.classList.remove('active'));
            cbtn.classList.add('active');
            inPageCompressionMode = cbtn.dataset.mode || 'super';

            variants = getVariantsForMode(durationSec, knownBaseSize, inPageCompressionMode);
            pillsContainer.innerHTML = buildPillsHtml(variants, selectedVariantIdx);
            attachPillListeners();
            updateSelectedVariantUI(selectedVariantIdx);
          });
        });

        // Prevent click in input from triggering outside dismiss
        nameInput.addEventListener('click', (ev) => ev.stopPropagation());

        nameInput.addEventListener('input', () => {
          const v = variants[selectedVariantIdx];
          const shortQ = v.shortLabel || v.quality.replace(/\s*\(.*\)/, '');
          dlBtnLabel.textContent = `Download ${shortQ} (${v.formattedSize})`;
        });

        // Click Download in Popover: Delegates to persistent background service worker
        dlBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const targetVariant = variants[selectedVariantIdx];
          let targetUrl = targetVariant.url || '';
          if (!targetUrl || targetUrl.startsWith('blob:')) {
            if (currentActiveStream && currentActiveStream.masterUrl && !currentActiveStream.masterUrl.startsWith('blob:')) {
              targetUrl = currentActiveStream.masterUrl;
            }
          }
          if (!targetUrl || targetUrl.startsWith('blob:')) {
            showToast('⚠️ Please play the video for 2 seconds to capture its stream URL before downloading.');
            return;
          }
          const isAud = targetVariant.isAudio || targetVariant.quality.toLowerCase().includes('audio');
          const ext = isAud ? 'm4a' : 'mp4';
          const shortQ = (targetVariant.shortLabel || targetVariant.quality.replace(/\s*\(.*\)/, '')).trim();

          // User-edited custom name or real video title
          const chosenTitle = (nameInput.value.trim() || currentTitle).replace(/[/\\?%*:|"<>]/g, '_').trim();
          const isHls = targetVariant.isHlsVariant || 
                        (targetUrl && (targetUrl.includes('.m3u8') || targetUrl.includes('m3u8'))) || 
                        targetVariant.format === 'HLS';

          const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
          activeInPageTaskId = taskId;

          dlBtn.style.display = 'none';
          progressBox.classList.add('active');
          progressStatus.textContent = isHls ? 'Starting background HLS download...' : 'Starting background download...';
          progressBar.style.width = '8%';
          progressPct.textContent = '8%';

          try {
            await chrome.runtime.sendMessage({
              type: 'ENSURE_STREAM_HEADERS',
              url: targetUrl
            });
          } catch (e) {}

          chrome.runtime.sendMessage({
            type: 'START_BACKGROUND_DOWNLOAD',
            item: {
              taskId,
              title: chosenTitle,
              url: targetUrl,
              fallbackUrl: targetUrl && !targetUrl.startsWith('blob:') ? targetUrl : '',
              quality: shortQ,
              targetHeight: targetVariant.height,
              format: isHls ? 'HLS' : ext.toUpperCase(),
              compressionMode: inPageCompressionMode,
              formattedSize: targetVariant.formattedSize
            }
          }, (res) => {
            if (chrome.runtime.lastError || (res && res.error)) {
              progressStatus.textContent = 'Download error: ' + ((res && res.error) || chrome.runtime.lastError.message);
              setTimeout(() => {
                progressBox.classList.remove('active');
                dlBtn.style.display = 'flex';
              }, 2500);
            }
          });
        });
      });
    });
  }

  attachDownloadBarsToAllVideos();
  setInterval(attachDownloadBarsToAllVideos, 1500);

  const observer = new MutationObserver(() => {
    attachDownloadBarsToAllVideos();
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      observer.observe(document.body, { childList: true, subtree: true });
      attachDownloadBarsToAllVideos();
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'FORCE_SCAN_DOM') {
      attachDownloadBarsToAllVideos();
      sendResponse({ success: true, count: document.querySelectorAll('video').length });
      return true;
    }

    // Stream intercepted directly by background service worker: bind immediately to active lecture!
    if (msg.type === 'STREAM_DETECTED_BY_BACKGROUND' && msg.item) {
      const it = msg.item;
      currentActiveStream = it;
      latestMultiResPayload = it;
      if (it.masterUrl) {
        multiResDataMap.set(it.masterUrl, it);
      }
      if (activeLecture.title) {
        lectureStreamMap.set(activeLecture.title, it);
      }
      if (activeLecture.num) {
        lectureStreamMap.set(`num_${activeLecture.num}`, it);
      }
      document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
        b._vdh_stream = it;
      });
      return true;
    }

    if (msg.type === 'DOWNLOAD_TASK_PROGRESS' && msg.task) {
      const t = msg.task;

      // Update in-page bar mini progress
      document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
        if (b._vdh_active_task_id === t.id) {
          const miniProg = b.querySelector('.vdh-bar-mini-progress');
          const miniFill = b.querySelector('.vdh-mini-fill');
          if (miniProg && miniFill) {
            miniProg.classList.add('active');
            miniFill.style.width = `${t.percent}%`;
            if (t.status === 'completed') {
              miniFill.style.background = '#10b981';
              setTimeout(() => {
                miniProg.classList.remove('active');
              }, 4000);
            }
          }
        }
      });

      // Update in-page batch queue view if open
      if (typeof updateInPageQueueView === 'function') {
        updateInPageQueueView(t);
      }

      if (activeInPageTaskId && msg.task.id === activeInPageTaskId) {
        const t = msg.task;
        if (activePopover) {
          const progressStatus = activePopover.querySelector('#vdhProgressStatus');
          const progressBar = activePopover.querySelector('#vdhProgressBar');
          const progressSegs = activePopover.querySelector('#vdhProgressSegs');
          const progressPct = activePopover.querySelector('#vdhProgressPct');

          if (progressStatus && progressBar) {
            progressStatus.textContent = t.message || (t.status === 'transmuxing' ? 'Transmuxing smooth MP4...' : 'Downloading chunks in background...');
            progressBar.style.width = `${t.percent}%`;
            if (progressPct) progressPct.textContent = `${t.percent}%`;
            if (progressSegs && t.totalSegments) {
              const mbStr = t.downloadedMB ? ` • ${t.downloadedMB}` : '';
              progressSegs.textContent = `${t.completedSegments || 0} / ${t.totalSegments} segs${mbStr}`;
            }
          }

          if (t.status === 'completed') {
            if (progressStatus) progressStatus.textContent = `✓ Finished! Saved to Downloads (${t.finalSizeMB || ''})`;
            if (progressBar) progressBar.style.width = '100%';
            if (progressPct) progressPct.textContent = '100%';
            setTimeout(() => closeActivePopover(), 2500);
          } else if (t.status === 'error') {
            if (progressStatus) progressStatus.textContent = `Error: ${t.error || 'Download failed'}`;
          }
        }
      }
    }
    return true;
  });

  // 4. Interactive Course / Playlist Modal with Videos List & Live Download Queue
  let batchWidgetEl = null;
  let batchMinPillEl = null;
  let isBatchDownloading = false;
  let isBatchClosedByUser = false;
  let inPageLocalTasks = [];
  let updateInPageQueueView = null;


  function initCourseBatchWidget() {
    if (batchWidgetEl || isBatchClosedByUser || !window.location.hostname.includes('classplus')) return;

    const items = findCoursePlaylistItems();
    if (items.length < 2) return;

    // Create Minimized Floating Pill
    batchMinPillEl = document.createElement('div');
    batchMinPillEl.className = 'vdh-batch-minimized-pill vdh-hidden';
    batchMinPillEl.id = 'vdhBatchMinPill';
    batchMinPillEl.style.setProperty('display', 'none', 'important');
    batchMinPillEl.innerHTML = `
      <span>📥 Course Playlist (${items.length})</span>
      <span style="font-size:10px; color:#38bdf8; font-weight:700;">▲ Show</span>
    `;
    document.body.appendChild(batchMinPillEl);

    // Create Main Interactive Course Playlist Widget
    batchWidgetEl = document.createElement('div');
    batchWidgetEl.className = 'vdh-course-batch-widget';
    batchWidgetEl.innerHTML = `
      <div class="vdh-batch-header">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="vdh-batch-badge">Playlist</span>
          <span class="vdh-batch-title">${items.length} Lectures Found</span>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <button class="vdh-batch-toggle-btn" id="vdhBatchMinBtn" type="button" title="Minimize / Hide">− Hide</button>
          <button class="vdh-batch-close-btn" id="vdhBatchCloseBtn" type="button" title="Close Popup">×</button>
        </div>
      </div>
      <div class="vdh-batch-tabs">
        <button class="vdh-batch-tab-btn active" id="vdhTabVideos" type="button">
          📋 Videos <span class="vdh-batch-tab-badge">${items.length}</span>
        </button>
        <button class="vdh-batch-tab-btn" id="vdhTabQueue" type="button">
          📥 Queue & Downloads <span class="vdh-batch-tab-badge" id="vdhQueueBadge" style="display:none;">0</span>
        </button>
      </div>
      <div class="vdh-batch-content-wrap" id="vdhBatchContent">
        <div id="vdhVideosView" style="display:flex; flex-direction:column; gap:6px;"></div>
        <div id="vdhQueueView" style="display:none; flex-direction:column; gap:6px;"></div>
      </div>
      <div class="vdh-batch-footer">
        <button class="vdh-batch-btn" id="vdhStartBatchBtn" type="button">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
          </svg>
          <span id="vdhBatchBtnText">Download All ${items.length} Videos to D:\\ Drive (One by One at ${persistentQualityKey})</span>
        </button>
        <div class="vdh-batch-status" id="vdhBatchStatus" style="display: none;"></div>
      </div>
    `;

    document.body.appendChild(batchWidgetEl);

    const tabVideos = batchWidgetEl.querySelector('#vdhTabVideos');
    const tabQueue = batchWidgetEl.querySelector('#vdhTabQueue');
    const queueBadge = batchWidgetEl.querySelector('#vdhQueueBadge');
    const videosView = batchWidgetEl.querySelector('#vdhVideosView');
    const queueView = batchWidgetEl.querySelector('#vdhQueueView');
    const batchBtn = batchWidgetEl.querySelector('#vdhStartBatchBtn');
    const batchBtnText = batchWidgetEl.querySelector('#vdhBatchBtnText');
    const statusEl = batchWidgetEl.querySelector('#vdhBatchStatus');
    const minBtn = batchWidgetEl.querySelector('#vdhBatchMinBtn');
    const closeBtn = batchWidgetEl.querySelector('#vdhBatchCloseBtn');

    function renderVideosList() {
      const currentItems = findCoursePlaylistItems();
      videosView.innerHTML = '';
      currentItems.forEach(it => {
        const row = document.createElement('div');
        row.className = 'vdh-course-item-row';
        row.dataset.num = it.num;

        const thumbHtml = it.thumbSrc 
          ? `<img src="${it.thumbSrc}" class="vdh-item-thumb" alt="Thumb">` 
          : `<div class="vdh-item-thumb" style="display:flex;align-items:center;justify-content:center;background:#1e293b;border-radius:4px;"><svg viewBox="0 0 24 24" width="16" height="16" fill="#38bdf8"><path d="M8 5v14l11-7z"/></svg></div>`;

        row.innerHTML = `
          <div class="vdh-item-left">
            <span class="vdh-item-num-badge">${it.num < 10 ? '0' + it.num : it.num}</span>
            ${thumbHtml}
            <div class="vdh-item-info">
              <span class="vdh-item-title" title="${it.title}">${it.title}</span>
              <div class="vdh-item-meta">
                ${it.duration ? `<span>⏱ ${it.duration}</span>` : ''}
                <span style="color:#60a5fa;">Lecture ${it.num}</span>
              </div>
            </div>
          </div>
          <div class="vdh-item-right">
            <button class="vdh-item-q-badge" data-num="${it.num}" title="Click to cycle quality: 1080p ➔ 720p ➔ 480p ➔ 360p">${persistentQualityKey}</button>
            <button class="vdh-item-dl-btn" data-num="${it.num}">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">
                <path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
              </svg>
              <span>Download</span>
            </button>
          </div>
        `;

        // Quality badge click inside modal
        const qBadge = row.querySelector('.vdh-item-q-badge');
        qBadge.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const qOrder = ['1080p', '720p', '480p', '360p'];
          const curIdx = qOrder.indexOf(persistentQualityKey);
          persistentQualityKey = qOrder[(curIdx + 1) % qOrder.length];
          sessionStorage.setItem('vdh_persistent_quality', persistentQualityKey);

          // Update all quality buttons everywhere
          document.querySelectorAll('.vdh-item-q-badge').forEach(b => b.textContent = persistentQualityKey);
          if (batchBtnText) {
            batchBtnText.textContent = `Download All ${currentItems.length} Videos to D:\\ Drive (One by One at ${persistentQualityKey})`;
          }
          document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
            const idx = RESOLUTION_CYCLE.findIndex(r => r.key === persistentQualityKey);
            if (idx !== -1) {
              const q = RESOLUTION_CYCLE[idx];
              b._vdh_selected_quality = q;
              const bText = b.querySelector('.vdh-badge-text');
              const dlText = b.querySelector('.vdh-btn-text');
              const badge = b.querySelector('.vdh-bar-badge');
              if (bText) bText.textContent = q.label;
              if (dlText) dlText.textContent = `Download (${q.shortLabel})`;
              if (badge) {
                RESOLUTION_CYCLE.forEach(r => badge.classList.remove(r.cls));
                badge.classList.add(q.cls);
              }
            }
          });
        });

        // Individual lecture download click
        const dlBtn = row.querySelector('.vdh-item-dl-btn');
        dlBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          dlBtn.disabled = true;
          dlBtn.innerHTML = `<span>Loading stream...</span>`;

          try {
            triggerClassplusLectureClick(it.element);
          } catch (e) {}

          activeLecture = { num: it.num, title: it.title, id: `lecture_${it.num}` };
          window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = it.title;
          document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
            b._vdh_stream = null;
          });

          // Check if stream already intercepted for this lecture
          let matched = findLectureStream(it.title, it.num);
          let streamUrl = (matched && (matched.masterUrl || matched.url)) || '';
          if (streamUrl && streamUrl.startsWith('blob:')) streamUrl = '';

          // Poll up to 7.5s for the specific lecture network stream if not yet captured
          const startTime = Date.now();
          while (!streamUrl && (Date.now() - startTime < 7500)) {
            const sec = Math.round((Date.now() - startTime) / 1000);
            dlBtn.innerHTML = `<span>Detecting (${sec}s)...</span>`;

            matched = findLectureStream(it.title, it.num);
            if (matched && (matched.masterUrl || matched.url)) {
              const u = matched.masterUrl || matched.url;
              if (u && !u.startsWith('blob:')) {
                streamUrl = u;
                break;
              }
            }

            const vid = document.querySelector('video');
            if (vid && vid.paused) {
              try { vid.play().catch(() => {}); } catch (e) {}
            }

            if (currentActiveStream && currentActiveStream.masterUrl && !currentActiveStream.masterUrl.startsWith('blob:')) {
              const curNum = currentActiveStream.title ? currentActiveStream.title.match(/^(\d{1,3})\./) : null;
              const matchesNum = curNum && parseInt(curNum[1], 10) === it.num;
              const matchesTitle = currentActiveStream.title && (currentActiveStream.title.toLowerCase().includes(it.title.toLowerCase()) || it.title.toLowerCase().includes(currentActiveStream.title.toLowerCase()));
              if (matchesNum || (!curNum && (matchesTitle || (currentActiveStream.timestamp && currentActiveStream.timestamp >= startTime - 500)))) {
                streamUrl = currentActiveStream.masterUrl;
                lectureStreamMap.set(it.title, currentActiveStream);
                lectureStreamMap.set(`num_${it.num}`, currentActiveStream);
                break;
              }
            }

            try {
              const resp = await new Promise(res => {
                chrome.runtime.sendMessage({ type: 'GET_LATEST_TAB_STREAM' }, res);
              });
              if (resp && resp.item && resp.item.masterUrl && !resp.item.masterUrl.startsWith('blob:')) {
                const curNum = resp.item.title ? resp.item.title.match(/^(\d{1,3})\./) : null;
                const matchesNum = curNum && parseInt(curNum[1], 10) === it.num;
                const matchesTitle = resp.item.title && (resp.item.title.toLowerCase().includes(it.title.toLowerCase()) || it.title.toLowerCase().includes(resp.item.title.toLowerCase()));
                if (matchesNum || (!curNum && (matchesTitle || (resp.item.timestamp && resp.item.timestamp >= startTime - 500)))) {
                  streamUrl = resp.item.masterUrl;
                  lectureStreamMap.set(it.title, resp.item);
                  lectureStreamMap.set(`num_${it.num}`, resp.item);
                  break;
                }
              }
            } catch (e) {}

            await new Promise(r => setTimeout(r, 250));
          }

          if (!streamUrl || streamUrl.startsWith('blob:')) {
            dlBtn.disabled = false;
            dlBtn.innerHTML = `<span>Play to Load</span>`;
            showToast(`⚠️ Stream not detected yet for <b>${it.title}</b>. Click Play on the video to capture stream.`);
            setTimeout(() => {
              dlBtn.innerHTML = `<span>Download</span>`;
            }, 3500);
            return;
          }

          const taskId = `course_video_${it.num}_${Date.now()}`;
          const cleanTitle = it.title.replace(/[/\\?%*:|"<>]/g, '_').trim();
          const targetH = parseInt(persistentQualityKey.replace(/\D/g, ''), 10) || 480;

          chrome.runtime.sendMessage({
            type: 'START_BACKGROUND_DOWNLOAD',
            item: {
              taskId,
              title: cleanTitle,
              url: streamUrl,
              fallbackUrl: streamUrl,
              quality: persistentQualityKey,
              targetHeight: targetH,
              format: 'HLS',
              compressionMode: inPageCompressionMode || 'super'
            }
          });

          dlBtn.classList.add('queued');
          dlBtn.innerHTML = `<span>✓ Queued</span>`;
          showToast(`Queued ${cleanTitle} (${persistentQualityKey})!`);
          loadInPageQueue();
        });

        videosView.appendChild(row);
      });
    }

    renderVideosList();

    function escapeHtml(str) {
      return (str || '').replace(/[&<>'"]/g, tag => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;'
      }[tag] || tag));
    }

    function updateQueueBadge() {
      if (!queueBadge) return;
      const activeCount = inPageLocalTasks.filter(t => t.status === 'downloading' || t.status === 'transmuxing' || t.status === 'queued').length;
      if (activeCount > 0) {
        queueBadge.textContent = activeCount;
        queueBadge.style.display = 'inline-block';
      } else if (inPageLocalTasks.length > 0) {
        queueBadge.textContent = inPageLocalTasks.length;
        queueBadge.style.display = 'inline-block';
      } else {
        queueBadge.style.display = 'none';
      }
    }

    // In-Page Queue View Functions (100% matched to popup downloads logic)
    function renderQueueCards(tasks) {
      if (!queueView) return;
      queueView.innerHTML = '';
      if (!tasks || tasks.length === 0) {
        queueView.innerHTML = `
          <div class="vdh-empty-queue" style="text-align:center; padding:30px 10px; color:#94a3b8;">
            <p style="font-size:13px; font-weight:600; color:#e2e8f0;">No active downloads</p>
            <p style="font-size:11px; margin-top:4px;">Downloads started from the Videos tab or in-page bar will show live progress here.</p>
          </div>
        `;
        if (queueBadge) queueBadge.style.display = 'none';
        return;
      }

      const sorted = sortDownloadTasks(tasks);
      updateQueueBadge();

      // Top action row inside queue: Clear All button
      const topActions = document.createElement('div');
      topActions.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:2px 4px 6px 4px;';
      topActions.innerHTML = `
        <span style="font-size:11px; color:#94a3b8; font-weight:600;">Queue (${sorted.length})</span>
        <button id="vdhInPageClearAll" class="vdh-inpage-action-btn" style="color:#f87171; border-color:rgba(239,68,68,0.3);">✕ Clear All Tasks</button>
      `;
      topActions.querySelector('#vdhInPageClearAll').addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'CLEAR_ALL_TASKS' }, () => {
          inPageLocalTasks = [];
          renderQueueCards([]);
        });
      });
      queueView.appendChild(topActions);

      sorted.forEach(t => {
        const card = createInPageTaskCard(t);
        queueView.appendChild(card);
      });
    }

    function updateCardDomInPlace(card, t) {
      if (!card || !t) return;
      const fill = card.querySelector('.vdh-inpage-task-prog-fill');
      const pct = card.querySelector('.vdh-q-pct');
      const msg = card.querySelector('.vdh-q-msg');
      const segs = card.querySelector('.vdh-q-segs');
      const sizeBadge = card.querySelector('.vdh-q-size-badge');

      const sizeInfo = t.downloadedMB ? `${t.downloadedMB} / ${t.estimatedTotalMB || ''}` : (t.finalSizeMB || '');

      if (fill) fill.style.width = `${t.percent || 0}%`;
      if (pct) pct.textContent = `${t.percent || 0}%`;
      if (msg) msg.textContent = t.message || '';
      if (sizeBadge && sizeInfo) {
        sizeBadge.textContent = sizeInfo;
        sizeBadge.style.display = 'inline-block';
      }
      if (segs && t.totalSegments) {
        segs.textContent = `${t.completedSegments || 0} / ${t.totalSegments} segments cached`;
        segs.style.display = 'block';
      }
    }

    function syncInPageQueue(tasks) {
      if (!queueView) return;
      inPageLocalTasks = sortDownloadTasks(tasks || []);
      updateQueueBadge();

      if (queueView.style.display === 'none') return;

      if (inPageLocalTasks.length === 0) {
        if (!queueView.querySelector('.vdh-empty-queue')) {
          renderQueueCards([]);
        }
        return;
      }

      const existingCards = Array.from(queueView.querySelectorAll('.vdh-inpage-task-card'));
      const hasClearBtn = Boolean(queueView.querySelector('#vdhInPageClearAll'));

      const isSameStructure = hasClearBtn &&
        existingCards.length === inPageLocalTasks.length &&
        existingCards.every((c, i) => c.dataset.taskId === inPageLocalTasks[i].id && c.dataset.taskStatus === inPageLocalTasks[i].status);

      if (!isSameStructure) {
        renderQueueCards(inPageLocalTasks);
        return;
      }

      // Smooth in-place DOM updates: no rebuilding, no flicker, instantaneous 60fps!
      inPageLocalTasks.forEach((t, i) => {
        updateCardDomInPlace(existingCards[i], t);
      });
    }

    function createInPageTaskCard(t) {
      const card = document.createElement('div');
      const isActive = t.status === 'downloading' || t.status === 'transmuxing';
      card.className = `vdh-inpage-task-card ${isActive ? 'active-dl' : ''}`;
      card.dataset.taskId = t.id;
      card.dataset.taskStatus = t.status;

      let statusText = (t.status || 'queued').toUpperCase();
      if (t.status === 'transmuxing') statusText = 'TRANSMUXING';
      if (t.status === 'queued') statusText = 'QUEUED';

      let statusClass = 'downloading';
      if (t.status === 'queued') statusClass = 'queued';
      else if (t.status === 'paused') statusClass = 'paused';
      else if (t.status === 'completed') statusClass = 'completed';
      else if (t.status === 'error') statusClass = 'error';

      let buttonsHtml = '';
      if (isActive) {
        buttonsHtml = `
          <button class="vdh-inpage-action-btn vdh-q-pause" data-id="${t.id}">⏸ Pause</button>
          <button class="vdh-inpage-action-btn vdh-q-cancel" data-id="${t.id}" style="color:#f87171;">✕ Cancel</button>
        `;
      } else if (t.status === 'paused') {
        buttonsHtml = `
          <button class="vdh-inpage-action-btn vdh-q-resume" data-id="${t.id}" style="color:#34d399;">▶ Resume</button>
          <button class="vdh-inpage-action-btn vdh-q-cancel" data-id="${t.id}" style="color:#f87171;">✕ Delete</button>
        `;
      } else if (t.status === 'queued') {
        buttonsHtml = `
          <button class="vdh-inpage-action-btn vdh-q-cancel" data-id="${t.id}" style="color:#f87171;">✕ Cancel</button>
        `;
      } else if (t.status === 'completed') {
        buttonsHtml = `
          <button class="vdh-inpage-action-btn vdh-q-folder" data-dlid="${t.downloadId || ''}" style="color:#60a5fa;">📁 Folder</button>
          <button class="vdh-inpage-action-btn vdh-q-cancel" data-id="${t.id}">✕</button>
        `;
      } else if (t.status === 'error') {
        buttonsHtml = `
          <button class="vdh-inpage-action-btn vdh-q-resume" data-id="${t.id}" style="color:#34d399;">🔄 Retry</button>
          <button class="vdh-inpage-action-btn vdh-q-cancel" data-id="${t.id}" style="color:#f87171;">✕ Remove</button>
        `;
      }

      const sizeInfo = t.downloadedMB ? `${t.downloadedMB} / ${t.estimatedTotalMB || ''}` : (t.finalSizeMB || '');

      card.innerHTML = `
        <div class="vdh-inpage-task-top">
          <div style="flex:1; min-width:0;">
            <div class="vdh-inpage-task-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</div>
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-top:3px;">
              <span class="status-badge ${statusClass}">${statusText}</span>
              <span class="meta-pill highlight">${escapeHtml(t.quality || '480p')}</span>
              <span class="meta-pill">${escapeHtml(t.format || 'HLS')}</span>
              <span class="meta-pill vdh-q-size-badge" style="${sizeInfo ? '' : 'display:none;'}">${escapeHtml(sizeInfo || '')}</span>
            </div>
          </div>
        </div>
        <div class="vdh-inpage-task-prog-bg">
          <div class="vdh-inpage-task-prog-fill ${statusClass}" style="width:${t.percent || 0}%;"></div>
        </div>
        <div class="vdh-inpage-task-meta">
          <span class="vdh-q-msg" title="${escapeHtml(t.message || '')}">${escapeHtml(t.message || '')}</span>
          <span class="vdh-q-pct" style="font-weight:700; color:#e2e8f0;">${t.percent || 0}%</span>
        </div>
        <div class="vdh-q-segs" style="font-size:10px; color:#64748b; margin-top:2px; ${t.totalSegments ? '' : 'display:none;'}">
          ${t.totalSegments ? `${t.completedSegments || 0} / ${t.totalSegments} segments cached` : ''}
        </div>
        <div class="vdh-inpage-task-btns">${buttonsHtml}</div>
      `;

      // Event handlers
      card.querySelectorAll('.vdh-q-cancel').forEach(b => {
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const taskId = b.dataset.id;
          chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', taskId }, () => {
            inPageLocalTasks = inPageLocalTasks.filter(x => x.id !== taskId);
            renderQueueCards(inPageLocalTasks);
          });
        });
      });

      card.querySelectorAll('.vdh-q-pause').forEach(b => {
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const taskId = b.dataset.id;
          chrome.runtime.sendMessage({ type: 'PAUSE_DOWNLOAD', taskId }, () => {
            loadInPageQueue();
          });
        });
      });

      card.querySelectorAll('.vdh-q-resume').forEach(b => {
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const taskId = b.dataset.id;
          chrome.runtime.sendMessage({ type: 'RESUME_DOWNLOAD', taskId }, () => {
            loadInPageQueue();
          });
        });
      });

      card.querySelectorAll('.vdh-q-folder').forEach(b => {
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const dlid = parseInt(b.dataset.dlid, 10);
          if (dlid) chrome.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_IN_FOLDER', downloadId: dlid });
        });
      });

      return card;
    }

    function loadInPageQueue() {
      chrome.runtime.sendMessage({ type: 'GET_DOWNLOAD_TASKS' }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.tasks) {
          syncInPageQueue(res.tasks);
        }
      });
    }

    // Auto-poll tasks continuously every 500ms when queue tab is open or tasks are running
    setInterval(() => {
      if (batchWidgetEl && !batchWidgetEl.classList.contains('vdh-hidden')) {
        const isQueueVisible = queueView && queueView.style.display !== 'none';
        const hasActiveTasks = inPageLocalTasks.some(t => t.status === 'downloading' || t.status === 'transmuxing' || t.status === 'queued');
        if (isQueueVisible || hasActiveTasks) {
          loadInPageQueue();
        }
      }
    }, 500);

    // Initial load of queue tasks
    loadInPageQueue();

    updateInPageQueueView = (task) => {
      if (!task || !task.id) return;
      if (task.status === 'cancelled') {
        inPageLocalTasks = inPageLocalTasks.filter(x => x.id !== task.id);
        syncInPageQueue(inPageLocalTasks);
        return;
      }
      if (task.status === 'cleared') {
        inPageLocalTasks = [];
        syncInPageQueue([]);
        return;
      }

      const idx = inPageLocalTasks.findIndex(x => x.id === task.id);
      let statusChanged = false;
      if (idx >= 0) {
        if (inPageLocalTasks[idx].status !== task.status) statusChanged = true;
        inPageLocalTasks[idx] = task;
      } else {
        inPageLocalTasks.push(task);
        statusChanged = true;
      }

      inPageLocalTasks = sortDownloadTasks(inPageLocalTasks);
      updateQueueBadge();

      if (!queueView || queueView.style.display === 'none') return;

      // In-place ultra-fast DOM update if card already exists and status hasn't transitioned
      const existingCard = queueView.querySelector(`[data-task-id="${task.id}"]`);
      if (existingCard && !statusChanged) {
        updateCardDomInPlace(existingCard, task);
        return;
      }

      // Re-render / sync when new task appears or status changes (e.g. queued -> downloading -> completed)
      syncInPageQueue(inPageLocalTasks);
    };

    // Tab Switchers
    tabVideos.addEventListener('click', () => {
      tabVideos.classList.add('active');
      tabQueue.classList.remove('active');
      videosView.style.display = 'flex';
      queueView.style.display = 'none';
      renderVideosList();
    });

    tabQueue.addEventListener('click', () => {
      tabQueue.classList.add('active');
      tabVideos.classList.remove('active');
      videosView.style.display = 'none';
      queueView.style.display = 'flex';
      loadInPageQueue();
    });

    function hideWidget() {
      batchWidgetEl.classList.add('vdh-hidden');
      batchWidgetEl.style.setProperty('display', 'none', 'important');
      batchMinPillEl.classList.remove('vdh-hidden');
      batchMinPillEl.style.setProperty('display', 'flex', 'important');
    }

    function showWidget() {
      batchWidgetEl.classList.remove('vdh-hidden');
      batchWidgetEl.style.setProperty('display', 'flex', 'important');
      batchMinPillEl.classList.add('vdh-hidden');
      batchMinPillEl.style.setProperty('display', 'none', 'important');
      renderVideosList();
      loadInPageQueue();
    }

    minBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      hideWidget();
    });

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      hideWidget();
    });

    batchMinPillEl.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      showWidget();
    });

    // Sequential 100% Unique Batch Downloader (Never duplicates Video 06)
    batchBtn.addEventListener('click', async () => {
      if (isBatchDownloading) return;
      isBatchDownloading = true;
      batchBtn.style.display = 'none';
      statusEl.style.display = 'block';

      const freshItems = findCoursePlaylistItems();
      statusEl.textContent = `Starting batch queue for ${freshItems.length} videos...`;

      // Switch to Queue Tab so user can see live queue progress
      tabQueue.click();

      for (let i = 0; i < freshItems.length; i++) {
        const item = freshItems[i];
        statusEl.textContent = `[${i + 1}/${freshItems.length}] Activating and queueing: ${item.title}...`;

        activeLecture = { num: item.num, title: item.title, id: `lecture_${item.num}` };
        window.__VDH_LAST_CLICKED_LECTURE_TITLE__ = item.title;

        try {
          triggerClassplusLectureClick(item.element);
        } catch (e) {}

        document.querySelectorAll('.vdh-inpage-bar').forEach(b => {
          b._vdh_stream = null;
        });

        // Check if stream already intercepted for this lecture
        let matched = findLectureStream(item.title, item.num);
        let streamUrl = (matched && (matched.masterUrl || matched.url)) || '';
        if (streamUrl && streamUrl.startsWith('blob:')) streamUrl = '';

        // Poll up to 7.5s for authentic network stream of this specific lecture if not yet captured
        const startTime = Date.now();
        while (!streamUrl && (Date.now() - startTime < 7500)) {
          const sec = Math.round((Date.now() - startTime) / 1000);
          statusEl.textContent = `[${i + 1}/${freshItems.length}] Detecting stream (${sec}s): ${item.title}...`;

          matched = findLectureStream(item.title, item.num);
          if (matched && (matched.masterUrl || matched.url)) {
            const u = matched.masterUrl || matched.url;
            if (u && !u.startsWith('blob:')) {
              streamUrl = u;
              break;
            }
          }

          const vid = document.querySelector('video');
          if (vid && vid.paused) {
            try { vid.play().catch(() => {}); } catch (e) {}
          }

          if (currentActiveStream && currentActiveStream.masterUrl && !currentActiveStream.masterUrl.startsWith('blob:')) {
            const curNum = currentActiveStream.title ? currentActiveStream.title.match(/^(\d{1,3})\./) : null;
            const matchesNum = curNum && parseInt(curNum[1], 10) === item.num;
            const matchesTitle = currentActiveStream.title && (currentActiveStream.title.toLowerCase().includes(item.title.toLowerCase()) || item.title.toLowerCase().includes(currentActiveStream.title.toLowerCase()));
            if (matchesNum || (!curNum && (matchesTitle || (currentActiveStream.timestamp && currentActiveStream.timestamp >= startTime - 500)))) {
              streamUrl = currentActiveStream.masterUrl;
              lectureStreamMap.set(item.title, currentActiveStream);
              lectureStreamMap.set(`num_${item.num}`, currentActiveStream);
              break;
            }
          }

          try {
            const resp = await new Promise(res => {
              chrome.runtime.sendMessage({ type: 'GET_LATEST_TAB_STREAM' }, res);
            });
            if (resp && resp.item && resp.item.masterUrl && !resp.item.masterUrl.startsWith('blob:')) {
              const curNum = resp.item.title ? resp.item.title.match(/^(\d{1,3})\./) : null;
              const matchesNum = curNum && parseInt(curNum[1], 10) === item.num;
              const matchesTitle = resp.item.title && (resp.item.title.toLowerCase().includes(item.title.toLowerCase()) || item.title.toLowerCase().includes(resp.item.title.toLowerCase()));
              if (matchesNum || (!curNum && (matchesTitle || (resp.item.timestamp && resp.item.timestamp >= startTime - 500)))) {
                streamUrl = resp.item.masterUrl;
                lectureStreamMap.set(item.title, resp.item);
                lectureStreamMap.set(`num_${item.num}`, resp.item);
                break;
              }
            }
          } catch (e) {}

          await new Promise(r => setTimeout(r, 250));
        }

        if (!streamUrl || streamUrl.startsWith('blob:')) {
          showToast(`⚠️ Skipped ${item.title}: stream not captured. Start video manually to download.`);
          continue;
        }

        const taskId = `course_video_${item.num}_${Date.now()}`;
        const cleanTitle = item.title.replace(/[/\\?%*:|"<>]/g, '_').trim();
        const targetH = parseInt(persistentQualityKey.replace(/\D/g, ''), 10) || 480;

        chrome.runtime.sendMessage({
          type: 'START_BACKGROUND_DOWNLOAD',
          item: {
            taskId,
            title: cleanTitle,
            url: streamUrl,
            fallbackUrl: streamUrl,
            quality: persistentQualityKey,
            targetHeight: targetH,
            format: 'HLS',
            compressionMode: inPageCompressionMode || 'super'
          }
        });

        loadInPageQueue();
      }

      statusEl.innerHTML = `✓ <b>All ${freshItems.length} videos queued!</b><br>Downloading one-by-one in background into <code>D:\\CoCo\\video\\Math</code>.`;
      setTimeout(() => {
        batchBtn.style.display = 'flex';
      }, 5000);
    });
  }

  setInterval(initCourseBatchWidget, 2000);

})();
