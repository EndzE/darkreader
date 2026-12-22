import {logWarn} from './utils/log';

declare const __CHROMIUM_MV3__: boolean;

const LOCAL_STORAGE_KEY = '__darkreader_auto_dark_hosts__';
const SESSION_STORAGE_KEY = '__darkreader_auto_dark_hosts_session__';
const MAX_CACHED_HOSTS = 2000;

function normalizeHost(urlOrHost: string): string | null {
    if (!urlOrHost) {
        return null;
    }
    try {
        let host = urlOrHost.trim().toLowerCase();
        if (host.includes('://')) {
            const parsed = new URL(host);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                return null;
            }
            host = parsed.hostname.toLowerCase();
        } else {
            // Strip any path or port if a bare host/pattern was passed
            const slashIdx = host.indexOf('/');
            if (slashIdx >= 0) {
                host = host.substring(0, slashIdx);
            }
            const colonIdx = host.indexOf(':');
            if (colonIdx >= 0) {
                host = host.substring(0, colonIdx);
            }
        }
        if (!host || host.includes('*') || host.includes(' ')) {
            return null;
        }
        if (host.startsWith('www.') && host.length > 4) {
            host = host.substring(4);
        }
        return host;
    } catch {
        return null;
    }
}

export default class AutoDarkCache {
    private static hosts = new Set<string>();
    private static loaded = false;
    private static loadPromise: Promise<void> | null = null;

    static async load(): Promise<void> {
        if (AutoDarkCache.loaded) {
            return;
        }
        if (AutoDarkCache.loadPromise) {
            return AutoDarkCache.loadPromise;
        }
        AutoDarkCache.loadPromise = (async () => {
            try {
                // Fast path in MV3: read from RAM-only chrome.storage.session first
                if (__CHROMIUM_MV3__ && chrome.storage?.session) {
                    const sessionData = await new Promise<Record<string, any>>((resolve) => {
                        chrome.storage.session.get(SESSION_STORAGE_KEY, (res) => {
                            if (chrome.runtime.lastError) {
                                resolve({});
                                return;
                            }
                            resolve(res || {});
                        });
                    });
                    if (Array.isArray(sessionData[SESSION_STORAGE_KEY])) {
                        AutoDarkCache.hosts = new Set(sessionData[SESSION_STORAGE_KEY]);
                        AutoDarkCache.loaded = true;
                        return;
                    }
                }

                // Cold browser start: read from persistent chrome.storage.local
                const localData = await new Promise<Record<string, any>>((resolve) => {
                    chrome.storage.local.get(LOCAL_STORAGE_KEY, (res) => {
                        if (chrome.runtime.lastError) {
                            logWarn('AutoDarkCache: failed to read local storage', chrome.runtime.lastError);
                            resolve({});
                            return;
                        }
                        resolve(res || {});
                    });
                });
                const list = Array.isArray(localData[LOCAL_STORAGE_KEY]) ? localData[LOCAL_STORAGE_KEY] : [];
                AutoDarkCache.hosts = new Set(list);
                AutoDarkCache.loaded = true;

                // Mirror to session storage for zero-SSD subsequent SW wake-ups
                if (__CHROMIUM_MV3__ && chrome.storage?.session) {
                    chrome.storage.session.set({[SESSION_STORAGE_KEY]: Array.from(AutoDarkCache.hosts)}, () => {
                        void chrome.runtime.lastError;
                    });
                }
            } catch (err) {
                logWarn('AutoDarkCache: load error', err);
                AutoDarkCache.loaded = true;
            }
        })();
        return AutoDarkCache.loadPromise;
    }

    private static async save(): Promise<void> {
        const list = Array.from(AutoDarkCache.hosts);
        if (__CHROMIUM_MV3__ && chrome.storage?.session) {
            chrome.storage.session.set({[SESSION_STORAGE_KEY]: list}, () => {
                void chrome.runtime.lastError;
            });
        }
        await new Promise<void>((resolve) => {
            chrome.storage.local.set({[LOCAL_STORAGE_KEY]: list}, () => {
                if (chrome.runtime.lastError) {
                    logWarn('AutoDarkCache: failed to save local storage', chrome.runtime.lastError);
                }
                resolve();
            });
        });
    }

    static hasURL(url: string): boolean {
        const host = normalizeHost(url);
        if (!host) {
            return false;
        }
        return AutoDarkCache.hosts.has(host);
    }

    static getHosts(): string[] {
        return Array.from(AutoDarkCache.hosts);
    }

    static async addURL(url: string): Promise<boolean> {
        await AutoDarkCache.load();
        const host = normalizeHost(url);
        if (!host || AutoDarkCache.hosts.has(host)) {
            return false;
        }
        if (AutoDarkCache.hosts.size >= MAX_CACHED_HOSTS) {
            // Evict oldest entry (Set preserves insertion order)
            const oldest = AutoDarkCache.hosts.values().next().value;
            if (oldest) {
                AutoDarkCache.hosts.delete(oldest);
            }
        }
        AutoDarkCache.hosts.add(host);
        await AutoDarkCache.save();
        return true;
    }

    static async removeURLOrHost(urlOrHost: string): Promise<boolean> {
        await AutoDarkCache.load();
        const host = normalizeHost(urlOrHost);
        if (!host || !AutoDarkCache.hosts.has(host)) {
            return false;
        }
        AutoDarkCache.hosts.delete(host);
        await AutoDarkCache.save();
        return true;
    }

    static async clear(): Promise<void> {
        AutoDarkCache.hosts.clear();
        AutoDarkCache.loaded = true;
        await AutoDarkCache.save();
    }
}
