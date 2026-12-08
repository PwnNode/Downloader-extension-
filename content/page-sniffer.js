/**
 * Video DownloadHelper - In-Page Sniffer (Runs in MAIN World context)
 * Intercepts network calls (fetch, XHR), player APIs, and extracts multi-resolution video streams.
 */

(function () {
  'use strict';

  if (window.__VDH_PAGE_SNIFFER_LOADED__) return;
  window.__VDH_PAGE_SNIFFER_LOADED__ = true;

  function postToExtension(type, payload) {
    try {
      window.postMessage({
        source: 'VDH_SNIFFER',
        type,
        payload
      }, '*');
    } catch (e) {}
  }

  function resolveUrl(rel, base) {
    try {
      return new URL(rel, base).href;
    } catch (e) {
      return rel;
    }
  }

  function formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes <= 0) return null;
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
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

  function getBestSnifferTitle(pageTitle) {
    try {
      const candidates = Array.from(document.querySelectorAll('h1, h2, h3, h4, [class*="title"], [class*="Title"], [class*="lecture"]'));
      for (const el of candidates) {
        if (el.closest && (el.closest('.vdh-inpage-bar') || el.closest('.vdh-course-batch-widget'))) continue;
        const txt = (el.innerText || el.textContent || '').replace(/\s*\d{1,2}:\d{2}(:\d{2})?.*$/, '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
        const m = txt.match(/^(\d{1,3})\.\s*(.+)/);
        if (m) {
          const t = `${m[1]}. ${m[2]}`.trim();
          if (t && !t.toLowerCase().includes('content store')) {
            return t;
          }
        }
      }
    } catch (e) {}

    if (window.__VDH_LAST_CLICKED_LECTURE_TITLE__ && !window.__VDH_LAST_CLICKED_LECTURE_TITLE__.toLowerCase().includes('content store')) {
      return window.__VDH_LAST_CLICKED_LECTURE_TITLE__;
    }
    const t = pageTitle || document.title;
    if (t && !t.toLowerCase().includes('content store')) {
      return t;
    }
    return 'Lecture Video';
  }

  // Parse HLS master playlist into individual resolution variants
  function parseHlsVariants(m3u8Text, masterUrl, pageTitle) {
    const lines = m3u8Text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const variants = [];

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const info = lines[i];
        const nextUrlLine = lines[i + 1];

        if (nextUrlLine && !nextUrlLine.startsWith('#')) {
          const resMatch = info.match(/RESOLUTION=(\d+x(\d+))/i);
          const bwMatch = info.match(/BANDWIDTH=(\d+)/i);
          const nameMatch = info.match(/NAME="([^"]+)"/i);

          const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
          const resolution = resMatch ? resMatch[1] : '';
          const height = resMatch ? resMatch[2] : (nameMatch ? nameMatch[1].replace(/\D/g, '') : '');
          const quality = height ? getQualityLabelFromHeight(height) : (nameMatch ? nameMatch[1] : `${Math.round(bandwidth / 1000)}k`);

          const variantUrl = resolveUrl(nextUrlLine, masterUrl);

          variants.push({
            quality,
            resolution,
            height: parseInt(height || '0', 10),
            bandwidth,
            url: variantUrl,
            format: 'HLS',
            isHlsVariant: true
          });
        }
      }
    }

    if (variants.length > 0) {
      // Sort highest resolution first, then highest bandwidth
      variants.sort((a, b) => {
        const hA = a.height || 0;
        const hB = b.height || 0;
        if (hB !== hA) return hB - hA;
        return (b.bandwidth || 0) - (a.bandwidth || 0);
      });

      // Deduplicate: Keep highest bitrate variant for each resolution tier
      const seenHeights = new Set();
      const uniqueVariants = [];
      for (const v of variants) {
        const h = v.height || 0;
        if (!seenHeights.has(h)) {
          seenHeights.add(h);
          uniqueVariants.push(v);
        }
      }

      postToExtension('MULTI_RESOLUTION_STREAM', {
        title: getBestSnifferTitle(pageTitle),
        masterUrl,
        mediaType: 'hls',
        variants: uniqueVariants,
        pageUrl: window.location.href,
        timestamp: Date.now()
      });
      return true;
    }
    return false;
  }

  function deriveSiblingUrl(url, targetH) {
    if (!url) return url;
    try {
      const u = new URL(url);
      const targetHStr = String(targetH);
      const targetHStrP = targetHStr + 'p';

      if (/(\b|_|\/)(1080|720|480|360|240)(p)?(_\d+)?(\.m3u8|\/)/i.test(u.pathname)) {
        const newPath = u.pathname.replace(/(\b|_|\/)(1080|720|480|360|240)(p)?(_\d+)?(\.m3u8|\/)/i, (match, prefix, h, p, suffix, ext) => {
          const hasP = Boolean(p);
          const replH = hasP ? targetHStrP : targetHStr;
          return prefix + replH + (suffix || '') + ext;
        });
        u.pathname = newPath;
        return u.href;
      }

      if (/\/(1080|720|480|360|240)(p)?\//i.test(u.pathname)) {
        u.pathname = u.pathname.replace(/\/(1080|720|480|360|240)(p)?\//i, (match, h, p) => {
          return '/' + (p ? targetHStrP : targetHStr) + '/';
        });
        return u.href;
      }

      if (u.searchParams.has('resolution') || u.searchParams.has('quality')) {
        if (u.searchParams.has('resolution')) u.searchParams.set('resolution', targetHStrP);
        if (u.searchParams.has('quality')) u.searchParams.set('quality', targetHStrP);
        return u.href;
      }

      return url;
    } catch (e) {
      return url;
    }
  }

  function emitSiblingVariants(url, pageTitle) {
    const hasToken = /[?&](token|Policy|Signature|Key-Pair-Id|hdnts)=/i.test(url);
    const siblingVariants = [
      { quality: '720p (HD)', shortLabel: '720p', resolution: '1280x720', height: 720, url: hasToken ? url : deriveSiblingUrl(url, 720), bandwidth: 2000000, format: 'HLS', isHlsVariant: true },
      { quality: '480p (SD - Clear Text)', shortLabel: '480p', resolution: '854x480', height: 480, url: hasToken ? url : deriveSiblingUrl(url, 480), bandwidth: 1000000, format: 'HLS', isHlsVariant: true },
      { quality: '360p (Medium - Data Saver)', shortLabel: '360p', resolution: '640x360', height: 360, url: hasToken ? url : deriveSiblingUrl(url, 360), bandwidth: 550000, format: 'HLS', isHlsVariant: true },
      { quality: '240p (Low - Minimal Size)', shortLabel: '240p', resolution: '426x240', height: 240, url: hasToken ? url : deriveSiblingUrl(url, 240), bandwidth: 280000, format: 'HLS', isHlsVariant: true }
    ];

    postToExtension('MULTI_RESOLUTION_STREAM', {
      title: getBestSnifferTitle(pageTitle),
      masterUrl: url,
      mediaType: 'hls',
      variants: siblingVariants,
      pageUrl: window.location.href,
      timestamp: Date.now()
    });
  }

  // Check and parse responses
  async function inspectResponse(url, clone) {
    if (!url) return;
    const cleanUrl = url.split('?')[0].toLowerCase();

    // 1. Check for HLS master playlist or media playlist
    if (cleanUrl.endsWith('.m3u8') || url.includes('.m3u8')) {
      try {
        const text = await clone.text();
        if (text.includes('#EXTM3U')) {
          const hasMaster = parseHlsVariants(text, url, document.title);
          if (!hasMaster && text.includes('#EXTINF:')) {
            emitSiblingVariants(url, document.title);
          }
        }
      } catch (e) {}
      return;
    }

    // 2. Direct progressive video check
    if (/\.(mp4|webm|m4v|flv|mov)(\?.*)?$/i.test(url)) {
      postToExtension('SINGLE_MEDIA_DETECTED', {
        title: document.title || 'Video File',
        url,
        mediaType: cleanUrl.endsWith('.webm') ? 'webm' : 'mp4',
        pageUrl: window.location.href,
        timestamp: Date.now()
      });
      return;
    }
  }

  // Hook window.fetch
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
      if (reqUrl) {
        inspectResponse(reqUrl, response.clone());
      }
    } catch (e) {}
    return response;
  };

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__vdh_url = typeof url === 'string' ? url : (url ? url.toString() : '');
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      try {
        const url = this.__vdh_url;
        if (!url) return;
        const cleanUrl = url.split('?')[0].toLowerCase();
        if (cleanUrl.endsWith('.m3u8') || url.includes('.m3u8')) {
          let text = '';
          try {
            if (!this.responseType || this.responseType === 'text') {
              text = this.responseText;
            } else if (this.responseType === 'arraybuffer' && this.response) {
              text = new TextDecoder('utf-8').decode(this.response);
            }
          } catch (e) {}

          if (text && text.includes('#EXTM3U')) {
            const hasMaster = parseHlsVariants(text, url, document.title);
            if (!hasMaster && text.includes('#EXTINF:')) {
              emitSiblingVariants(url, document.title);
            }
          }
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };

  // Platform Sniffer: YouTube & HTML5 video metadata
  function scanPlatformVideoPlayers() {
    // 1. YouTube Player check
    try {
      const playerEl = document.getElementById('movie_player');
      const playerResponse = (playerEl && typeof playerEl.getPlayerResponse === 'function') 
        ? playerEl.getPlayerResponse() 
        : (window.ytInitialPlayerResponse || null);

      if (playerResponse && playerResponse.streamingData) {
        const title = playerResponse.videoDetails ? playerResponse.videoDetails.title : document.title;
        const durationSec = playerResponse.videoDetails ? parseInt(playerResponse.videoDetails.lengthSeconds, 10) : 0;
        const variants = [];

        // Check combined progressive formats (Audio + Video)
        const formats = playerResponse.streamingData.formats || [];
        formats.forEach(f => {
          if (f.url) {
            variants.push({
              quality: f.qualityLabel || `${f.height || 360}p`,
              resolution: `${f.width || ''}x${f.height || ''}`,
              height: f.height || 360,
              bitrate: f.bitrate,
              url: f.url,
              format: 'MP4',
              hasAudio: true,
              sizeBytes: f.contentLength ? parseInt(f.contentLength, 10) : null,
              formattedSize: f.contentLength ? formatBytes(parseInt(f.contentLength, 10)) : null
            });
          }
        });

        // Check adaptive formats (1080p, 720p, 480p, 360p, Audio)
        const adaptive = playerResponse.streamingData.adaptiveFormats || [];
        adaptive.forEach(f => {
          if (f.url) {
            const isVideo = (f.mimeType || '').startsWith('video/');
            const isAudio = (f.mimeType || '').startsWith('audio/');

            if (isVideo && f.height) {
              // Add video variant if not duplicate quality
              if (!variants.some(v => v.quality === f.qualityLabel && v.url === f.url)) {
                variants.push({
                  quality: f.qualityLabel || `${f.height}p`,
                  resolution: `${f.width || ''}x${f.height || ''}`,
                  height: f.height,
                  bitrate: f.bitrate,
                  url: f.url,
                  format: (f.mimeType || '').includes('webm') ? 'WebM' : 'MP4',
                  hasAudio: false,
                  sizeBytes: f.contentLength ? parseInt(f.contentLength, 10) : null,
                  formattedSize: f.contentLength ? formatBytes(parseInt(f.contentLength, 10)) : null
                });
              }
            } else if (isAudio && (f.mimeType || '').includes('mp4a')) {
              // High quality audio
              variants.push({
                quality: 'Audio Only (M4A)',
                resolution: 'Audio',
                height: 0,
                bitrate: f.bitrate,
                url: f.url,
                format: 'M4A',
                isAudioOnly: true,
                sizeBytes: f.contentLength ? parseInt(f.contentLength, 10) : null,
                formattedSize: f.contentLength ? formatBytes(parseInt(f.contentLength, 10)) : null
              });
            }
          }
        });

        // If HLS manifest URL is provided by YouTube
        if (playerResponse.streamingData.hlsManifestUrl) {
          fetch(playerResponse.streamingData.hlsManifestUrl)
            .then(r => r.text())
            .then(txt => parseHlsVariants(txt, playerResponse.streamingData.hlsManifestUrl, title))
            .catch(() => {});
        }

        if (variants.length > 0) {
          variants.sort((a, b) => (b.height || 0) - (a.height || 0));
          postToExtension('MULTI_RESOLUTION_STREAM', {
            title,
            mediaType: 'youtube',
            variants,
            duration: durationSec,
            pageUrl: window.location.href,
            timestamp: Date.now()
          });
        }
      }
    } catch (e) {}

    // 2. Vimeo Player check
    try {
      if (window.__player_config && window.__player_config.request && window.__player_config.request.files) {
        const files = window.__player_config.request.files;
        const prog = files.progressive || [];
        if (prog.length > 0) {
          const variants = prog.map(p => ({
            quality: `${p.quality} (${p.height || p.quality}p)`,
            resolution: `${p.width || ''}x${p.height || ''}`,
            height: parseInt(p.quality, 10) || 720,
            url: p.url,
            format: 'MP4'
          })).sort((a, b) => b.height - a.height);

          postToExtension('MULTI_RESOLUTION_STREAM', {
            title: document.title,
            mediaType: 'vimeo',
            variants,
            pageUrl: window.location.href,
            timestamp: Date.now()
          });
        }
      }
    } catch (e) {}

    // 3. Scan HTML5 video elements for multiple source tags
    try {
      const videos = document.querySelectorAll('video');
      videos.forEach(v => {
        const sources = v.querySelectorAll('source');
        if (sources.length > 1) {
          const variants = [];
          sources.forEach(s => {
            if (s.src && !s.src.startsWith('blob:') && !s.src.startsWith('data:')) {
              const res = s.getAttribute('size') || s.getAttribute('res') || s.getAttribute('label') || '';
              const height = parseInt(res, 10) || (v.videoHeight || 720);
              const quality = res ? `${res}p` : getQualityLabelFromHeight(height);
              variants.push({
                quality,
                resolution: `${v.videoWidth || ''}x${height}`,
                height,
                url: s.src,
                format: (s.type || '').includes('webm') ? 'WebM' : 'MP4'
              });
            }
          });

          if (variants.length > 0) {
            variants.sort((a, b) => b.height - a.height);
            postToExtension('MULTI_RESOLUTION_STREAM', {
              title: document.title,
              mediaType: 'html5_multi',
              variants,
              pageUrl: window.location.href,
              timestamp: Date.now()
            });
          }
        }
      });
    } catch (e) {}
  }

  // Periodic scan & on user interaction
  setInterval(scanPlatformVideoPlayers, 2000);
  window.addEventListener('play', scanPlatformVideoPlayers, true);
  window.addEventListener('yt-navigate-finish', scanPlatformVideoPlayers, true);

  // Initial trigger
  setTimeout(scanPlatformVideoPlayers, 1000);
})();
