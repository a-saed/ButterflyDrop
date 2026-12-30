# Browser capability research for Butterfly Sync v2 (checked 2026-10-17)

Method: every claim was checked against a fetched source on 2026-10-17. Version tables marked "BCD" come from `@mdn/browser-compat-data` v8.1.6 (2026-10-15). Source-code claims were read from the live `main` branches of libwebrtc, Chromium, WebKit and Firefox. Anything not confirmed is marked **UNCERTAIN** or **INFERRED**.

## 1. Storage quotas and eviction (OPFS / IndexedDB / Cache share one per-origin quota)

| Browser | Per-origin quota | Overall cap | Source |
|---|---|---|---|
| Chrome / Edge desktop | 60 % of total disk (0.75 × pool 0.8). Incognito: pool 15–20 % of RAM, per-origin pool/3. Session-only origins: 300 MB. | Pool 80 % of disk; grants **0 quota** when free space < 10 % / 2 GB | MDN quotas (2026-01-05) https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria ; Chromium `storage/browser/quota/quota_settings.cc` |
| Chrome Android | Same code path (INFERRED, no Android override) | 80 % | same |
| Firefox best-effort | min(10 % of disk, 10 GiB group limit) | — | MDN (2026-01-05) |
| Firefox after `persist()` | 50 % of disk, cap 8 TiB, no group limit | — | MDN (2026-01-05) |
| Safari 17+ (macOS/iOS tab) | ≈60 % of disk per origin | 80 % | WebKit "Updates to Storage Policy" (2023-08-10) https://webkit.org/blog/14403/updates-to-storage-policy/ |
| Safari Home Screen / Dock web app | Same (≈60 % / 80 %); **separate data store** from Safari | 80 % | same; WebKit Safari 17 beta post |
| WKWebView | ≈15 % / 20 % | 20 % | same |
| `storage.estimate()` | Chrome 61, Edge 79, Firefox 57, Safari 17 | | BCD |

Eviction / `persist()`:

| Browser | Eviction | `persist()` |
|---|---|---|
| Chrome / Edge | LRU under pressure; persistent origins skipped | No prompt; auto by engagement/installed/bookmarked/notifications |
| Firefox desktop | LRU under pressure | **Shows a prompt** |
| Firefox Android | same | Prompt via Fenix site-permissions |
| Safari tab | LRU + **ITP 7-day rule** (all script-writable storage deleted after 7 days of Safari use without interaction). Still documented for iOS 17/18/26; no removal announced. | No prompt; heuristic (Home Screen is a heuristic). **UNCERTAIN** whether `persist()` alone exempts from the 7-day purge → assume not. |
| Safari Home Screen app | **Exempt from 7-day cap**; own store | granted heuristically |

Sources: https://webkit.org/tracking-prevention/ ; https://webkit.org/blog/10218/ ; https://web.dev/articles/storage-for-the-web (2024-09-23); https://web.dev/articles/persistent-storage

## 2. File System Access, FileSystemObserver, SyncAccessHandle

| Feature | Chrome | Edge | Safari | Firefox |
|---|---|---|---|---|
| `showDirectoryPicker()` | Desktop 86; **Android 132**; WebView 132 | 86 | No (incl. 26) | No; standards position **negative** (mozilla/standards-positions#154; Bugzilla 1909237 `webcompat:blocked`) |
| `queryPermission/requestPermission` | 86 / Android 109 | 86 | No | No |
| Handle persistence | Structured-cloneable → IndexedDB. Chrome 122+: installed PWAs get persistent grants; tabs get "Allow on every visit" prompt. https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api | same | n/a | n/a |
| `DataTransferItem.getAsFileSystemHandle()` | 86 / Android 132 | 86 | No | No |
| `FileSystemObserver` | **Desktop 133** (2025-02-04); **not Android**; records: appeared/disappeared/modified/moved/**unknown**/**errored** | 133 | No | No (position positive, no impl) |
| `FileSystemSyncAccessHandle` (workers) | 102 / Android 109 | 102 | **15.2** | **111** |
| OPFS | 86 / Android 109 | 86 | 15.2 | 111 |
| `createWritable()` | 86 / Android 109 | 86 | **Safari 26** (OPFS only) | 111 |
| `FileSystemHandle.remove()` | 110 | 110 | No | No |

Sources: BCD; Intent to Ship FSO https://www.mail-archive.com/blink-dev@chromium.org/msg12265.html ; https://developer.chrome.com/release-notes/133 ; https://webkit.org/blog/16993/

## 3. Reading folders without FSAPI

| Platform | `webkitdirectory` | `webkitGetAsEntry()` |
|---|---|---|
| Chrome/Edge desktop | 7 / 13 | 13 / 14 |
| Chrome Android | **132** (131 crashed; earlier files only) | 18 |
| Firefox desktop | 50 | 50 |
| Firefox Android | **141** (142 fixes empty `webkitRelativePath`, Bugzilla 1973726) | 141 |
| Safari macOS | 11.1 | 11.1 |
| Safari iOS/iPadOS | **18.4** (2025-03-31): Files picker with non-directories greyed out | 11.3 |

Re-enumerating a dropped `FileSystemDirectoryEntry` later:
- **WebKit:** `DOMFileSystem::listDirectory` evaluates the real path on every call; `getFile` creates a brand-new `File` each call → **yes**. https://raw.githubusercontent.com/WebKit/WebKit/main/Source/WebCore/Modules/entriesapi/DOMFileSystem.cpp
- **Gecko:** `FileSystemDirectoryReader::ReadEntries` → `GetDirectoryListingTask` → `nsIFile::GetDirectoryEntries` at call time → **yes** (new reader per pass). https://searchfox.org/mozilla-central/source/dom/filesystem/compat/FileSystemDirectoryReader.cpp
- **Chromium:** isolated file system cracks virtual paths to real paths per operation → **INFERRED yes**.

Stale `File` objects:
- Spec: snapshot state; mismatch → `NotReadableError`. https://w3c.github.io/FileAPI/#snapshot-state
- **Chromium:** enforces (`expected_modification_time`); Chrome docs say call `getFile()` again.
- **Firefox:** does **not** snapshot; reads new bytes, `lastModified` may be stale, no error. https://searchfox.org/mozilla-central/source/dom/file/FileBlobImpl.cpp
- **Safari:** UNCERTAIN; re-call `entry.file()`.

Rule: never cache `File`; keep entries/handles; re-open before reading; treat `NotReadableError` as "re-fetch".

## 4. Web Share / Web Share Target

| Capability | Chrome Android | Chrome/Edge desktop | Safari iOS/macOS | Firefox |
|---|---|---|---|---|
| `share({files})` | 76 | Chrome 128 all desktop (89 ChromeOS/Win); Edge 93 | 14 | No files |
| `canShare()` | 75 | 128 / 93 | 14 | 96 (flag) |
| Chromium limits | `kMaxSharedFileCount = 10`, `kMaxSharedFileBytes = 50 MiB`, 41 whitelisted extensions (no .zip/.bin) → otherwise `PERMISSION_DENIED` | same | no documented limit (UNCERTAIN) | — |
| Web Share Target | 76 (installed, POST multipart) | 89 | **No** (WebKit bug 194593 open since 2019) | no effect |

Source: `chrome/browser/webshare/share_service_impl.cc`; https://developer.chrome.com/docs/capabilities/web-apis/web-share-target ; https://bugs.webkit.org/show_bug.cgi?id=194593

## 5. WebRTC DataChannel message sizes

| Item | Chrome/Edge | Safari | Firefox |
|---|---|---|---|
| Local max message size | libwebrtc default `256 * 1024` (262,144 B); larger `send()` → `INVALID_RANGE`; receive queue cap 16 MiB | same libwebrtc copy; implements post-SDP `maxMessageSize` update | local 1 GiB−1; remote default 65536 when absent |
| `RTCSctpTransport.maxMessageSize` | 76 | 15.4 | 113 |
| SDP `a=max-message-size` | yes; absent ⇒ 64 KB; 0 ⇒ unlimited | yes | yes (57+) |
| Recommendation | chunk ≤ `pc.sctp.maxMessageSize` (256 KiB with any Chromium/WebKit peer); 64 KiB skips negotiation logic; 16 KiB legacy floor; use `bufferedAmountLowThreshold` | | |
| Multiple channels | RFC 8831: all streams share one congestion window; no ndata interleaving shipped → HOL blocking across channels; use multiple PeerConnections for more bandwidth | | |

Sources: https://webrtc.googlesource.com/src/+/refs/heads/main/api/sctp_transport_interface.h ; https://searchfox.org/mozilla-central/source/netwerk/sctp/datachannel/DataChannelProtocol.h ; https://www.rfc-editor.org/rfc/rfc8831 ; https://lgrahl.de/articles/demystifying-webrtc-dc-size-limit.html ; MDN "Using data channels" (2026-06-22)

## 6. Supporting APIs (BCD 8.1.6)

| API | Chrome | Edge | Firefox | Safari macOS | Safari iOS |
|---|---|---|---|---|---|
| `CompressionStream` | 80 | 80 | 113 | 16.4 | 16.4 |
| Web Locks | 69 | 79 | 96 | 15.4 | 15.4 |
| Background Sync | 49 | 79 | No | No | No |
| Periodic BG Sync | 80 | 80 | No | No | No |
| `storage.estimate()` | 61 | 79 | 57 | 17 | 17 |
| Badging | 81 (Win/mac), no Linux, no Android | 81 | No | 17 (Dock apps) | 16.4 (Home Screen apps) |
| WebCrypto Ed25519 | 137 | 137 | 130 | 17 | 17 |

## 7. PWA install

| Platform | Prompt API | How install happens |
|---|---|---|
| Chrome/Edge/Samsung | `beforeinstallprompt` | `event.prompt()` |
| iOS/iPadOS | none | Share → Add to Home Screen; **iOS 26: every Home Screen site opens as a web app** |
| Safari macOS | none | File → Add to Dock; storage not shared with Safari |
| Firefox desktop | none | Windows only since 143 (2025-09-16); not macOS/Linux |
| Firefox Android | none | Add to Home screen menu |

## 8. Implications

Hard limits: writable real folders = Chromium only (desktop 86+, Android 132+); native change notifications = Chrome desktop 133+; background execution = Chromium only; share target = Chromium only; share-with-files = not Firefox, Chromium 10 files/50 MiB/whitelist; install prompt = Chromium only; DataChannel >256 KiB rejected by Chromium/WebKit; channels share one congestion window.

Soft: quota huge except best-effort Firefox (10 GiB) → call `persist()` early; Safari 7-day purge → push Home Screen install; folder reading works broadly (iOS 18.4+, Chrome Android 132+, Firefox Android 142+); dropped directory entries can be rescanned live; never cache `File`; chunk to 64–256 KiB with back-pressure; `SyncAccessHandle` in a worker is the universal fast storage path.

## 9. Probe results (page at `public/probe.html` on branch `spike/capability-probe`)

| Device | Result |
|---|---|
| Brave (Chromium 153), Linux x86_64, 10 cores, 2026-10-18 | FSAPI **off by default in Brave** (`showDirectoryPicker` false until `brave://flags/#file-system-access-api` is enabled; then all FSAPI incl. `FileSystemObserver` and `getAsFileSystemHandle` work). `navigator.share` **absent on desktop Linux** (Chromium ships Web Share only on Windows/macOS/ChromeOS). `persist()` → false with no engagement; quota reported **exactly 2 GiB** (2,147,483,648 B) before and after — far below the 60 % rule, cause not identified (low free disk or Brave policy). OPFS: `SyncAccessHandle` in worker **755 MB/s** write, `createWritable` main thread 213 MB/s. DataChannel: `sctp.maxMessageSize` 262,144; 512 KiB and 1 MiB `send()` throw `TypeError`; 16–256 KiB received. **Loopback throughput 18 MB/s** with 64 KiB messages and 4 MiB buffered-amount window (both peers in one tab, so this is not a LAN number; a two-machine measurement is required before tuning). Picker re-read and dropped-folder re-enumeration ran without errors but files were not modified between passes, so staleness behaviour was not exercised. |

## 10. M1 link measurements

Speed is the app's own test (1 MB = 1024 × 1024 bytes).

| Date | Devices | Network | Path | RTT | Speed | Notes |
|---|---|---|---|---|---|---|
| 2026-12-30 | Linux Chrome → iPhone Safari | Laptop on the iPhone's hotspot (mobile data) | direct ("over the internet") | – | – | No TURN configured: connected, then stuck on "Connecting…" |
| 2026-12-30 | Linux Chrome → iPhone Safari | Same | Cloudflare relay | 203 ms | 0.8, then 0.2 MB/s (16 MB) | Stayed connected (owner). From the laptop, UDP relay carried no data; TCP and TLS did |
| 2026-12-30 | iPhone Safari → Linux Chrome | Same | Cloudflare relay | – | 0.3 MB/s (16 MB) | |

After being in the background, the iPhone page reconnected to the server by itself, without a reload (4 times, server log).

Not measured yet: same Wi‑Fi (the 60 MB/s target), Android, two separate mobile networks.
