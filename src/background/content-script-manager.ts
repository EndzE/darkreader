import type {UserSettings} from '../definitions';
import {AutomationMode} from '../utils/automation';
import {logInfo, logWarn} from './utils/log';

declare const __CHROMIUM_MV3__: boolean;

const PROXY_SCRIPT_ID = 'stylesheet-proxy';
const MAIN_SCRIPT_ID = 'content-scripts';
const COLOR_SCHEME_SCRIPT_ID = 'color-scheme-watcher';
const ALL_SCRIPT_IDS = [PROXY_SCRIPT_ID, MAIN_SCRIPT_ID, COLOR_SCHEME_SCRIPT_ID];
const SIGNATURE_SESSION_KEY = '__darkreader_cs_signature__';

const VALID_CHROME_HOST_RE = /^(\*|\*\.[a-z0-9-]+(\.[a-z0-9-]+)*|[a-z0-9-]+(\.[a-z0-9-]+)*)$/i;
const VALID_CHROME_PATTERN_RE = /^(\*|https?):\/\/(\*|\*\.[a-z0-9-]+(\.[a-z0-9-]+)*|[a-z0-9-]+(\.[a-z0-9-]+)*)\/.*$/i;

interface SyncOptions {
    isEnabled: boolean;
    settings: Readonly<UserSettings>;
    darkSites: string[];
    autoDarkHosts: string[];
}

function extractHost(rawPattern: string): string | null {
    const p = rawPattern.trim().toLowerCase();
    if (!p || (p.startsWith('/') && p.endsWith('/') && p.length > 2)) {
        return null;
    }
    let rest = p.replace(/^\^/, '').replace(/\$$/, '');
    const schemeIdx = rest.indexOf('://');
    if (schemeIdx >= 0) {
        rest = rest.substring(schemeIdx + 3);
    }
    const slashIdx = rest.indexOf('/');
    let host = slashIdx >= 0 ? rest.substring(0, slashIdx) : rest;
    if (host.includes(':')) {
        return null;
    }
    if (host.startsWith('*.')) {
        host = host.substring(2);
    } else if (host.startsWith('www.')) {
        host = host.substring(4);
    }
    return host || null;
}

/**
 * Converts a Dark Reader URL template into 0..2 valid Chromium match patterns.
 * Returns [] if the pattern cannot be accurately represented in Chrome's match pattern syntax
 * (e.g. regexps, ports, TLD wildcards like `google.*`, exact anchors).
 */
export function toChromeMatchPatterns(rawTemplate: string): string[] {
    let pattern = rawTemplate.trim();
    if (!pattern) {
        return [];
    }
    // Skip RegExps and exact-match anchors
    if ((pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) ||
        pattern.startsWith('^') || pattern.endsWith('$')) {
        return [];
    }

    let scheme = '*';
    const schemeIdx = pattern.indexOf('://');
    if (schemeIdx >= 0) {
        const rawScheme = pattern.substring(0, schemeIdx).toLowerCase();
        if (rawScheme === 'http' || rawScheme === 'https' || rawScheme === '*') {
            scheme = rawScheme;
        } else {
            return [];
        }
        pattern = pattern.substring(schemeIdx + 3);
    }

    const slashIdx = pattern.indexOf('/');
    const host = (slashIdx >= 0 ? pattern.substring(0, slashIdx) : pattern).toLowerCase();
    const rawPath = slashIdx >= 0 ? pattern.substring(slashIdx) : '';

    // Reject ports, IPv6 brackets, spaces, or invalid host wildcards (e.g. google.*)
    if (!host || host.includes(':') || host.includes('[') || host.includes(' ') || !VALID_CHROME_HOST_RE.test(host)) {
        return [];
    }

    let path = '/*';
    if (rawPath && rawPath !== '/') {
        path = rawPath.endsWith('*') ? rawPath : `${rawPath}*`;
    }

    const results: string[] = [];
    const primary = `${scheme}://${host}${path}`;
    if (VALID_CHROME_PATTERN_RE.test(primary)) {
        results.push(primary);
    }

    // Dark Reader matches `www.<host>` automatically for bare host patterns like `duckduckgo.com`.
    if (!host.startsWith('*.') && !host.startsWith('www.') && host !== '*' && host.includes('.')) {
        const wwwVariant = `${scheme}://www.${host}${path}`;
        if (VALID_CHROME_PATTERN_RE.test(wwwVariant)) {
            results.push(wwwVariant);
        }
    }

    return results;
}

function overlapsEnabledFor(candidateHost: string, enabledPatterns: string[]): boolean {
    if (enabledPatterns.length === 0) {
        return false;
    }
    for (const enabled of enabledPatterns) {
        const eHost = extractHost(enabled);
        // If an enabledFor pattern is a RegExp or unparseable, conservatively skip overlapping exclusions
        if (!eHost) {
            return true;
        }
        if (
            eHost === candidateHost ||
            eHost.endsWith(`.${candidateHost}`) ||
            candidateHost.endsWith(`.${eHost}`)
        ) {
            return true;
        }
    }
    return false;
}

async function getRegisteredIds(): Promise<string[]> {
    try {
        const scripts = await chrome.scripting.getRegisteredContentScripts({ids: ALL_SCRIPT_IDS});
        return scripts.map((s) => s.id);
    } catch {
        return [];
    }
}

async function unregisterIds(ids: string[]): Promise<void> {
    if (ids.length === 0) {
        return;
    }
    try {
        await chrome.scripting.unregisterContentScripts({ids});
    } catch (err) {
        logWarn('ContentScriptManager: unregisterContentScripts failed', err);
    }
}

export default class ContentScriptManager {
    private static syncQueue: Promise<void> = Promise.resolve();
    private static lastSignature: string | null = null;

    static syncContentScripts(options: SyncOptions): Promise<void> {
        if (!__CHROMIUM_MV3__) {
            return Promise.resolve();
        }
        ContentScriptManager.syncQueue = ContentScriptManager.syncQueue
            .then(() => ContentScriptManager.performSync(options))
            .catch((err) => logWarn('ContentScriptManager: sync error', err));
        return ContentScriptManager.syncQueue;
    }

    private static async loadLastSignature(): Promise<string | null> {
        if (ContentScriptManager.lastSignature !== null) {
            return ContentScriptManager.lastSignature;
        }
        if (chrome.storage?.session) {
            const res = await new Promise<Record<string, any>>((resolve) => {
                chrome.storage.session.get(SIGNATURE_SESSION_KEY, (data) => {
                    void chrome.runtime.lastError;
                    resolve(data || {});
                });
            });
            if (typeof res[SIGNATURE_SESSION_KEY] === 'string') {
                ContentScriptManager.lastSignature = res[SIGNATURE_SESSION_KEY];
            }
        }
        return ContentScriptManager.lastSignature;
    }

    private static saveLastSignature(sig: string): void {
        ContentScriptManager.lastSignature = sig;
        if (chrome.storage?.session) {
            chrome.storage.session.set({[SIGNATURE_SESSION_KEY]: sig}, () => {
                void chrome.runtime.lastError;
            });
        }
    }

    private static buildRegistrationPlan(options: SyncOptions): {
        shouldInject: boolean;
        matches: string[];
        excludeMatches: string[];
        needColorSchemeWatcher: boolean;
    } {
        const {isEnabled, settings, darkSites, autoDarkHosts} = options;
        const needColorSchemeWatcher = Boolean(
            settings.automation.enabled && settings.automation.mode === AutomationMode.SYSTEM
        );

        if (!isEnabled) {
            return {
                shouldInject: false,
                matches: [],
                excludeMatches: [],
                needColorSchemeWatcher,
            };
        }

        // "Invert listed only" mode: ONLY inject on enabledFor patterns!
        if (!settings.enabledByDefault) {
            if (settings.enabledFor.length === 0) {
                return {
                    shouldInject: false,
                    matches: [],
                    excludeMatches: [],
                    needColorSchemeWatcher,
                };
            }
            const matchSet = new Set<string>();
            let hasUnconvertible = false;
            for (const entry of settings.enabledFor) {
                const converted = toChromeMatchPatterns(entry);
                if (converted.length === 0) {
                    hasUnconvertible = true;
                    break;
                }
                converted.forEach((p) => matchSet.add(p));
            }
            return {
                shouldInject: true,
                matches: hasUnconvertible ? ['<all_urls>'] : Array.from(matchSet).sort(),
                excludeMatches: [],
                needColorSchemeWatcher,
            };
        }

        // Default "Enabled by default" mode: inject on <all_urls> EXCEPT disabled/dark/auto-dark sites
        const excludeSet = new Set<string>();
        const candidateTemplates: string[] = [
            ...settings.disabledFor,
            ...darkSites,
            ...(settings.detectDarkTheme ? autoDarkHosts : []),
        ];

        for (const template of candidateTemplates) {
            const host = extractHost(template);
            if (!host) {
                continue;
            }
            // Never exclude a host that overlaps an explicit user enabledFor override
            if (overlapsEnabledFor(host, settings.enabledFor)) {
                continue;
            }
            const converted = toChromeMatchPatterns(template);
            converted.forEach((p) => excludeSet.add(p));
        }

        return {
            shouldInject: true,
            matches: ['<all_urls>'],
            excludeMatches: Array.from(excludeSet).sort(),
            needColorSchemeWatcher,
        };
    }

    private static async performSync(options: SyncOptions): Promise<void> {
        const plan = ContentScriptManager.buildRegistrationPlan(options);
        const signature = JSON.stringify(plan);

        const prevSig = await ContentScriptManager.loadLastSignature();
        const existingIds = await getRegisteredIds();

        const expectedIds: string[] = [];
        if (plan.shouldInject) {
            expectedIds.push(PROXY_SCRIPT_ID, MAIN_SCRIPT_ID);
        }
        if (plan.needColorSchemeWatcher) {
            expectedIds.push(COLOR_SCHEME_SCRIPT_ID);
        }

        const idsMatch =
            existingIds.length === expectedIds.length &&
            expectedIds.every((id) => existingIds.includes(id));

        if (prevSig === signature && idsMatch) {
            return;
        }

        // Unregister existing Dark Reader scripts before re-registering cleanly
        if (existingIds.length > 0) {
            await unregisterIds(existingIds);
        }

        const scriptsToRegister: Array<chrome.scripting.RegisteredContentScript & {matchOriginAsFallback?: boolean}> = [];

        if (plan.shouldInject) {
            const excludeField = plan.excludeMatches.length > 0 ? {excludeMatches: plan.excludeMatches} : {};
            scriptsToRegister.push(
                {
                    id: PROXY_SCRIPT_ID,
                    js: ['inject/proxy.js'],
                    runAt: 'document_start',
                    persistAcrossSessions: true,
                    matches: plan.matches,
                    ...excludeField,
                    allFrames: true,
                    world: 'MAIN',
                    matchOriginAsFallback: true,
                },
                {
                    id: MAIN_SCRIPT_ID,
                    js: ['inject/fallback.js', 'inject/index.js'],
                    runAt: 'document_start',
                    persistAcrossSessions: true,
                    matches: plan.matches,
                    ...excludeField,
                    allFrames: true,
                    world: 'ISOLATED',
                    matchOriginAsFallback: true,
                },
            );
        }

        if (plan.needColorSchemeWatcher) {
            scriptsToRegister.push({
                id: COLOR_SCHEME_SCRIPT_ID,
                js: ['inject/color-scheme-watcher.js'],
                runAt: 'document_idle',
                persistAcrossSessions: true,
                matches: ['<all_urls>'],
                allFrames: false,
                world: 'ISOLATED',
            });
        }

        if (scriptsToRegister.length > 0) {
            try {
                await chrome.scripting.registerContentScripts(scriptsToRegister);
                logInfo(
                    `ContentScriptManager: registered ${scriptsToRegister.length} scripts ` +
                    `(matches=${plan.matches.length}, excludeMatches=${plan.excludeMatches.length})`
                );
            } catch (err) {
                logWarn('ContentScriptManager: registration failed, retrying without matchOriginAsFallback', err);
                try {
                    const fallbackScripts = scriptsToRegister.map((s) => {
                        const copy = {...s};
                        delete copy.matchOriginAsFallback;
                        return copy;
                    });
                    await chrome.scripting.registerContentScripts(fallbackScripts);
                } catch (err2) {
                    logWarn('ContentScriptManager: fallback registration failed, falling back to <all_urls>', err2);
                    await chrome.scripting.registerContentScripts([
                        {
                            id: PROXY_SCRIPT_ID,
                            js: ['inject/proxy.js'],
                            runAt: 'document_start',
                            persistAcrossSessions: true,
                            matches: ['<all_urls>'],
                            allFrames: true,
                            world: 'MAIN',
                        },
                        {
                            id: MAIN_SCRIPT_ID,
                            js: ['inject/fallback.js', 'inject/index.js'],
                            runAt: 'document_start',
                            persistAcrossSessions: true,
                            matches: ['<all_urls>'],
                            allFrames: true,
                            world: 'ISOLATED',
                        },
                    ]);
                }
            }
        }

        ContentScriptManager.saveLastSignature(signature);
    }

    static async unregisterScripts(): Promise<void> {
        if (!__CHROMIUM_MV3__) {
            return;
        }
        const existingIds = await getRegisteredIds();
        await unregisterIds(existingIds);
        ContentScriptManager.saveLastSignature('');
    }
}
