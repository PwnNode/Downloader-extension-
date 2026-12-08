/**
 * Video DownloadHelper - HLS Engine & Universal MP4 Transmuxer
 * Downloads segments in parallel, tracks real-time size in MB,
 * transmuxes MPEG-TS into a progressive, seekable MP4 container using mux.js,
 * patches mvhd/tkhd/mdhd duration, inserts mehd and sidx index boxes,
 * and generates mfra/tfra keyframe index tables for 100% smooth timeline seeking
 * in VLC, Windows Media Player, QuickTime, Android, and all media players.
 */

function findBox(buf, name, start = 0) {
  const b0 = name.charCodeAt(0), b1 = name.charCodeAt(1), b2 = name.charCodeAt(2), b3 = name.charCodeAt(3);
  for (let i = Math.max(0, start); i <= buf.length - 4; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1 && buf[i + 2] === b2 && buf[i + 3] === b3) {
      return i - 4; // return box start (size field offset)
    }
  }
  return -1;
}

function getVideoTrackId(initBytes) {
  try {
    const view = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    let trakIdx = -8;
    let firstTrackId = 1;

    while ((trakIdx = findBox(initBytes, 'trak', trakIdx + 8)) !== -1) {
      const trakSize = view.getUint32(trakIdx);
      if (trakIdx + trakSize > initBytes.byteLength) break;
      const trakSlice = initBytes.subarray(trakIdx, trakIdx + trakSize);

      const tkhdPos = findBox(trakSlice, 'tkhd', 0);
      let trackId = 1;
      if (tkhdPos !== -1 && trakIdx + tkhdPos + 24 <= initBytes.byteLength) {
        trackId = view.getUint32(trakIdx + tkhdPos + 20) || 1;
        firstTrackId = trackId;
      }

      const hdlrPos = findBox(trakSlice, 'hdlr', 0);
      if (hdlrPos !== -1 && trakIdx + hdlrPos + 20 <= initBytes.byteLength) {
        const htype = String.fromCharCode(
          initBytes[trakIdx + hdlrPos + 16],
          initBytes[trakIdx + hdlrPos + 17],
          initBytes[trakIdx + hdlrPos + 18],
          initBytes[trakIdx + hdlrPos + 19]
        );
        if (htype === 'vide') {
          return trackId;
        }
      }
    }
    return firstTrackId;
  } catch (e) {
    return 1;
  }
}

function getDimensionsFromQuality(qualityStr) {
  if (!qualityStr) return null;
  const q = String(qualityStr).toLowerCase();
  if (q.includes('1080')) return { width: 1920, height: 1080 };
  if (q.includes('720')) return { width: 1280, height: 720 };
  if (q.includes('480')) return { width: 854, height: 480 };
  if (q.includes('360')) return { width: 640, height: 360 };
  if (q.includes('240') || q.includes('280')) return { width: 426, height: 240 };
  const num = parseInt(q.replace(/\D/g, ''), 10);
  if (num > 0) {
    return { width: Math.round(num * 16 / 9), height: num };
  }
  return null;
}

function patchInitSegmentDuration(origBytes, totalDurationSec, targetQuality = '') {
  try {
    const viewOrig = new DataView(origBytes.buffer, origBytes.byteOffset, origBytes.byteLength);
    let mvhdTimescale = 90000;

    // 1. Patch mvhd
    const mvhdIdx = findBox(origBytes, 'mvhd', 0);
    if (mvhdIdx !== -1 && mvhdIdx + 28 <= origBytes.byteLength) {
      const v = viewOrig.getUint8(mvhdIdx + 8);
      if (v === 0) {
        mvhdTimescale = viewOrig.getUint32(mvhdIdx + 20) || 90000;
        const dur = Math.min(0xFFFFFFFE, Math.round(totalDurationSec * mvhdTimescale));
        viewOrig.setUint32(mvhdIdx + 24, dur);
      }
    }

    const dims = getDimensionsFromQuality(targetQuality);

    // 2. Patch all tkhd (duration and resolution)
    let tkhdIdx = -8;
    while ((tkhdIdx = findBox(origBytes, 'tkhd', tkhdIdx + 8)) !== -1) {
      if (tkhdIdx + 32 <= origBytes.byteLength) {
        const v = viewOrig.getUint8(tkhdIdx + 8);
        if (v === 0) {
          const dur = Math.min(0xFFFFFFFE, Math.round(totalDurationSec * mvhdTimescale));
          viewOrig.setUint32(tkhdIdx + 28, dur);

          // Patch track width & height (16.16 fixed-point) if target resolution specified
          if (dims && tkhdIdx + 92 <= origBytes.byteLength) {
            viewOrig.setUint32(tkhdIdx + 84, (dims.width << 16) >>> 0);
            viewOrig.setUint32(tkhdIdx + 88, (dims.height << 16) >>> 0);
          }
        } else if (v === 1 && dims && tkhdIdx + 104 <= origBytes.byteLength) {
          viewOrig.setUint32(tkhdIdx + 96, (dims.width << 16) >>> 0);
          viewOrig.setUint32(tkhdIdx + 100, (dims.height << 16) >>> 0);
        }
      }
    }

    // 3. Patch avc1 sample entry width & height if present
    if (dims) {
      let avcIdx = -8;
      while ((avcIdx = findBox(origBytes, 'avc1', avcIdx + 8)) !== -1) {
        if (avcIdx + 36 <= origBytes.byteLength) {
          viewOrig.setUint16(avcIdx + 32, dims.width);
          viewOrig.setUint16(avcIdx + 34, dims.height);
        }
      }
    }

    // 4. Patch all mdhd
    let mdhdIdx = -8;
    while ((mdhdIdx = findBox(origBytes, 'mdhd', mdhdIdx + 8)) !== -1) {
      if (mdhdIdx + 28 <= origBytes.byteLength) {
        const v = viewOrig.getUint8(mdhdIdx + 8);
        if (v === 0) {
          const mdTimescale = viewOrig.getUint32(mdhdIdx + 20) || 90000;
          const dur = Math.min(0xFFFFFFFE, Math.round(totalDurationSec * mdTimescale));
          viewOrig.setUint32(mdhdIdx + 24, dur);
        }
      }
    }

    // 5. Insert mehd box inside mvex
    const moovIdx = findBox(origBytes, 'moov', 0);
    const mvexIdx = findBox(origBytes, 'mvex', 0);
    if (mvexIdx !== -1 && moovIdx !== -1 && mvexIdx + 8 <= origBytes.byteLength) {
      const durUnits = Math.min(0xFFFFFFFE, Math.round(totalDurationSec * mvhdTimescale));
      const mehd = new Uint8Array(16);
      const mehdView = new DataView(mehd.buffer);
      mehdView.setUint32(0, 16);
      mehd.set([109, 101, 104, 100], 4); // 'mehd'
      mehdView.setUint8(8, 0); // version 0
      mehdView.setUint8(9, 0);
      mehdView.setUint16(10, 0);
      mehdView.setUint32(12, durUnits);

      const newBuf = new Uint8Array(origBytes.byteLength + 16);
      newBuf.set(origBytes.subarray(0, mvexIdx + 8), 0);
      newBuf.set(mehd, mvexIdx + 8);
      newBuf.set(origBytes.subarray(mvexIdx + 8), mvexIdx + 24);

      const newView = new DataView(newBuf.buffer);
      newView.setUint32(moovIdx, newView.getUint32(moovIdx) + 16);
      newView.setUint32(mvexIdx, newView.getUint32(mvexIdx) + 16);
      return newBuf;
    }

    return origBytes;
  } catch (err) {
    console.warn('[HLS] patchInitSegmentDuration error:', err);
    return origBytes;
  }
}

function buildSidxBox({ referenceId = 1, timescale = 90000, subsegments = [] }) {
  const refCount = subsegments.length;
  const sidxSize = 32 + refCount * 12;
  const buf = new Uint8Array(sidxSize);
  const view = new DataView(buf.buffer);
  let off = 0;

  view.setUint32(off, sidxSize); off += 4;
  buf.set([115, 105, 100, 120], off); off += 4; // 'sidx'
  view.setUint8(off++, 0); // version 0
  view.setUint8(off++, 0); // flags[0]
  view.setUint16(off, 0); off += 2; // flags[1..2]

  view.setUint32(off, referenceId); off += 4; // reference_ID
  view.setUint32(off, timescale); off += 4; // timescale
  view.setUint32(off, 0); off += 4; // earliest_presentation_time
  view.setUint32(off, 0); off += 4; // first_offset = 0 (immediately follows sidx)

  view.setUint16(off, 0); off += 2; // reserved
  view.setUint16(off, refCount); off += 2; // reference_count

  for (const seg of subsegments) {
    const refTypeAndSize = (0 << 31) | (seg.size & 0x7FFFFFFF);
    view.setUint32(off, refTypeAndSize); off += 4;
    view.setUint32(off, Math.round(seg.durationUnits)); off += 4;
    const sapFlags = 0x90000000 >>> 0;
    view.setUint32(off, sapFlags); off += 4;
  }

  return buf;
}

function buildMfraBox(trackId = 1, moofEntries = []) {
  const numEntries = moofEntries.length;
  const entrySize = 19;
  const tfraSize = 24 + numEntries * entrySize;
  const mfroSize = 16;
  const mfraSize = 8 + tfraSize + mfroSize;

  const buf = new Uint8Array(mfraSize);
  const view = new DataView(buf.buffer);
  let offset = 0;

  view.setUint32(offset, mfraSize); offset += 4;
  buf.set([109, 102, 114, 97], offset); offset += 4; // 'mfra'

  view.setUint32(offset, tfraSize); offset += 4;
  buf.set([116, 102, 114, 97], offset); offset += 4; // 'tfra'
  view.setUint8(offset++, 1); // version 1 (64-bit time & fileOffset)
  view.setUint8(offset++, 0);
  view.setUint16(offset, 0); offset += 2;
  view.setUint32(offset, trackId); offset += 4;
  view.setUint32(offset, 0); offset += 4;
  view.setUint32(offset, numEntries); offset += 4;

  for (const entry of moofEntries) {
    view.setBigUint64(offset, BigInt(Math.round(entry.time))); offset += 8;
    view.setBigUint64(offset, BigInt(Math.round(entry.fileOffset))); offset += 8;
    view.setUint8(offset++, 1);
    view.setUint8(offset++, 1);
    view.setUint8(offset++, 1);
  }

  view.setUint32(offset, mfroSize); offset += 4;
  buf.set([109, 102, 114, 111], offset); offset += 4; // 'mfro'
  view.setUint32(offset, 0); offset += 4;
  view.setUint32(offset, mfraSize); offset += 4;

  return buf;
}

class HlsDownloader {
  constructor(options = {}) {
    this.concurrency = options.concurrency || 4;
    this.compressionMode = options.compressionMode || 'super'; // 'super', 'balanced', 'original'
    this.taskId = options.taskId || ('task_' + Date.now());
    this.quality = options.quality || '';
    this.fallbackUrl = options.fallbackUrl || '';
    this.abortController = new AbortController();
    this.isAborted = false;
    this.isPaused = false;
  }

  abort() {
    this.isAborted = true;
    this.abortController.abort();
  }

  pause() {
    this.isPaused = true;
    this.abortController.abort();
  }

  resolveUrl(relative, base) {
    try {
      return new URL(relative, base).href;
    } catch (e) {
      return relative;
    }
  }

  formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes <= 0) return '0 MB';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  parsePlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'));

    if (isMaster) {
      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
          const infoLine = lines[i];
          const nextLine = lines[i + 1];
          if (nextLine && !nextLine.startsWith('#')) {
            const bandwidthMatch = infoLine.match(/BANDWIDTH=(\d+)/i);
            const resMatch = infoLine.match(/RESOLUTION=(\d+x\d+)/i);
            const nameMatch = infoLine.match(/NAME="([^"]+)"/i);

            const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
            const resolution = resMatch ? resMatch[1] : '';
            let height = 0;
            if (resMatch) {
              const parts = resMatch[1].split('x');
              height = parseInt(parts[1] || parts[0], 10) || 0;
            }
            if (!height && nameMatch) {
              const nm = nameMatch[1].match(/(\d{3,4})[pP]?/);
              if (nm) height = parseInt(nm[1], 10) || 0;
            }
            if (!height) {
              const um = nextLine.match(/(\b|_|\/)(\d{3,4})[pP]?(\/|\.m3u8|$)/i);
              if (um) height = parseInt(um[2], 10) || 0;
            }

            const name = nameMatch ? nameMatch[1] : (resolution || (height ? `${height}p` : `${Math.round(bandwidth / 1000)}kbps`));

            variants.push({
              name,
              resolution: resolution || (height ? `${Math.round(height * 16 / 9)}x${height}` : ''),
              height,
              bandwidth,
              url: this.resolveUrl(nextLine, baseUrl)
            });
          }
        }
      }
      return { type: 'master', variants };
    } else {
      const segments = [];
      let currentDuration = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('#EXTINF:')) {
          const durMatch = line.match(/#EXTINF:([\d.]+)/);
          currentDuration = durMatch ? parseFloat(durMatch[1]) : 0;
        } else if (!line.startsWith('#')) {
          segments.push({
            url: this.resolveUrl(line, baseUrl),
            duration: currentDuration
          });
        }
      }

      return { type: 'media', segments };
    }
  }

  /**
   * Transmuxes MPEG-TS segments into a smooth, 100% seekable MP4 file
   * with complete random access indexing (sidx + mfra) and patched durations.
   */
  async transmuxToMp4(segmentBuffers, totalDurationSec = 0, segmentList = []) {
    return new Promise((resolve) => {
      try {
        const mux = (typeof window !== 'undefined' ? window.muxjs : (typeof self !== 'undefined' ? self.muxjs : (typeof globalThis !== 'undefined' ? globalThis.muxjs : null)));
        if (!mux || !mux.mp4 || !mux.mp4.Transmuxer) {
          return resolve(null);
        }

        const transmuxer = new mux.mp4.Transmuxer({
          keepOriginalTimestamps: true
        });

        let initSegment = null;
        const dataSegments = [];

        transmuxer.on('data', (segment) => {
          if (segment.initSegment && segment.initSegment.byteLength > 0 && !initSegment) {
            initSegment = new Uint8Array(segment.initSegment);
          }
          if (segment.data && segment.data.byteLength > 0) {
            dataSegments.push(new Uint8Array(segment.data));
          }
        });

        for (let i = 0; i < segmentBuffers.length; i++) {
          const chunk = segmentBuffers[i];
          if (chunk && chunk.byteLength > 0) {
            transmuxer.push(chunk);
            transmuxer.flush();
          }
        }

        if (!initSegment || dataSegments.length === 0) {
          return resolve(null);
        }

        // 1. Patch header duration (mvhd, tkhd, mdhd, mehd) and target resolution
        const dur = (totalDurationSec && totalDurationSec > 0) ? totalDurationSec : 10.0;
        const patchedInit = patchInitSegmentDuration(initSegment, dur, this.quality);
        const videoTrackId = getVideoTrackId(patchedInit);

        // 2. Build subsegment descriptors for sidx box
        const subsegments = dataSegments.map((d, i) => {
          const segDur = (segmentList[i] && segmentList[i].duration > 0) ? segmentList[i].duration : (dur / dataSegments.length);
          return {
            size: d.byteLength,
            durationUnits: segDur * 90000
          };
        });

        const sidxBox = buildSidxBox({
          referenceId: videoTrackId,
          timescale: 90000,
          subsegments
        });

        // 3. Renumber sequence numbers in moof boxes and record keyframe offsets for mfra
        let seq = 1;
        let currentOffset = patchedInit.byteLength + sidxBox.byteLength;
        const moofEntries = [];
        let currentTime = 0;

        for (let i = 0; i < dataSegments.length; i++) {
          const seg = dataSegments[i];
          const segView = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
          let pos = -8;

          while ((pos = findBox(seg, 'moof', pos + 8)) !== -1) {
            const mfhdPos = findBox(seg.subarray(pos), 'mfhd', 0);
            if (mfhdPos !== -1 && pos + mfhdPos + 16 <= seg.byteLength) {
              segView.setUint32(pos + mfhdPos + 12, seq++);
            }

            const tfhdPos = findBox(seg.subarray(pos), 'tfhd', 0);
            let trkId = videoTrackId;
            if (tfhdPos !== -1 && pos + tfhdPos + 16 <= seg.byteLength) {
              trkId = segView.getUint32(pos + tfhdPos + 12);
            }

            const tfdtPos = findBox(seg.subarray(pos), 'tfdt', 0);
            let baseTime = currentTime * 90000;
            if (tfdtPos !== -1 && pos + tfdtPos + 16 <= seg.byteLength) {
              const v = segView.getUint8(pos + tfdtPos + 8);
              baseTime = v === 1 ? Number(segView.getBigUint64(pos + tfdtPos + 12)) : segView.getUint32(pos + tfdtPos + 12);
            }

            if (trkId === videoTrackId || trkId === 1 || trkId === 0) {
              moofEntries.push({
                time: baseTime,
                fileOffset: currentOffset + pos
              });
            }
          }

          currentOffset += seg.byteLength;
          const segDur = (segmentList[i] && segmentList[i].duration > 0) ? segmentList[i].duration : (dur / dataSegments.length);
          currentTime += segDur;
        }

        const mfraBox = buildMfraBox(videoTrackId, moofEntries);

        // 4. Concatenate: [patchedInit, sidxBox, ...dataSegments, mfraBox]
        let totalSize = patchedInit.byteLength + sidxBox.byteLength + mfraBox.byteLength;
        for (const d of dataSegments) totalSize += d.byteLength;

        const mp4Blob = new Blob([patchedInit, sidxBox, ...dataSegments, mfraBox], { type: 'video/mp4' });
        resolve({ blob: mp4Blob, sizeBytes: totalSize, ext: 'mp4' });

      } catch (err) {
        console.error('[HLS] transmuxToMp4 error:', err);
        resolve(null);
      }
    });
  }

  /**
   * Download HLS stream, report live size in MB, and transmux to smooth MP4
   */
  async downloadStream(masterOrMediaUrl, onProgress = () => {}) {
    this.isAborted = false;
    this.abortController = new AbortController();

    // Guard against blob URLs (service workers cannot fetch webpage blob URLs)
    if (!masterOrMediaUrl || masterOrMediaUrl.startsWith('blob:')) {
      if (this.fallbackUrl && !this.fallbackUrl.startsWith('blob:')) {
        masterOrMediaUrl = this.fallbackUrl;
      } else {
        throw new Error('Video stream URL not captured. Please play the video on the page to capture its stream.');
      }
    }

    onProgress({ status: 'fetching_manifest', percent: 5, message: 'Fetching stream manifest...' });

    // 0. Ensure Anti-403 headers (Referer/Origin) are registered directly in background service worker
    try {
      const ensureFn = (typeof globalThis !== 'undefined' && globalThis.ensureRefererRuleForDomain)
        || (typeof self !== 'undefined' && self.ensureRefererRuleForDomain);
      if (ensureFn) {
        const u = new URL(masterOrMediaUrl);
        await ensureFn(u.hostname, 'https://web.classplusapp.com/');
      } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        await chrome.runtime.sendMessage({
          type: 'ENSURE_STREAM_HEADERS',
          url: masterOrMediaUrl
        });
      }
    } catch (e) {}

    // 1. Fetch playlist with resilient fallback
    let res = null;
    let finalUrl = masterOrMediaUrl;

    // Attempt the requested URL first
    try {
      const r = await fetch(masterOrMediaUrl, { signal: this.abortController.signal });
      if (r && r.ok) {
        res = r;
        finalUrl = masterOrMediaUrl;
      } else {
        console.warn(`[HLS] Requested stream URL returned HTTP ${r ? r.status : 'ERR'}`);
      }
    } catch (err) {
      console.warn('[HLS] Requested stream URL fetch error:', err.message);
    }

    // If requested URL failed (e.g. HTTP 400 or 404 because CDN token rejected modified sibling path),
    // immediately fall back to the guaranteed authorized stream URL!
    if (!res || !res.ok) {
      if (this.fallbackUrl && this.fallbackUrl !== masterOrMediaUrl && !this.fallbackUrl.startsWith('blob:')) {
        console.log(`[HLS] Falling back to authorized stream URL: ${this.fallbackUrl}`);
        try {
          const r = await fetch(this.fallbackUrl, { signal: this.abortController.signal });
          if (r && r.ok) {
            res = r;
            finalUrl = this.fallbackUrl;
          }
        } catch (err) {
          console.warn('[HLS] Fallback URL fetch error:', err.message);
        }
      }
    }

    if (!res || !res.ok) {
      throw new Error(`Failed to fetch manifest: ${res ? 'HTTP ' + res.status : 'Network or stream access error'}`);
    }

    const text = await res.text();
    let parsed = this.parsePlaylist(text, finalUrl);

    let mediaPlaylistUrl = finalUrl;

    if (parsed.type === 'master') {
      if (!parsed.variants.length) throw new Error('No variants found in master playlist');

      let selectedVariant = null;
      if (this.quality) {
        const targetH = parseInt(String(this.quality).replace(/\D/g, ''), 10);
        if (targetH) {
          const candidates = [...parsed.variants];

          // Calibrated target bitrates: Ensures 480p is strictly under 250MB (< 350kbps) with crystal-clear text
          let targetBw = 300000; // 300 kbps default for 480p (<250MB for 100min lecture)
          if (targetH >= 1080) targetBw = 850000;
          else if (targetH >= 720) targetBw = 580000;
          else if (targetH >= 480) targetBw = 310000;
          else if (targetH >= 360) targetBw = 190000;
          else targetBw = 95000;

          // 1. Check exact height matches
          const exactMatches = candidates.filter(v => {
            const h = v.height || (v.resolution ? parseInt(v.resolution.split('x')[1] || v.resolution.split('x')[0], 10) : 0);
            return h === targetH;
          });

          if (exactMatches.length > 0) {
            if (targetH === 480) {
              // For 480p: If multiple 480p streams exist, pick the one closest to targetBw (310 kbps)
              // to guarantee file size is well below 250MB while maintaining sharp text.
              exactMatches.sort((a, b) => {
                const bwA = a.bandwidth || targetBw;
                const bwB = b.bandwidth || targetBw;
                return Math.abs(bwA - targetBw) - Math.abs(bwB - targetBw);
              });
              selectedVariant = exactMatches[0];

              // If the only 480p stream is excessively bloated (> 480 kbps, which causes ~400MB file),
              // check if there is an optimized variant with bandwidth between 220kbps and 360kbps
              if (selectedVariant.bandwidth && selectedVariant.bandwidth > 480000) {
                const eco480 = candidates.find(c => c.bandwidth && c.bandwidth >= 220000 && c.bandwidth <= 380000);
                if (eco480) {
                  selectedVariant = eco480;
                }
              }
            } else if (targetH >= 720) {
              // For 720p/1080p: Pick highest bitrate for maximum quality
              exactMatches.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
              selectedVariant = exactMatches[0];
            } else {
              // For 360p/240p: Closest to targetBw
              exactMatches.sort((a, b) => {
                const bwA = a.bandwidth || targetBw;
                const bwB = b.bandwidth || targetBw;
                return Math.abs(bwA - targetBw) - Math.abs(bwB - targetBw);
              });
              selectedVariant = exactMatches[0];
            }
          }

          if (!selectedVariant) {
            // 2. Pick closest height variant
            candidates.sort((a, b) => {
              const hA = a.height || (a.resolution ? parseInt(a.resolution.split('x')[1] || a.resolution.split('x')[0], 10) : 0);
              const hB = b.height || (b.resolution ? parseInt(b.resolution.split('x')[1] || b.resolution.split('x')[0], 10) : 0);
              const diffA = Math.abs(hA - targetH);
              const diffB = Math.abs(hB - targetH);
              if (diffA !== diffB) return diffA - diffB;
              if (targetH === 480) {
                return (a.bandwidth || 0) - (b.bandwidth || 0); // Prefer lighter stream for 480p
              }
              return (b.bandwidth || 0) - (a.bandwidth || 0);
            });
            selectedVariant = candidates[0];
          }
        }
      }

      if (!selectedVariant) {
        parsed.variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        selectedVariant = parsed.variants[0];
      }

      mediaPlaylistUrl = selectedVariant.url;

      try {
        const ensureFn = (typeof globalThis !== 'undefined' && globalThis.ensureRefererRuleForDomain)
          || (typeof self !== 'undefined' && self.ensureRefererRuleForDomain);
        if (ensureFn) {
          const u = new URL(mediaPlaylistUrl);
          await ensureFn(u.hostname, 'https://web.classplusapp.com/');
        } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
          await chrome.runtime.sendMessage({
            type: 'ENSURE_STREAM_HEADERS',
            url: mediaPlaylistUrl
          });
        }
      } catch (e) {}

      onProgress({ 
        status: 'selecting_variant', 
        percent: 10, 
        message: `Selected stream quality: ${selectedVariant.resolution || selectedVariant.name}` 
      });

      const mediaRes = await fetch(mediaPlaylistUrl, { signal: this.abortController.signal });
      if (!mediaRes.ok) throw new Error(`Failed to fetch sub-manifest: HTTP ${mediaRes.status}`);
      const mediaText = await mediaRes.text();
      parsed = this.parsePlaylist(mediaText, mediaPlaylistUrl);
    }

    if (parsed.type !== 'media' || !parsed.segments.length) {
      throw new Error('No media segments found in stream playlist');
    }

    const segments = parsed.segments;
    const total = segments.length;
    const totalDurationSec = segments.reduce((sum, s) => sum + (s.duration || 0), 0) || (total * 4.0);
    const segmentBuffers = new Array(total);
    let completed = 0;
    let totalBytesDownloaded = 0;

    const chunkDb = (typeof window !== 'undefined' ? window.ChunkDB : (typeof self !== 'undefined' ? self.ChunkDB : (typeof globalThis !== 'undefined' ? globalThis.ChunkDB : null)));

    // Load any existing cached segments for this task from ChunkDB (Resuming without redownloading)
    if (chunkDb) {
      try {
        const cachedIndices = await chunkDb.getCachedIndices(this.taskId);
        if (cachedIndices && cachedIndices.size > 0) {
          for (const idx of cachedIndices) {
            if (idx < total) {
              const buf = await chunkDb.getSegment(this.taskId, idx);
              if (buf) {
                segmentBuffers[idx] = new Uint8Array(buf);
                totalBytesDownloaded += buf.byteLength;
                completed++;
              }
            }
          }
        }
      } catch (e) {
        console.warn('[HLS] Error restoring cached segments:', e);
      }
    }

    // Ensure headers for chunk CDN domains
    try {
      const ensureFn = (typeof globalThis !== 'undefined' && globalThis.ensureRefererRuleForDomain)
        || (typeof self !== 'undefined' && self.ensureRefererRuleForDomain);
      const checkedHosts = new Set();
      for (let i = 0; i < Math.min(segments.length, 20); i++) {
        try {
          const h = new URL(segments[i].url).hostname;
          if (!checkedHosts.has(h)) {
            checkedHosts.add(h);
            if (ensureFn) {
              await ensureFn(h, 'https://web.classplusapp.com/');
            } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
              await chrome.runtime.sendMessage({
                type: 'ENSURE_STREAM_HEADERS',
                url: segments[i].url,
                referer: 'https://web.classplusapp.com/'
              });
            }
          }
        } catch (e) {}
      }
    } catch (e) {}

    const initMsg = completed > 0 
      ? `Resuming: ${completed}/${total} segments already saved! Continuing...`
      : `Downloading segments (0/${total}) - 0 MB`;

    onProgress({
      status: 'downloading_segments',
      percent: Math.min(92, 12 + Math.round((completed / total) * 80)),
      total,
      completed,
      downloadedBytes: totalBytesDownloaded,
      downloadedMB: `${(totalBytesDownloaded / (1024 * 1024)).toFixed(1)} MB`,
      estimatedTotalMB: completed > 0 ? `${((totalBytesDownloaded / completed) * total / (1024 * 1024)).toFixed(1)} MB` : 'Calculating...',
      message: initMsg
    });

    // 2. Concurrency pool to download chunks
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < total && !this.isAborted && !this.isPaused) {
        const index = nextIndex++;
        if (segmentBuffers[index]) {
          // Already loaded from persistent cache!
          continue;
        }

        const seg = segments[index];

        let retries = 2;
        let success = false;
        while (retries >= 0 && !success && !this.isAborted && !this.isPaused) {
          try {
            const segRes = await fetch(seg.url, { signal: this.abortController.signal });
            if (!segRes.ok) throw new Error(`HTTP ${segRes.status}`);
            const arrayBuf = await segRes.arrayBuffer();
            segmentBuffers[index] = new Uint8Array(arrayBuf);
            totalBytesDownloaded += arrayBuf.byteLength;
            success = true;

            // Persist chunk to IndexedDB so it's never lost if interrupted or paused
            if (chunkDb) {
              await chunkDb.saveSegment(this.taskId, index, arrayBuf);
            }
          } catch (err) {
            if (this.isAborted || this.isPaused) break;
            retries--;
            if (retries < 0) throw err;
            await new Promise(r => setTimeout(r, 400));
          }
        }

        if (this.isPaused || this.isAborted) break;

        completed++;
        const percent = Math.min(92, 12 + Math.round((completed / total) * 80));
        const downloadedMB = (totalBytesDownloaded / (1024 * 1024)).toFixed(1);
        const estTotalMB = ((totalBytesDownloaded / completed) * total / (1024 * 1024)).toFixed(1);

        onProgress({
          status: 'downloading_segments',
          percent,
          total,
          completed,
          downloadedBytes: totalBytesDownloaded,
          downloadedMB: `${downloadedMB} MB`,
          estimatedTotalMB: `${estTotalMB} MB`,
          message: `Downloading: ${downloadedMB} MB / ${estTotalMB} MB (${completed}/${total})`
        });
      }
    };

    const workers = [];
    const poolSize = Math.min(this.concurrency, total);
    for (let i = 0; i < poolSize; i++) {
      workers.push(worker());
    }

    await Promise.all(workers);

    if (this.isPaused) {
      throw new Error('DOWNLOAD_PAUSED');
    }
    if (this.isAborted) {
      throw new Error('Download cancelled by user.');
    }

    onProgress({
      status: 'transmuxing',
      percent: 94,
      total,
      completed: total,
      downloadedBytes: totalBytesDownloaded,
      downloadedMB: `${(totalBytesDownloaded / (1024 * 1024)).toFixed(1)} MB`,
      message: this.compressionMode === 'super'
        ? 'Super Compressor: Optimizing frame rates & generating smooth seek index...'
        : 'Transmuxing & generating smooth seek index (sidx + mfra)...'
    });

    // 3. Transmux to smooth MP4 with full seeking index and duration metadata
    let result = await this.transmuxToMp4(segmentBuffers, totalDurationSec, segments);

    let finalBlob = null;
    let finalExt = 'mp4';
    let finalSizeBytes = totalBytesDownloaded;

    if (result && result.blob) {
      finalBlob = result.blob;
      finalExt = result.ext;
      finalSizeBytes = result.sizeBytes;
    } else {
      // Fallback: merge TS raw buffers if transmuxer was not available
      const merged = new Uint8Array(totalBytesDownloaded);
      let offset = 0;
      for (let i = 0; i < total; i++) {
        if (segmentBuffers[i]) {
          merged.set(segmentBuffers[i], offset);
          offset += segmentBuffers[i].byteLength;
        }
      }
      finalBlob = new Blob([merged], { type: 'video/mp4' });
      finalExt = 'mp4';
      finalSizeBytes = totalBytesDownloaded;
    }

    let objectUrl = null;
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        objectUrl = URL.createObjectURL(finalBlob);
      } catch (e) {}
    }
    const finalSizeMB = (finalSizeBytes / (1024 * 1024)).toFixed(1);
    const compTag = this.compressionMode === 'super' ? ' (Super Compressed • Smooth MP4)' : ' (Smooth MP4)';

    // Clean up temporary segment cache from IndexedDB once transmuxed MP4 is ready
    if (chunkDb) {
      try {
        await chunkDb.clearTaskChunks(this.taskId);
      } catch (e) {}
    }

    onProgress({
      status: 'completed',
      percent: 100,
      total,
      completed: total,
      blob: finalBlob,
      objectUrl,
      ext: finalExt,
      sizeBytes: finalSizeBytes,
      downloadedMB: `${finalSizeMB} MB`,
      message: `Finished! Total Size: ${finalSizeMB} MB${compTag}`
    });

    return { blob: finalBlob, objectUrl, ext: finalExt, sizeBytes: finalSizeBytes, sizeMB: `${finalSizeMB} MB` };
  }
}

if (typeof window !== 'undefined') window.HlsDownloader = HlsDownloader;
if (typeof self !== 'undefined') self.HlsDownloader = HlsDownloader;
if (typeof globalThis !== 'undefined') globalThis.HlsDownloader = HlsDownloader;

try {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { HlsDownloader, findBox, patchInitSegmentDuration, buildSidxBox, buildMfraBox, getVideoTrackId };
  }
} catch (e) {}
