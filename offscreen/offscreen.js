/**
 * Video DownloadHelper - Offscreen Document Handler
 * Provides DOM window context with native URL.createObjectURL support.
 * Since offscreen documents do not have access to chrome.downloads API,
 * this document creates the blob URL from IndexedDB and sends the blobUrl back
 * to background.js, which calls chrome.downloads.download.
 */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'offscreen' && message.type === 'CREATE_BLOB_URL') {
    (async () => {
      try {
        const { taskId } = message;
        if (!taskId) throw new Error('Missing taskId');

        const blob = await ChunkDB.getFinalBlob(taskId);
        if (!blob) throw new Error('Assembled video blob not found in cache for taskId: ' + taskId);

        const blobUrl = URL.createObjectURL(blob);

        // Keep object URL active for 3 minutes to allow chrome.downloads to finish
        setTimeout(() => {
          try { URL.revokeObjectURL(blobUrl); } catch (e) {}
          ChunkDB.deleteFinalBlob(taskId).catch(() => {});
        }, 180000);

        sendResponse({ success: true, blobUrl });
      } catch (err) {
        console.error('[Offscreen] create blob URL error:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // Keep channel open for async response
  }
});
