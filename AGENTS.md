# AGENTS.md — Local Dark Reader MV3 Performance Fork

This repository is a local Chromium/Brave **Manifest V3** fork of `https://github.com/darkreader/darkreader` (`origin`).
Unpacked extension output is built to `build/release/chrome-mv3/` using **Bun** (`bun tasks/cli.js build --release --chrome-mv3`).

---

## 1. Local Fork Changes (Must Stay Intact Across Upstream Updates)

| File | Purpose / Invariant to Preserve |
| :--- | :--- |
| `src/manifest-chrome-mv3.json` | **No static `content_scripts`** block. Content scripts are registered dynamically via `ContentScriptManager`. |
| `tasks/bundle-manifest.js` | For `isMV3`, sets `patched.content_scripts = undefined;` so `src/manifest.json`'s MV2 `content_scripts` never leaks into MV3 output. |
| `src/background/auto-dark-cache.ts` *(fork-only file)* | Persists auto-detected native-dark hosts (`__darkreader_auto_dark_hosts__` in `chrome.storage.local`, mirrored in RAM `chrome.storage.session`) so sites like DuckDuckGo/GitHub are detected once and excluded on future loads. |
| `src/background/content-script-manager.ts` | Dynamically registers `stylesheet-proxy` (`MAIN`, `inject/proxy.js`), `content-scripts` (`ISOLATED`, `inject/fallback.js` + `inject/index.js`), and conditionally `color-scheme-watcher` (only when `AutomationMode.SYSTEM` is enabled) using `excludeMatches` built from `disabledFor` + `dark-sites.config` + `AutoDarkCache` (skipping any host overlapping `enabledFor`). In `"Invert listed only"` mode, restricts `matches` to `enabledFor`; when disabled globally, unregisters scripts completely. Uses `toChromeMatchPatterns()` to filter out non-Chromium patterns (RegExps, ports, TLD wildcards). |
| `src/background/extension.ts` | 1) Loads `AutoDarkCache` on startup and `loadData()`. 2) Syncs `ContentScriptManager` on startup, toggle, settings changes, dark-theme detection, and remote config refresh. 3) Does **not** `await ConfigManager.load({local: false})` before `Extension.startBarrier.resolve()` (remote `syncSitesFixes` runs in the background). 4) Exposes cached auto-dark status in `getActiveTabInfo()` and removes host from `AutoDarkCache` when toggled ON in `toggleActiveTab()`. 5) Calls `TabManager.updateContentScript` with `shouldInjectURL` when toggling a site/extension ON so open excluded tabs darken immediately without reload. |
| `src/background/tab-manager.ts` | 1) Fires `onDarkThemeDetected(tabURL)` on `DARK_THEME_DETECTED`. 2) `updateContentScript()` accepts `shouldInjectURL` and injects both `inject/proxy.js` (`MAIN`) and `inject/index.js` (`ISOLATED`) into open tabs missing injection. |
| `src/background/config-manager.ts` | 1) Caches raw config strings in RAM `chrome.storage.session` on MV3 to avoid re-reading ~955 KB from disk on Service Worker wake-up. 2) Exposes `ConfigManager.getDarkSitesTemplates()` for `ContentScriptManager`. |
| `src/background/user-storage.ts` | Caches `UserStorage.settings` in RAM `chrome.storage.session` on MV3 (updated on load and `set()`). |
| `src/background/devtools.ts` | Caches the 4 DevTools override strings in RAM `chrome.storage.session` on MV3 (invalidated on `set()`/`remove()`). |
| `src/inject/detector.ts` | `detectUsingHint()` calls `callback(false)` once DOM/target is ready without matching dark (instead of staying silent on light-mode hinted sites), while keeping its attribute `MutationObserver` active for runtime theme switches. |
| `src/inject/index.ts` | 1) When `detectDarkTheme` is true, **defers** `createOrUpdateDynamicTheme()` / `createOrUpdateStyle()` / `createOrUpdateSVGFilter()` until `runDarkThemeDetector()` finishes (keeping lightweight `fallback.js` as anti-flash guard, avoiding building/tearing down 13 stylesheets on native-dark sites). 2) Runs a `400 ms` SW-independent fallback guard on MV3 top frames so `.darkreader--fallback` clears itself on native-dark sites even if the Service Worker is stalled. |

---

## 2. How to Update to Upstream Without Losing Fork Changes

This repo was originally cloned shallow (`--depth 1`) on `main`. Follow these steps carefully:

### Step 1: Ensure Clean Working Tree & Fetch Upstream
```powershell
git status
# Create a safety backup branch pointing at the current working fork commit:
git branch backup-before-upstream-update

# If the repo is still shallow, deepen/unshallow so git can find a merge-base:
if (Test-Path .git/shallow) { git fetch --unshallow origin } else { git fetch origin }
git fetch origin main
```

### Step 2: Rebase (Preferred) or Merge Upstream
Rebasing keeps our fork commits cleanly on top of upstream `origin/main`:
```powershell
git rebase origin/main
```
*(If a rebase has too many historical conflicts, abort with `git rebase --abort` and use `git merge origin/main` instead.)*

### Step 3: Conflict Resolution Rules
When resolving conflicts with upstream:
* **`src/config/*` (`dark-sites.config`, `dynamic-theme-fixes.config`, `detector-hints.config`, etc.)**: Always take **upstream** cleanly — we don't edit config files.
* **`src/manifest-chrome-mv3.json` & `tasks/bundle-manifest.js`**: Accept upstream version/permission updates, but **keep `content_scripts` removed** from MV3 manifest (`patched.content_scripts = undefined`).
* **`src/background/extension.ts` & `tab-manager.ts`**: Keep upstream bug fixes, but preserve:
  * `AutoDarkCache` load / `onDarkThemeDetected` / `toggleActiveTab` removal / `getActiveTabInfo` / `getTabMessage`
  * `Extension.syncMV3ContentScripts()` calls
  * Non-blocking background `ConfigManager.load({local: false})` *after* `Extension.startBarrier.resolve()`
  * `TabManager.updateContentScript` injecting both `proxy.js` (`MAIN`) and `index.js` (`ISOLATED`) filtered by `shouldInjectURL`
* **`src/background/config-manager.ts`, `user-storage.ts`, `devtools.ts`**: Keep upstream logic while preserving the MV3 `chrome.storage.session` read/write caches and `ConfigManager.getDarkSitesTemplates()`.
* **`src/inject/index.ts` & `src/inject/detector.ts`**: Keep upstream detector/theme improvements (such as `getDeclaredDarkTheme()`), while preserving:
  * Detect-before-apply ordering when `detectDarkTheme` is true
  * `detectUsingHint()` calling `callback(false)` on light-mode hinted sites
  * The `EARLY_FALLBACK_GUARD_MS` SW-independent fallback guard
* **`src/background/auto-dark-cache.ts` & `src/background/content-script-manager.ts`**: Keep our implementations; adapt imports/types if upstream renames `UserSettings`, `AutomationMode`, or `MessageType*`.

### Step 4: Install Updated Dependencies (if `package.json` changed)
```powershell
bun install
```

### Step 5: Verify Build, Types, Unit Tests, and Fork Invariants
Run **all four checks** before considering the update complete:
```powershell
# 1. TypeScript check
bunx tsc -p src/tsconfig.json --noEmit

# 2. Unit tests
bunx jest --config=tests/unit/jest.config.mjs

# 3. Release MV3 build
bun tasks/cli.js build --release --chrome-mv3

# 4. Verify invariants:
#    a) No static content_scripts in generated MV3 manifest
rg '"content_scripts"' build/release/chrome-mv3/manifest.json
#       (Expected: no matches!)
#    b) Zero invalid Chrome match patterns generated from upstream dark-sites.config
bun -e "import {toChromeMatchPatterns} from './src/background/content-script-manager.ts'; import fs from 'fs'; const lines = fs.readFileSync('src/config/dark-sites.config','utf8').split(/\r?\n/).map(l=>l.trim()).filter(Boolean); const re=/^(\*|https?):\/\/(\*|\*\.[a-z0-9-]+(\.[a-z0-9-]+)*|[a-z0-9-]+(\.[a-z0-9-]+)*)\/.*$/i; const bad=[]; for (const l of lines) for (const p of toChromeMatchPatterns(l)) if (!re.test(p)) bad.push(p); console.log({lines: lines.length, invalid: bad.length, bad: bad.slice(0,5)}); if (bad.length) process.exit(1);"
```

### Step 6: Reload in Brave
Remind the user to open `brave://extensions` and click the **Reload** icon on the unpacked extension loaded from `build/release/chrome-mv3`, then verify in the Service Worker console:
```js
await chrome.scripting.getRegisteredContentScripts()
```
Confirm `stylesheet-proxy` and `content-scripts` are registered with `excludeMatches` populated.
