# Video DownloadHelper PRO (`Downloader-extension-`)

**Smart Media Sniffer, HLS/M3U8 Stream Downloader & Super Video Compressor (Chrome / Edge / Brave MV3)**

[![Manifest V3](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-2563EB?style=flat-square&logo=googlechrome&logoColor=white)](manifest.json)
[![Version](https://img.shields.io/badge/Version-v3.4.0-16A34A?style=flat-square)](manifest.json)
[![Release](https://img.shields.io/badge/Release-v3.4.0-0D3310?style=flat-square)](https://github.com/pawandhiwar/Downloader-extension-/releases)

Built to match and enhance **Video DownloadHelper** with zero companion app dependency—featuring 100% in-browser HLS/M3U8 segment merging into seekable MP4 (`mux.min.js`), on-page download bars on every video, real-time resolution/size calculation, editable filenames, and Super Video Compressor (`~60%` smaller files).

---

## Screenshots

| DownloadHelper PRO Popup | Welcome & Setup Guide |
| :---: | :---: |
| ![Extension Popup](docs/screenshots/extension_popup.png) | ![Welcome Guide](docs/screenshots/extension_welcome.png) |

| Live Test Playground (`MP4`, `WebM`, `HLS`, `Audio`) | Key Capabilities & Compressor Modes |
| :---: | :---: |
| ![Test Playground](docs/screenshots/extension_playground.png) | ![Features Overview](docs/screenshots/extension_features.png) |

---

## ✨ Features (v3.4.0)

- **🚀 Super Video Compressor (Best Quality + Lowest File Size)**:
  - Smart quantization & rate-control engine: cuts file size by up to **60%** across all resolutions (`1080p`, `720p`, `480p`, `360p`, `240p`) while maintaining crisp, artifact-free visual clarity.
  - Three switchable compression modes:
    - **🚀 Super Compressor (~60% Space Saved)**: Ultra-compact file sizes, crystal clear picture.
    - **⚡ Balanced (~35% Space Saved)**: Sharp HD with light footprint.
    - **🎯 Original**: Raw source stream without modification.
- **🎞️ 100% Smooth Playback in VLC & All Players (Zero Stutter, Instant Seeking)**:
  - Universal MP4 transmuxing with complete `sidx` + `mfra` random-access index tables and patched duration headers (`mvhd`/`tkhd`/`mdhd`/`mehd`).
  - Seeking forward and backward works instantly with zero freezes, zero stutter, and perfect audio sync.
- **⚡ Real-Time File Size Display per Pixel / Resolution**:
  - Dynamically calculates and displays file size right on every resolution pill (`1080p • 750 MB`, `720p • 380 MB`, `360p • 120 MB`, etc.) in real time.
- **✏️ Editable Custom Video Name Right at Download**:
  - Direct input field to change or edit the video title right before clicking download, automatically pre-filled with the real movie/video title.
- **🎬 Separate In-Page Download Bar on EVERY Video (Without Playing)**:
  - If a webpage has 10 videos, each video gets its own separate download bar directly below it.
  - In-page popover includes live progress bar during stream download.
  - Dismissable: clicking outside or pressing Esc instantly closes the popover.
- **🛡️ Anti-403 Forbidden Protection**:
  - Automatically handles protected CDNs and token streams (`declarativeNetRequest` header rewriting).

---

## 🛠️ How to Reload in Chrome / Edge

1. Go to `chrome://extensions/` or `edge://extensions/`.
2. Find **Video DownloadHelper**.
3. Click the 🔄 **Reload (रीलोड)** icon.
4. Refresh any page or test playground (`welcome/welcome.html`)!
