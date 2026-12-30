const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

// === CONFIGURATION (set via Render Environment Variables or local shell) ===
const TMDB_API_KEY = (process.env.TMDB_API_KEY || "").trim();
const HOLLYWOOD_DISPLAY_LANG = (process.env.HOLLYWOOD_LANG || "en-US").trim();
const CUSTOM_M3U_URLS = (process.env.CUSTOM_M3U_URL || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\/.+/i.test(s));
const PORT = Number(process.env.PORT) || 7000;

const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p/w500";
const REQUEST_TIMEOUT_MS = 10000;
const MAX_ALL_SPORTS_RESULTS = 250;
const MAX_HINDI_TV_RESULTS = 250;
const TMDB_MAX_CONCURRENT = 8; // Keeps bursts below TMDB's ~40 req/s throttle

// Official iptv-org public free-to-air playlist URLs
const MARATHI_M3U_URL = "https://iptv-org.github.io/iptv/languages/mar.m3u";
const HINDI_M3U_URL = "https://iptv-org.github.io/iptv/languages/hin.m3u";
const SPORTS_M3U_URL = "https://iptv-org.github.io/iptv/categories/sports.m3u";
const INDIA_M3U_URL = "https://iptv-org.github.io/iptv/countries/in.m3u";

// Filters for matching extra Marathi & Indian/Hindi Sports channels in public/custom playlists
const MARATHI_MATCH_RE = /\b(marathi|sahyadri|abp\s*maj?ha|abp\s*maza|abpmajha|tv9\s*marathi|zee\s*24\s*taas|saam\s*tv|lokmat|lokshahi|pudhari|star\s*pravah|colors\s*marathi|zee\s*marathi|sony\s*marathi|pravah\s*picture|shemaroo\s*marathi|fakt\s*marathi|maiboli|9x\s*jhakaas|news18\s*lokmat)\b/i;

const PRIORITY_SPORTS_RE = /\b(star\s*sports\s*1\s*hindi|star\s*sports\s*2\s*hindi|star\s*sports\s*hindi|star\s*sports\s*1|star\s*sports\s*2|star\s*sports|sports\s*18|dd\s*sports|sony\s*sports|sony\s*ten|ten\s*sports|fancode|willow|ptv\s*sports|eurosport\s*india)\b/i;

const INDIA_HINDI_SPORTS_RE = /\b(star\s*sports|sports\s*18|dd\s*sports|sony\s*sports|sony\s*ten|ten\s*sports|willow|cricket|kabaddi|ipl|bcci|ptv\s*sports|a\s*sports|geo\s*super|t\s*sports|tensports|eurosport|sports|sport)\b/i;

const HINDI_SPORTS_SOURCE_RE = /\b(star\s*sports|sports\s*18|dd\s*sports|sony\s*sports|sony\s*ten|ten\s*sports|cricket|kabaddi|ipl|sports|sport|fancode|willow|eurosport)\b/i;

// Cache settings (reduces API calls and speeds up Stremio on mobile / Fire TV)
const TV_CACHE_TTL_MS = 60 * 60 * 1000;          // 1 hour
const CATALOG_CACHE_TTL_MS = 60 * 60 * 1000;     // 1 hour
const PROVIDER_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_IMDB_CACHE_SIZE = 10000;
const MAX_CATALOG_CACHE_SIZE = 400;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

let liveCache = {
    fetchedAt: 0,
    marathi: [],
    hindi: [],
    indiaSports: [],
    allSports: []
};
let inFlightLiveFetch = null;

const catalogCache = new Map();
const imdbIdCache = new Map();
const inFlightImdb = new Map();
const lastJsonErrorByFile = new Map();
let warnedMissingTmdbKey = false;
let warnedInvalidTmdbKey = false;

// === TMDB WATCH PROVIDERS (verified baselines + live IN lookup) ===
// Verified IDs:
// Netflix: 8|175 | Prime Video: 119|2100 | JioHotstar: 2336 | ZEE5: 232 | aha: 532
// SonyLIV: 237 | Sun NXT: 309 | hoichoi: 315 | Apple TV+: 350 | MX Player: 515 | Lionsgate Play: 561
// Planet Marathi: resolved dynamically if TMDB/JustWatch India lists it.
const PROVIDER_DEFS = {
    jiohotstar: {
        label: "JioHotstar",
        fallbackIds: ["2336"],
        matchRe: /\b(jio\s*hotstar|disney\+\s*hotstar|hotstar)\b/i
    },
    netflix: {
        label: "Netflix",
        fallbackIds: ["8", "175"],
        matchRe: /^netflix$/i
    },
    prime: {
        label: "Prime Video",
        fallbackIds: ["119", "2100"],
        matchRe: /^amazon\s*prime\s*video(\s*with\s*ads)?$/i
    },
    zee5: {
        label: "ZEE5",
        fallbackIds: ["232"],
        matchRe: /^zee\s*5$/i
    },
    sonyliv: {
        label: "SonyLIV",
        fallbackIds: ["237"],
        matchRe: /^sony\s*liv$/i
    },
    mxplayer: {
        label: "Amazon MX Player",
        fallbackIds: ["515"],
        matchRe: /^(amazon\s*)?(mx\s*player|minitv)$/i
    },
    appletv: {
        label: "Apple TV+",
        fallbackIds: ["350"],
        // Avoid matching Apple TV Store rent/buy ID 2; keep Apple TV+ subscription ID 350.
        matchRe: /^apple\s*tv(\s*\+|\s*plus)$/i
    },
    aha: {
        label: "aha",
        fallbackIds: ["532"],
        matchRe: /^aha(\s*(telugu|tamil))?$/i
    },
    sunnxt: {
        label: "Sun NXT",
        fallbackIds: ["309"],
        matchRe: /^sun\s*nxt$/i
    },
    hoichoi: {
        label: "hoichoi",
        fallbackIds: ["315"],
        matchRe: /^hoichoi$/i
    },
    lionsgateplay: {
        label: "Lionsgate Play",
        fallbackIds: ["561"],
        matchRe: /^lionsgate\s*play$/i
    },
    planetmarathi: {
        label: "Planet Marathi",
        fallbackIds: [],
        matchRe: /planet\s*marathi/i
    }
};

let providerCache = {
    movie: { fetchedAt: 0, map: null },
    tv: { fetchedAt: 0, map: null }
};
let inFlightProviderFetch = {
    movie: null,
    tv: null
};
const warnedMissingProvider = new Set();

// === HELPERS ===
function safeFetch(url) {
    return fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

// Global semaphore so simultaneous Stremio home-screen catalog requests don't slam TMDB rate limits
let activeTmdbRequests = 0;
const tmdbWaitQueue = [];

function acquireTmdbSlot() {
    if (activeTmdbRequests < TMDB_MAX_CONCURRENT) {
        activeTmdbRequests++;
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        tmdbWaitQueue.push(resolve);
    });
}

function releaseTmdbSlot() {
    activeTmdbRequests--;
    if (tmdbWaitQueue.length > 0 && activeTmdbRequests < TMDB_MAX_CONCURRENT) {
        activeTmdbRequests++;
        const next = tmdbWaitQueue.shift();
        next();
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Semaphore-guarded TMDB fetch with automatic single/double retry on HTTP 429
async function tmdbFetchSafe(url, attempt = 0) {
    let retryDelayMs = 0;
    let res = null;

    await acquireTmdbSlot();
    try {
        res = await safeFetch(url);
        if (res.status === 429 && attempt < 2) {
            const retryAfterSec = Number(res.headers.get("retry-after")) || 1;
            retryDelayMs = Math.min(Math.max(retryAfterSec * 1000, 500), 4000);
        }
    } finally {
        releaseTmdbSlot();
    }

    if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
        return tmdbFetchSafe(url, attempt + 1);
    }
    return res;
}

function setBoundedCache(map, key, value, maxSize) {
    if (map.size >= maxSize) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
    map.set(key, value);
}

function isValidHttpUrl(value) {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.includes("PASTE_YOUR_")) return false;
    return /^https?:\/\/.+/i.test(trimmed);
}

function isMagnetUri(value) {
    return typeof value === "string" && /^magnet:\?/i.test(value.trim());
}

function makeSlug(text, fallback = "ch") {
    return String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 32) || fallback;
}

function shortHash(text) {
    return crypto.createHash("md5").update(String(text || "")).digest("hex").slice(0, 8);
}

function makePlaceholderPoster(name, bgHex = "161b22") {
    return `https://placehold.co/400x240/${bgHex}/ffffff?text=${encodeURIComponent(name)}`;
}

function loadJsonFile(filename, fallback) {
    const filePath = path.join(__dirname, filename);
    try {
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
        lastJsonErrorByFile.delete(filename);
        return raw && typeof raw === "object" ? raw : fallback;
    } catch (err) {
        if (err && err.code !== "ENOENT") {
            const msg = String(err.message || err);
            if (lastJsonErrorByFile.get(filename) !== msg) {
                lastJsonErrorByFile.set(filename, msg);
                console.error(`Failed to parse ${filename}: ${msg}`);
            }
        }
        return fallback;
    }
}

// === LIVE TMDB INDIA WATCH PROVIDER RESOLVER ===
async function getIndiaProviderMap(mediaType) {
    const now = Date.now();
    const slot = providerCache[mediaType];
    if (slot && slot.map && now - slot.fetchedAt < PROVIDER_CACHE_TTL_MS) {
        return slot.map;
    }

    if (inFlightProviderFetch[mediaType]) {
        return inFlightProviderFetch[mediaType];
    }

    inFlightProviderFetch[mediaType] = (async () => {
        const resolved = {};
        for (const [key, def] of Object.entries(PROVIDER_DEFS)) {
            resolved[key] = new Set(def.fallbackIds);
        }

        if (TMDB_API_KEY) {
            try {
                const endpoint = `${TMDB_BASE}/watch/providers/${mediaType}?language=en-US&watch_region=IN&api_key=${encodeURIComponent(TMDB_API_KEY)}`;
                const res = await tmdbFetchSafe(endpoint);
                if (res.status === 401 && !warnedInvalidTmdbKey) {
                    warnedInvalidTmdbKey = true;
                    console.error("TMDB HTTP 401: Invalid TMDB_API_KEY. Use your TMDB API Key (v3), not the Read Access Token.");
                } else if (res.ok) {
                    const data = await res.json();
                    const list = Array.isArray(data.results) ? data.results : [];
                    for (const item of list) {
                        const pid = String(item?.provider_id || "").trim();
                        const pname = String(item?.provider_name || "").trim();
                        if (!pid || !pname) continue;
                        if (/\bchannel\b/i.test(pname)) continue;

                        for (const [key, def] of Object.entries(PROVIDER_DEFS)) {
                            if (def.matchRe.test(pname)) {
                                resolved[key].add(pid);
                            }
                        }
                    }
                }
            } catch (err) {
                console.warn(`Could not refresh TMDB ${mediaType} watch providers (IN): ${err.message}`);
            }
        }

        const out = {};
        const logParts = [];
        for (const [key, idSet] of Object.entries(resolved)) {
            const ids = Array.from(idSet);
            out[key] = ids.length > 0 ? ids.join("|") : "";
            logParts.push(`${key}=${out[key] || "none"}`);
        }

        providerCache[mediaType] = { fetchedAt: Date.now(), map: out };
        console.log(`TMDB IN ${mediaType} providers resolved: ${logParts.join(", ")}`);
        return out;
    })();

    try {
        return await inFlightProviderFetch[mediaType];
    } finally {
        inFlightProviderFetch[mediaType] = null;
    }
}

// === TORRENT / MAGNET PARSING (zero external packages) ===
function base32ToHex(input) {
    const clean = String(input || "").trim().toUpperCase().replace(/=+$/, "");
    if (clean.length !== 32) return null;

    let bits = 0;
    let value = 0;
    let hex = "";

    for (let i = 0; i < clean.length; i++) {
        const idx = BASE32_ALPHABET.indexOf(clean[i]);
        if (idx === -1) return null;

        value = (value << 5) | idx;
        bits += 5;

        while (bits >= 4) {
            bits -= 4;
            hex += ((value >> bits) & 0x0f).toString(16);
            value &= (1 << bits) - 1;
        }
    }

    return hex.length === 40 ? hex.toLowerCase() : null;
}

function normalizeInfoHash(rawHash) {
    const clean = String(rawHash || "").trim();
    if (/^[a-fA-F0-9]{40}$/.test(clean)) {
        return clean.toLowerCase();
    }
    if (/^[A-Za-z2-7]{32}=*$/.test(clean)) {
        return base32ToHex(clean);
    }
    return null;
}

function mergeSources(infoHash, ...sourceLists) {
    const seen = new Set();
    const out = [];

    const addOne = (raw) => {
        if (typeof raw !== "string") return;
        const val = raw.trim();
        if (!val) return;
        if (!seen.has(val)) {
            seen.add(val);
            out.push(val);
        }
    };

    addOne(`dht:${infoHash}`);
    for (const list of sourceLists) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
            addOne(item);
        }
    }

    return out;
}

function parseMagnetLink(rawMagnet) {
    if (!isMagnetUri(rawMagnet)) return null;

    try {
        const parsed = new URL(rawMagnet.trim());
        const xtValues = parsed.searchParams.getAll("xt");
        let infoHash = null;

        for (const xt of xtValues) {
            const match = String(xt || "").trim().match(/^urn:btih:(.+)$/i);
            if (match) {
                infoHash = normalizeInfoHash(match[1]);
                if (infoHash) break;
            }
        }

        if (!infoHash) return null;

        const trackers = parsed.searchParams
            .getAll("tr")
            .map((t) => String(t || "").trim())
            .filter(Boolean)
            .map((t) => (/^tracker:/i.test(t) ? t : `tracker:${t}`));

        const displayName = String(parsed.searchParams.get("dn") || "").trim();

        return { infoHash, trackers, displayName };
    } catch {
        return null;
    }
}

function normalizeStreamEntry(rawEntry) {
    if (typeof rawEntry === "string") {
        const trimmed = rawEntry.trim();
        if (isMagnetUri(trimmed)) {
            const parsed = parseMagnetLink(trimmed);
            if (!parsed) return null;
            return {
                name: "My Torrent",
                title: parsed.displayName || "P2P Torrent Stream",
                infoHash: parsed.infoHash,
                sources: mergeSources(parsed.infoHash, parsed.trackers)
            };
        }
        if (isValidHttpUrl(trimmed)) {
            return { name: "MyProvider", title: "Direct Stream", url: trimmed };
        }
        return null;
    }

    if (!rawEntry || typeof rawEntry !== "object") return null;
    if (rawEntry.enabled === false) return null;

    const candidateMagnet = isMagnetUri(rawEntry.magnet)
        ? rawEntry.magnet
        : isMagnetUri(rawEntry.infoHash)
            ? rawEntry.infoHash
            : isMagnetUri(rawEntry.url)
                ? rawEntry.url
                : null;

    const baseExtras = {};
    if (rawEntry.behaviorHints && typeof rawEntry.behaviorHints === "object") {
        baseExtras.behaviorHints = rawEntry.behaviorHints;
    }
    if (Array.isArray(rawEntry.subtitles)) {
        baseExtras.subtitles = rawEntry.subtitles;
    }

    if (candidateMagnet) {
        const parsed = parseMagnetLink(candidateMagnet);
        if (!parsed) return null;

        const stream = {
            ...baseExtras,
            name: typeof rawEntry.name === "string" && rawEntry.name.trim() ? rawEntry.name.trim() : "My Torrent",
            title: typeof rawEntry.title === "string" && rawEntry.title.trim()
                ? rawEntry.title.trim()
                : (parsed.displayName || "P2P Torrent Stream"),
            infoHash: parsed.infoHash,
            sources: mergeSources(parsed.infoHash, parsed.trackers, rawEntry.sources)
        };
        if (Number.isInteger(rawEntry.fileIdx) && rawEntry.fileIdx >= 0) {
            stream.fileIdx = rawEntry.fileIdx;
        }
        return stream;
    }

    if (typeof rawEntry.infoHash === "string" && rawEntry.infoHash.trim()) {
        const normalizedHash = normalizeInfoHash(rawEntry.infoHash);
        if (!normalizedHash) return null;

        const stream = {
            ...baseExtras,
            name: typeof rawEntry.name === "string" && rawEntry.name.trim() ? rawEntry.name.trim() : "My Torrent",
            title: typeof rawEntry.title === "string" && rawEntry.title.trim() ? rawEntry.title.trim() : "P2P Torrent Stream",
            infoHash: normalizedHash,
            sources: mergeSources(normalizedHash, rawEntry.sources)
        };
        if (Number.isInteger(rawEntry.fileIdx) && rawEntry.fileIdx >= 0) {
            stream.fileIdx = rawEntry.fileIdx;
        }
        return stream;
    }

    if (isValidHttpUrl(rawEntry.url)) {
        return {
            ...baseExtras,
            name: typeof rawEntry.name === "string" && rawEntry.name.trim() ? rawEntry.name.trim() : "MyProvider",
            title: typeof rawEntry.title === "string" && rawEntry.title.trim() ? rawEntry.title.trim() : "Direct Stream",
            url: rawEntry.url.trim()
        };
    }

    return null;
}

function loadCustomStreams(id) {
    const raw = loadJsonFile("streams.json", {});
    const entries = raw[id];
    if (!entries || String(id).startsWith("_")) return [];

    const list = Array.isArray(entries) ? entries : [entries];
    return list.map(normalizeStreamEntry).filter(Boolean);
}

// === CUSTOM LIVE CHANNELS ===
function loadCustomChannels() {
    const raw = loadJsonFile("custom_channels.json", { channels: [] });
    const list = Array.isArray(raw.channels) ? raw.channels : [];
    const grouped = { marathi: [], sports: [], hindi: [] };

    for (const entry of list) {
        if (!entry || entry.enabled !== true) continue;
        if (!isValidHttpUrl(entry.url)) continue;

        const category = String(entry.category || "sports").trim().toLowerCase();
        if (!grouped[category]) continue;

        const prefix = category === "marathi" ? "mtv" : category === "hindi" ? "htv" : "stv";
        const name = String(entry.name || "Custom Channel").trim();
        const slug = makeSlug(entry.id || name, "custom");
        const cleanUrl = entry.url.trim();

        const headers = {};
        if (entry.headers && typeof entry.headers === "object") {
            for (const [k, v] of Object.entries(entry.headers)) {
                if (typeof v === "string" && v.trim()) {
                    headers[k.trim()] = v.trim();
                }
            }
        }

        const bg = category === "sports" ? "0b3d91" : category === "marathi" ? "7a1c1c" : "2c3e50";
        const label = category === "sports" ? "Sports" : category === "marathi" ? "Marathi" : "Hindi";

        grouped[category].push({
            id: `${prefix}_custom_${slug}`,
            type: "tv",
            name,
            poster: isValidHttpUrl(entry.logo) ? entry.logo.trim() : makePlaceholderPoster(name, bg),
            posterShape: "landscape",
            description: String(entry.description || `Custom Authorized Live TV • ${label}`).trim(),
            genres: ["Live TV", label, "Custom"],
            streamUrl: cleanUrl,
            streamLabel: "Custom Live TV",
            proxyHeaders: Object.keys(headers).length > 0 ? headers : null,
            priority: 100
        });
    }

    return grouped;
}

function extractExtinfTitle(line) {
    let inQuotes = false;
    let lastCommaOutsideQuotes = -1;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === "," && !inQuotes) lastCommaOutsideQuotes = i;
    }
    if (lastCommaOutsideQuotes !== -1) {
        return line.slice(lastCommaOutsideQuotes + 1).trim();
    }
    return line.split(",").pop().trim();
}

function splitStreamUrlAndPipeHeaders(rawUrl) {
    const pipeIndex = rawUrl.indexOf("|");
    if (pipeIndex === -1) {
        return { url: rawUrl.trim(), headers: {} };
    }
    const url = rawUrl.slice(0, pipeIndex).trim();
    const headerPart = rawUrl.slice(pipeIndex + 1).trim();
    const headers = {};
    for (const pair of headerPart.split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = pair.slice(0, eqIdx).trim().toLowerCase();
        const rawVal = pair.slice(eqIdx + 1).trim();
        let val = rawVal;
        try { val = decodeURIComponent(rawVal); } catch {}
        if (!val) continue;
        if (key === "user-agent") headers["User-Agent"] = val;
        else if (key === "referer" || key === "referrer") headers["Referer"] = val;
        else if (key === "origin") headers["Origin"] = val;
    }
    return { url, headers };
}

function parseM3U(text, prefix, categoryLabel, filterFn, sourceTag = "M3U", bonusPriority = 0) {
    const lines = text.split(/\r?\n/);
    const channels = [];
    let pendingMeta = null;
    let pendingHeaders = {};

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith("#EXTINF:")) {
            const name = extractExtinfTitle(line) || `${categoryLabel} Channel`;
            const logo = line.match(/tvg-logo="([^"]*)"/i)?.[1] || "";
            const tvgId = line.match(/tvg-id="([^"]*)"/i)?.[1] || name;
            const group = line.match(/group-title="([^"]*)"/i)?.[1] || "General";
            pendingMeta = { rawExtinf: line, name, logo, tvgId, group };
            pendingHeaders = {};
        } else if (line.startsWith("#EXTVLCOPT:") && pendingMeta) {
            const opt = line.slice("#EXTVLCOPT:".length);
            const eqIdx = opt.indexOf("=");
            if (eqIdx > 0) {
                const key = opt.slice(0, eqIdx).trim().toLowerCase();
                const val = opt.slice(eqIdx + 1).trim();
                if (val) {
                    if (key === "http-user-agent") pendingHeaders["User-Agent"] = val;
                    else if (key === "http-referrer" || key === "http-referer") pendingHeaders["Referer"] = val;
                    else if (key === "http-origin") pendingHeaders["Origin"] = val;
                }
            }
        } else if (!line.startsWith("#") && pendingMeta) {
            const parsed = splitStreamUrlAndPipeHeaders(line);
            const mergedHeaders = { ...pendingHeaders, ...parsed.headers };
            if (isValidHttpUrl(parsed.url) && (!filterFn || filterFn(pendingMeta))) {
                const slug = makeSlug(pendingMeta.tvgId, "ch");
                const hash = shortHash(parsed.url);
                const bg = prefix === "stv" ? "0b3d91" : prefix === "mtv" ? "7a1c1c" : "161b22";
                const searchable = `${pendingMeta.name} ${pendingMeta.tvgId} ${pendingMeta.group}`;

                channels.push({
                    id: `${prefix}_${slug}_${hash}`,
                    type: "tv",
                    name: pendingMeta.name,
                    poster: isValidHttpUrl(pendingMeta.logo) ? pendingMeta.logo.trim() : makePlaceholderPoster(pendingMeta.name, bg),
                    posterShape: "landscape",
                    description: `Live ${categoryLabel} TV • ${pendingMeta.group}`,
                    genres: ["Live TV", categoryLabel, pendingMeta.group],
                    streamUrl: parsed.url,
                    streamLabel: sourceTag,
                    proxyHeaders: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : null,
                    priority: (PRIORITY_SPORTS_RE.test(searchable) ? 50 : 0) + bonusPriority
                });
            }
            pendingMeta = null;
            pendingHeaders = {};
        }
    }

    return channels;
}

function dedupeByUrl(lists) {
    const seen = new Set();
    const out = [];
    for (const list of lists) {
        for (const ch of list) {
            const key = ch.streamUrl.trim();
            if (!seen.has(key)) {
                seen.add(key);
                out.push(ch);
            }
        }
    }
    return out;
}

function sortChannels(channels) {
    return channels.sort((a, b) => {
        if ((b.priority || 0) !== (a.priority || 0)) {
            return (b.priority || 0) - (a.priority || 0);
        }
        return a.name.localeCompare(b.name);
    });
}

async function fetchPlaylistText(url, label) {
    try {
        const res = await safeFetch(url);
        if (!res.ok) {
            console.warn(`${label} (${url}) returned HTTP ${res.status}`);
            return "";
        }
        return await res.text();
    } catch (err) {
        console.error(`Failed to fetch ${label}:`, err.message);
        return "";
    }
}

// === 1. UNIFIED LIVE TV FETCHER (iptv-org + optional user-provided CUSTOM_M3U_URL) ===
async function getAllLiveData() {
    const now = Date.now();
    const hasCachedData =
        liveCache.marathi.length > 0 ||
        liveCache.hindi.length > 0 ||
        liveCache.allSports.length > 0;

    if (hasCachedData && now - liveCache.fetchedAt < TV_CACHE_TTL_MS) {
        return liveCache;
    }

    if (inFlightLiveFetch) {
        return inFlightLiveFetch;
    }

    inFlightLiveFetch = (async () => {
        const [marText, hinText, sportsText, inText, ...customTexts] = await Promise.all([
            fetchPlaylistText(MARATHI_M3U_URL, "mar.m3u"),
            fetchPlaylistText(HINDI_M3U_URL, "hin.m3u"),
            fetchPlaylistText(SPORTS_M3U_URL, "sports.m3u"),
            fetchPlaylistText(INDIA_M3U_URL, "in.m3u"),
            ...CUSTOM_M3U_URLS.map((u, idx) => fetchPlaylistText(u, `CUSTOM_M3U_${idx + 1}`))
        ]);

        const customMarathi = [];
        const customSports = [];
        const customHindi = [];

        for (const cText of customTexts) {
            if (!cText) continue;
            customMarathi.push(
                ...parseM3U(
                    cText,
                    "mtv",
                    "Marathi",
                    (meta) => MARATHI_MATCH_RE.test(`${meta.rawExtinf} ${meta.name} ${meta.group}`),
                    "Authorized M3U",
                    40
                )
            );
            customSports.push(
                ...parseM3U(
                    cText,
                    "stv",
                    "Sports",
                    (meta) => HINDI_SPORTS_SOURCE_RE.test(`${meta.rawExtinf} ${meta.name} ${meta.group}`),
                    "Authorized M3U",
                    40
                )
            );
            customHindi.push(
                ...parseM3U(cText, "htv", "Hindi", null, "Authorized M3U", 20)
            );
        }

        const marFromMar = marText ? parseM3U(marText, "mtv", "Marathi", null, "Live TV (M3U)") : [];
        const marFromIn = inText
            ? parseM3U(
                inText,
                "mtv",
                "Marathi",
                (meta) => MARATHI_MATCH_RE.test(`${meta.rawExtinf} ${meta.name} ${meta.group}`),
                "Live TV (M3U)"
            )
            : [];

        const hinAll = hinText ? parseM3U(hinText, "htv", "Hindi", null, "Live TV (M3U)") : [];

        const sportsFromGlobal = sportsText ? parseM3U(sportsText, "stv", "Sports", null, "Live TV (M3U)") : [];
        const sportsFromIndia = inText
            ? parseM3U(
                inText,
                "stv",
                "Sports",
                (meta) => HINDI_SPORTS_SOURCE_RE.test(`${meta.rawExtinf} ${meta.name} ${meta.group}`),
                "Live TV (M3U)"
            )
            : [];
        const sportsFromHindi = hinText
            ? parseM3U(
                hinText,
                "stv",
                "Sports",
                (meta) => HINDI_SPORTS_SOURCE_RE.test(`${meta.rawExtinf} ${meta.name} ${meta.group}`),
                "Live TV (M3U)"
            )
            : [];

        const allSports = sortChannels(
            dedupeByUrl([customSports, sportsFromIndia, sportsFromHindi, sportsFromGlobal])
        );

        const indiaSports = sortChannels(
            dedupeByUrl([
                customSports,
                sportsFromIndia,
                sportsFromHindi,
                sportsFromGlobal.filter((ch) =>
                    INDIA_HINDI_SPORTS_RE.test(`${ch.name} ${ch.description}`)
                )
            ])
        );

        const marathi = sortChannels(dedupeByUrl([customMarathi, marFromMar, marFromIn]));
        const hindi = sortChannels(dedupeByUrl([customHindi, hinAll]));

        if (marathi.length > 0 || hindi.length > 0 || allSports.length > 0) {
            liveCache = {
                fetchedAt: Date.now(),
                marathi,
                hindi,
                indiaSports,
                allSports
            };
            console.log(
                `Live TV refreshed -> Marathi: ${marathi.length}, India/Hindi Sports: ${indiaSports.length}, All Sports: ${allSports.length}, Hindi TV: ${hindi.length}`
            );
        }

        return liveCache;
    })();

    try {
        return await inFlightLiveFetch;
    } finally {
        inFlightLiveFetch = null;
    }
}

async function getChannelsForCategory(category, genre) {
    const custom = loadCustomChannels();
    const live = await getAllLiveData();

    if (category === "marathi") return [...custom.marathi, ...live.marathi];
    if (category === "hindi") return [...custom.hindi, ...live.hindi];
    if (category === "sports") {
        const base = genre === "All Sports" ? live.allSports : live.indiaSports;
        return [...custom.sports, ...base];
    }
    return [];
}

async function findLiveChannelById(id) {
    const custom = loadCustomChannels();
    const customAll = [...custom.marathi, ...custom.sports, ...custom.hindi];
    const customMatch = customAll.find((c) => c.id === id);
    if (customMatch) return customMatch;

    const live = await getAllLiveData();
    const prefix = String(id).slice(0, 4);
    if (prefix === "mtv_") return live.marathi.find((c) => c.id === id) || null;
    if (prefix === "stv_") return live.allSports.find((c) => c.id === id) || live.indiaSports.find((c) => c.id === id) || null;
    if (prefix === "htv_") return live.hindi.find((c) => c.id === id) || null;
    return null;
}

// === 2. TMDB -> IMDB ID LOOKUP (deduped across simultaneous rows) ===
async function getImdbId(mediaType, tmdbId) {
    const key = `${mediaType}_${tmdbId}`;
    if (imdbIdCache.has(key)) return imdbIdCache.get(key);
    if (inFlightImdb.has(key)) return inFlightImdb.get(key);

    const task = (async () => {
        try {
            const endpoint =
                mediaType === "movie"
                    ? `${TMDB_BASE}/movie/${tmdbId}/external_ids?api_key=${encodeURIComponent(TMDB_API_KEY)}`
                    : `${TMDB_BASE}/tv/${tmdbId}?api_key=${encodeURIComponent(TMDB_API_KEY)}&append_to_response=external_ids`;

            const res = await tmdbFetchSafe(endpoint);
            if (res.status === 401 && !warnedInvalidTmdbKey) {
                warnedInvalidTmdbKey = true;
                console.error("TMDB HTTP 401: Invalid TMDB_API_KEY. Use your TMDB API Key (v3), not the Read Access Token.");
                return null;
            }
            if (!res.ok) return null;

            const json = await res.json();
            const imdbId = mediaType === "movie" ? json.imdb_id : json.external_ids?.imdb_id;
            const result = typeof imdbId === "string" && imdbId.startsWith("tt") ? imdbId : null;
            setBoundedCache(imdbIdCache, key, result, MAX_IMDB_CACHE_SIZE);
            return result;
        } catch {
            return null;
        }
    })();

    inFlightImdb.set(key, task);
    try {
        return await task;
    } finally {
        inFlightImdb.delete(key);
    }
}

// === 3. TMDB DISCOVER CATALOG FETCHER ===
async function getTmdbCatalog(catalogId, rule, extra = {}) {
    if (!TMDB_API_KEY) {
        if (!warnedMissingTmdbKey) {
            warnedMissingTmdbKey = true;
            console.warn("TMDB_API_KEY is not set. Live TV works now; movie/series catalogs return empty until TMDB_API_KEY is added.");
        }
        return [];
    }

    const skip = Math.max(0, Number(extra?.skip) || 0);
    const page = Math.floor(skip / 20) + 1;
    if (page > 500) return []; // TMDB /discover max page limit

    const cacheKey = `${catalogId}_p${page}`;
    const cached = catalogCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < CATALOG_CACHE_TTL_MS) {
        return cached.metas;
    }

    const params = { ...rule.params };

    if (rule.providerKey) {
        const providerMap = await getIndiaProviderMap(rule.mediaType);
        const providerIds = providerMap[rule.providerKey] || "";
        if (!providerIds) {
            if (!warnedMissingProvider.has(`${rule.providerKey}_${rule.mediaType}`)) {
                warnedMissingProvider.add(`${rule.providerKey}_${rule.mediaType}`);
                console.warn(`TMDB India (${rule.mediaType}) does not currently list a watch provider ID for '${rule.providerKey}'. Row '${catalogId}' will stay empty until indexed by TMDB/JustWatch.`);
            }
            return [];
        }
        params.with_watch_providers = providerIds;
    }

    const url = new URL(`${TMDB_BASE}/discover/${rule.mediaType}`);
    url.searchParams.set("api_key", TMDB_API_KEY);
    url.searchParams.set("include_adult", "false");
    url.searchParams.set("sort_by", "popularity.desc");
    url.searchParams.set("page", String(page));
    if (rule.mediaType === "movie") {
        url.searchParams.set("include_video", "false");
    }

    for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, String(v));
    }

    try {
        const res = await tmdbFetchSafe(url.toString());
        if (res.status === 401 && !warnedInvalidTmdbKey) {
            warnedInvalidTmdbKey = true;
            console.error("TMDB HTTP 401: Invalid TMDB_API_KEY. Use your TMDB API Key (v3), not the Read Access Token.");
            return [];
        }
        if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);

        const data = await res.json();
        const items = Array.isArray(data.results) ? data.results : [];

        const resolved = await Promise.all(
            items.map(async (item) => {
                const imdbId = await getImdbId(rule.mediaType, item.id);
                if (!imdbId) return null;

                const rawDate = rule.mediaType === "movie" ? item.release_date : item.first_air_date;
                const meta = {
                    id: imdbId,
                    type: rule.mediaType === "movie" ? "movie" : "series",
                    name: rule.mediaType === "movie" ? item.title : item.name
                };
                if (item.poster_path) meta.poster = `${TMDB_IMG}${item.poster_path}`;
                if (item.overview) meta.description = item.overview;
                if (rawDate) meta.releaseInfo = String(rawDate).slice(0, 4);
                return meta;
            })
        );

        const metas = resolved.filter(Boolean);
        setBoundedCache(catalogCache, cacheKey, { metas, fetchedAt: Date.now() }, MAX_CATALOG_CACHE_SIZE);
        return metas;
    } catch (err) {
        console.error(`TMDB catalog error (${catalogId}):`, err.message);
        return cached?.metas || [];
    }
}

// === 4. CATALOG DEFINITIONS (All Major Indian OTT Platforms — Movies & Series) ===
const CATALOG_RULES = {
    // --- General & Regional Movies ---
    indian_free_ott_movies: {
        mediaType: "movie",
        params: { language: "en-US", with_origin_country: "IN", watch_region: "IN", with_watch_monetization_types: "free|ads" }
    },
    marathi_movies_in: {
        mediaType: "movie",
        params: { language: "en-US", with_original_language: "mr", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    hindi_movies_in: {
        mediaType: "movie",
        params: { language: "en-US", with_original_language: "hi", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    indian_ott_all_movies: {
        mediaType: "movie",
        params: { language: "en-US", with_origin_country: "IN", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    hollywood_movies_in: {
        mediaType: "movie",
        params: { language: HOLLYWOOD_DISPLAY_LANG, with_original_language: "en", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    hollywood_hindi_meta_in: {
        mediaType: "movie",
        params: { language: "hi-IN", with_original_language: "en", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },

    // --- Per-OTT Movie Rows (India) ---
    jiohotstar_movies_in: {
        mediaType: "movie",
        providerKey: "jiohotstar",
        params: { language: "en-US", watch_region: "IN" }
    },
    netflix_movies_in: {
        mediaType: "movie",
        providerKey: "netflix",
        params: { language: "en-US", watch_region: "IN" }
    },
    prime_movies_in: {
        mediaType: "movie",
        providerKey: "prime",
        params: { language: "en-US", watch_region: "IN" }
    },
    zee5_movies_in: {
        mediaType: "movie",
        providerKey: "zee5",
        params: { language: "en-US", watch_region: "IN" }
    },
    sonyliv_movies_in: {
        mediaType: "movie",
        providerKey: "sonyliv",
        params: { language: "en-US", watch_region: "IN" }
    },
    mxplayer_movies_in: {
        mediaType: "movie",
        providerKey: "mxplayer",
        params: { language: "en-US", watch_region: "IN" }
    },
    appletv_movies_in: {
        mediaType: "movie",
        providerKey: "appletv",
        params: { language: "en-US", watch_region: "IN" }
    },
    aha_movies_in: {
        mediaType: "movie",
        providerKey: "aha",
        params: { language: "en-US", watch_region: "IN" }
    },
    sunnxt_movies_in: {
        mediaType: "movie",
        providerKey: "sunnxt",
        params: { language: "en-US", watch_region: "IN" }
    },
    hoichoi_movies_in: {
        mediaType: "movie",
        providerKey: "hoichoi",
        params: { language: "en-US", watch_region: "IN" }
    },
    lionsgateplay_movies_in: {
        mediaType: "movie",
        providerKey: "lionsgateplay",
        params: { language: "en-US", watch_region: "IN" }
    },
    planetmarathi_movies_in: {
        mediaType: "movie",
        providerKey: "planetmarathi",
        params: { language: "en-US", watch_region: "IN" }
    },

    // --- General & Regional Series ---
    indian_free_ott_series: {
        mediaType: "tv",
        params: { language: "en-US", with_origin_country: "IN", watch_region: "IN", with_watch_monetization_types: "free|ads" }
    },
    marathi_series_in: {
        mediaType: "tv",
        params: { language: "en-US", with_original_language: "mr", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    hindi_series_in: {
        mediaType: "tv",
        params: { language: "en-US", with_original_language: "hi", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },
    hollywood_series_in: {
        mediaType: "tv",
        params: { language: HOLLYWOOD_DISPLAY_LANG, with_original_language: "en", watch_region: "IN", with_watch_monetization_types: "flatrate|free|ads" }
    },

    // --- Per-OTT Series Rows (India) ---
    jiohotstar_series_in: {
        mediaType: "tv",
        providerKey: "jiohotstar",
        params: { language: "en-US", watch_region: "IN" }
    },
    netflix_series_in: {
        mediaType: "tv",
        providerKey: "netflix",
        params: { language: "en-US", watch_region: "IN" }
    },
    prime_series_in: {
        mediaType: "tv",
        providerKey: "prime",
        params: { language: "en-US", watch_region: "IN" }
    },
    zee5_series_in: {
        mediaType: "tv",
        providerKey: "zee5",
        params: { language: "en-US", watch_region: "IN" }
    },
    sonyliv_series_in: {
        mediaType: "tv",
        providerKey: "sonyliv",
        params: { language: "en-US", watch_region: "IN" }
    },
    mxplayer_series_in: {
        mediaType: "tv",
        providerKey: "mxplayer",
        params: { language: "en-US", watch_region: "IN" }
    },
    appletv_series_in: {
        mediaType: "tv",
        providerKey: "appletv",
        params: { language: "en-US", watch_region: "IN" }
    },
    aha_series_in: {
        mediaType: "tv",
        providerKey: "aha",
        params: { language: "en-US", watch_region: "IN" }
    },
    sunnxt_series_in: {
        mediaType: "tv",
        providerKey: "sunnxt",
        params: { language: "en-US", watch_region: "IN" }
    },
    hoichoi_series_in: {
        mediaType: "tv",
        providerKey: "hoichoi",
        params: { language: "en-US", watch_region: "IN" }
    },
    lionsgateplay_series_in: {
        mediaType: "tv",
        providerKey: "lionsgateplay",
        params: { language: "en-US", watch_region: "IN" }
    },
    planetmarathi_series_in: {
        mediaType: "tv",
        providerKey: "planetmarathi",
        params: { language: "en-US", watch_region: "IN" }
    }
};

// === 5. STREMIO MANIFEST ===
// Note: meta is scoped strictly to live TV IDs (mtv_, stv_, htv_) so Cinemeta handles all movies/series.
const manifest = {
    id: "community.india.marathi.allinone",
    version: "5.0.0",
    name: "India & Marathi All-in-One",
    description: "37 catalogs: 3 Live TV (Marathi, Sports, Hindi) + 18 Movie & 16 Series (JioHotstar, Netflix, Prime, ZEE5, SonyLIV, MX Player, Apple TV+, aha, Sun NXT, hoichoi, Lionsgate Play, Planet Marathi & Hollywood) + custom channels & streams.json (raw magnets, infoHash, HTTP).",
    resources: [
        "catalog",
        { name: "meta", types: ["tv"], idPrefixes: ["mtv_", "stv_", "htv_"] },
        { name: "stream", types: ["tv", "movie", "series"], idPrefixes: ["mtv_", "stv_", "htv_", "tt"] }
    ],
    types: ["tv", "movie", "series"],
    catalogs: [
        // Live TV
        {
            type: "tv",
            id: "marathi_live_tv",
            name: "Marathi Live TV",
            extra: [{ name: "search", isRequired: false }]
        },
        {
            type: "tv",
            id: "india_sports_live_tv",
            name: "Sports Live TV (IN)",
            extra: [
                { name: "genre", isRequired: false, options: ["India & Hindi", "All Sports"] },
                { name: "search", isRequired: false }
            ]
        },
        {
            type: "tv",
            id: "hindi_live_tv",
            name: "Hindi Live TV",
            extra: [{ name: "search", isRequired: false }]
        },

        // Movies — General & Regional
        { type: "movie", id: "indian_free_ott_movies", name: "Free & Ad-Supported Indian Movies", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "marathi_movies_in", name: "Marathi Movies (OTT)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "hindi_movies_in", name: "Hindi Movies (OTT)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "indian_ott_all_movies", name: "All Indian OTT Movies", extra: [{ name: "skip", isRequired: false }] },

        // Movies — Per OTT (India)
        { type: "movie", id: "jiohotstar_movies_in", name: "JioHotstar Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "netflix_movies_in", name: "Netflix Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "prime_movies_in", name: "Prime Video Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "zee5_movies_in", name: "ZEE5 Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "sonyliv_movies_in", name: "SonyLIV Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "mxplayer_movies_in", name: "Amazon MX Player Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "appletv_movies_in", name: "Apple TV+ Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "aha_movies_in", name: "aha Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "sunnxt_movies_in", name: "Sun NXT Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "hoichoi_movies_in", name: "hoichoi Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "lionsgateplay_movies_in", name: "Lionsgate Play Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "planetmarathi_movies_in", name: "Planet Marathi Movies (IN)", extra: [{ name: "skip", isRequired: false }] },

        // Movies — Hollywood
        { type: "movie", id: "hollywood_movies_in", name: "Hollywood Movies (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "movie", id: "hollywood_hindi_meta_in", name: "Hollywood (Hindi Titles / IN)", extra: [{ name: "skip", isRequired: false }] },

        // Series — General & Regional
        { type: "series", id: "indian_free_ott_series", name: "Free & Ad-Supported Indian Series", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "marathi_series_in", name: "Marathi Series (OTT)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "hindi_series_in", name: "Hindi Web Series (OTT)", extra: [{ name: "skip", isRequired: false }] },

        // Series — Per OTT (India)
        { type: "series", id: "jiohotstar_series_in", name: "JioHotstar Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "netflix_series_in", name: "Netflix Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "prime_series_in", name: "Prime Video Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "zee5_series_in", name: "ZEE5 Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "sonyliv_series_in", name: "SonyLIV Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "mxplayer_series_in", name: "Amazon MX Player Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "appletv_series_in", name: "Apple TV+ Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "aha_series_in", name: "aha Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "sunnxt_series_in", name: "Sun NXT Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "hoichoi_series_in", name: "hoichoi Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "lionsgateplay_series_in", name: "Lionsgate Play Series (IN)", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "planetmarathi_series_in", name: "Planet Marathi Series (IN)", extra: [{ name: "skip", isRequired: false }] },

        // Series — Hollywood
        { type: "series", id: "hollywood_series_in", name: "Hollywood Series (IN)", extra: [{ name: "skip", isRequired: false }] }
    ]
};

const builder = new addonBuilder(manifest);

function stripPrivateFields(ch) {
    return {
        id: ch.id,
        type: ch.type,
        name: ch.name,
        poster: ch.poster,
        posterShape: ch.posterShape,
        description: ch.description,
        genres: ch.genres
    };
}

// === 6. HANDLERS ===
builder.defineCatalogHandler(async ({ type, id, extra }) => {
    try {
        if (type === "tv") {
            const q = String(extra?.search || "").trim().toLowerCase();

            if (id === "marathi_live_tv") {
                let channels = await getChannelsForCategory("marathi");
                if (q) {
                    channels = channels.filter(
                        (c) => c.name.toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(q)
                    );
                }
                return { metas: channels.map(stripPrivateFields) };
            }

            if (id === "india_sports_live_tv") {
                const selectedGenre = q ? (extra?.genre || "All Sports") : (extra?.genre || "India & Hindi");
                let channels = await getChannelsForCategory("sports", selectedGenre);
                if (q) {
                    channels = channels.filter(
                        (c) => c.name.toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(q)
                    );
                }
                return { metas: channels.slice(0, MAX_ALL_SPORTS_RESULTS).map(stripPrivateFields) };
            }

            if (id === "hindi_live_tv") {
                let channels = await getChannelsForCategory("hindi");
                if (q) {
                    channels = channels.filter(
                        (c) => c.name.toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(q)
                    );
                }
                return { metas: channels.slice(0, MAX_HINDI_TV_RESULTS).map(stripPrivateFields) };
            }

            return { metas: [] };
        }

        const rule = CATALOG_RULES[id];
        if (!rule) return { metas: [] };

        const expectedStremioType = rule.mediaType === "movie" ? "movie" : "series";
        if (type !== expectedStremioType) return { metas: [] };

        const metas = await getTmdbCatalog(id, rule, extra);
        return { metas };
    } catch (err) {
        console.error("Catalog handler error:", err.message);
        return { metas: [] };
    }
});

builder.defineMetaHandler(async ({ type, id }) => {
    try {
        const strId = String(id || "");
        if (type !== "tv" || !/^(mtv_|stv_|htv_)/.test(strId)) {
            return { meta: null };
        }
        const ch = await findLiveChannelById(strId);
        if (!ch) return { meta: null };
        return { meta: stripPrivateFields(ch) };
    } catch (err) {
        console.error("Meta handler error:", err.message);
        return { meta: null };
    }
});

builder.defineStreamHandler(async ({ type, id }) => {
    try {
        const strId = String(id || "");

        if (type === "tv" && /^(mtv_|stv_|htv_)/.test(strId)) {
            const ch = await findLiveChannelById(strId);
            if (!ch) return { streams: [] };

            const stream = {
                name: ch.streamLabel || "Live TV",
                title: ch.name,
                url: ch.streamUrl
            };
            if (ch.proxyHeaders) {
                stream.behaviorHints = {
                    notWebReady: true,
                    proxyHeaders: { request: ch.proxyHeaders }
                };
            }
            return { streams: [stream] };
        }

        if (/^tt\d+(:\d+:\d+)?$/.test(strId)) {
            const customStreams = loadCustomStreams(strId);
            if (customStreams.length > 0) {
                return { streams: customStreams };
            }
        }

        // Return empty so Stremio falls through to Torrentio or other installed stream addons
        return { streams: [] };
    } catch (err) {
        console.error("Stream handler error:", err.message);
        return { streams: [] };
    }
});

// Remove unused dead helper references if any; warm TMDB provider map once on startup
if (TMDB_API_KEY) {
    getIndiaProviderMap("movie").catch(() => {});
    getIndiaProviderMap("tv").catch(() => {});
}

serveHTTP(builder.getInterface(), {
    port: PORT,
    cacheMaxAge: 1800
});
