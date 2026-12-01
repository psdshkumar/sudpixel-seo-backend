// ======================================
// DOMAIN OVERVIEW (third-party SEO data)
// ======================================
// Organic traffic, ranking keywords, backlinks, paid traffic and competitors
// for ANY domain cannot be measured by crawling the site, and Google Search
// Console only returns data for properties you own. Tools like Semrush and
// Ahrefs use their own search databases. This module gets the same kind of
// data from DataForSEO (pay-as-you-go). Add DATAFORSEO_LOGIN and
// DATAFORSEO_PASSWORD to backend/.env to switch it on.

const API_BASE = (process.env.DATAFORSEO_API_URL || "https://api.dataforseo.com").replace(/\/$/, "");
const CACHE_MS = (Number(process.env.DOMAIN_DATA_CACHE_HOURS) || 12) * 3600 * 1000;
const cache = new Map();

const LOCATIONS = {
    india: { code: 2356, name: "India" },
    "united states": { code: 2840, name: "United States" },
    usa: { code: 2840, name: "United States" },
    "united kingdom": { code: 2826, name: "United Kingdom" },
    uk: { code: 2826, name: "United Kingdom" },
    canada: { code: 2124, name: "Canada" },
    australia: { code: 2036, name: "Australia" },
    "united arab emirates": { code: 2784, name: "United Arab Emirates" },
    uae: { code: 2784, name: "United Arab Emirates" },
    singapore: { code: 2702, name: "Singapore" }
};

function isConfigured() {
    return Boolean(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);
}

function resolveLocation(value) {
    const key = String(value || process.env.DATAFORSEO_LOCATION || "India").trim().toLowerCase();
    return LOCATIONS[key] || LOCATIONS.india;
}

// DataForSEO wants a bare domain: no protocol, no "www.", no path.
function toTarget(input) {
    let value = String(input || "").trim();
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, "");
    if (!host || !host.includes(".")) throw new Error("Enter a valid domain, for example example.com.");
    return host;
}

async function call(endpoint, task) {
    const auth = Buffer.from(`${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`).toString("base64");
    const response = await fetch(`${API_BASE}/v3/${endpoint}`, {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
        body: JSON.stringify([task]),
        signal: AbortSignal.timeout(60000)
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.status_code !== 20000) {
        throw new Error(body.status_message || `DataForSEO request failed (HTTP ${response.status}).`);
    }
    const t = body.tasks?.[0];
    if (!t || t.status_code !== 20000) throw new Error(t?.status_message || "DataForSEO returned no result.");
    return t.result?.[0] || null;
}

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = v => Math.round(num(v));

function positionBuckets(organic = {}) {
    return {
        top3: num(organic.pos_1) + num(organic.pos_2_3),
        top10: num(organic.pos_4_10),
        top20: num(organic.pos_11_20),
        top50: num(organic.pos_21_30) + num(organic.pos_31_40) + num(organic.pos_41_50),
        top100: num(organic.pos_51_60) + num(organic.pos_61_70) + num(organic.pos_71_80) + num(organic.pos_81_90) + num(organic.pos_91_100)
    };
}

function shapeOverview(result) {
    const metrics = result?.items?.[0]?.metrics;
    if (!metrics) return null;
    const organic = metrics.organic || {};
    const paid = metrics.paid || {};
    return {
        organicTraffic: round(organic.etv),
        organicKeywords: round(organic.count),
        organicTrafficCost: round(organic.estimated_paid_traffic_cost),
        paidTraffic: round(paid.etv),
        paidKeywords: round(paid.count),
        paidTrafficCost: round(paid.estimated_paid_traffic_cost),
        newKeywords: round(organic.is_new),
        lostKeywords: round(organic.is_lost),
        positions: positionBuckets(organic)
    };
}

function shapeKeywords(result, target) {
    return (result?.items || []).map(item => {
        const data = item.keyword_data || {};
        const serp = item.ranked_serp_element?.serp_item || {};
        let url = serp.url || "";
        if (!url && serp.relative_url) url = `https://${target}${serp.relative_url}`;
        return {
            keyword: data.keyword || "",
            position: num(serp.rank_group) || null,
            volume: round(data.keyword_info?.search_volume),
            traffic: round(serp.etv),
            cpc: num(data.keyword_info?.cpc),
            difficulty: data.keyword_properties?.keyword_difficulty ?? null,
            competition: data.keyword_info?.competition_level || null,
            intent: data.search_intent_info?.main_intent || null,
            url,
            type: serp.type || "organic",
            serpFeatures: data.serp_info?.serp_item_types || []
        };
    }).filter(row => row.keyword);
}

function shapeCompetitors(result, target) {
    return (result?.items || [])
        .filter(item => item.domain && item.domain.replace(/^www\./, "") !== target)
        .slice(0, 10)
        .map(item => ({
            domain: item.domain,
            commonKeywords: round(item.intersections),
            avgPosition: num(item.avg_position),
            traffic: round(item.full_domain_metrics?.organic?.etv ?? item.metrics?.organic?.etv)
        }));
}

function shapeBacklinks(result) {
    if (!result) return null;
    return {
        rank: round(result.rank),
        backlinks: round(result.backlinks),
        referringDomains: round(result.referring_domains),
        referringMainDomains: round(result.referring_main_domains),
        brokenBacklinks: round(result.broken_backlinks),
        spamScore: result.backlinks_spam_score ?? null
    };
}

function shapeHistory(result) {
    return (result?.items || [])
        .filter(item => item.year && item.month)
        .map(item => ({
            date: `${item.year}-${String(item.month).padStart(2, "0")}`,
            traffic: round(item.metrics?.organic?.etv),
            keywords: round(item.metrics?.organic?.count),
            paidTraffic: round(item.metrics?.paid?.etv)
        }))
        .sort((a, b) => a.date.localeCompare(b.date));
}

// ---------- Spending guard ----------
// Every uncached DataForSEO lookup costs money. On a public website anyone can run
// scans, so cap paid lookups per day (whole site) and per visitor IP.
const spend = { day: "", total: 0, byIp: new Map() };
function chargeLookup(ip) {
    const today = new Date().toISOString().slice(0, 10);
    if (spend.day !== today) { spend.day = today; spend.total = 0; spend.byIp.clear(); }
    const dailyLimit = Number(process.env.DATAFORSEO_DAILY_LIMIT) || 200;
    const perIpLimit = Number(process.env.DATAFORSEO_PER_IP_DAILY) || (process.env.PUBLIC_MODE === "true" ? 10 : 1000);
    const used = spend.byIp.get(ip) || 0;
    if (spend.total >= dailyLimit || used >= perIpLimit) {
        const error = new Error("Keyword data limit reached for today. Free website data is still shown.");
        error.limit = true;
        throw error;
    }
    spend.total++;
    spend.byIp.set(ip, used + 1);
}

async function getDomainOverview(input, locationInput, ip = "local") {
    const target = toTarget(input);
    const location = resolveLocation(locationInput);
    if (!isConfigured()) {
        return { configured: false, provider: "DataForSEO", target, location: location.name };
    }

    const cacheKey = `${target}|${location.code}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.data, cached: true };

    chargeLookup(ip);
    const base = { target, location_code: location.code, language_code: "en" };
    const twelveMonthsAgo = new Date();
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

    const jobs = {
        overview: call("dataforseo_labs/google/domain_rank_overview/live", base),
        keywords: call("dataforseo_labs/google/ranked_keywords/live", {
            ...base,
            limit: 100,
            item_types: ["organic", "featured_snippet", "local_pack"],
            order_by: ["ranked_serp_element.serp_item.etv,desc"]
        }),
        competitors: call("dataforseo_labs/google/competitors_domain/live", { ...base, limit: 11 }),
        history: call("dataforseo_labs/google/historical_rank_overview/live", {
            ...base,
            date_from: twelveMonthsAgo.toISOString().slice(0, 10)
        }),
        backlinks: call("backlinks/summary/live", { target, include_subdomains: true, rank_scale: "one_hundred" })
    };

    const names = Object.keys(jobs);
    const settled = await Promise.allSettled(Object.values(jobs));
    const raw = {};
    const errors = {};
    settled.forEach((s, i) => {
        if (s.status === "fulfilled") raw[names[i]] = s.value;
        else errors[names[i]] = s.reason?.message || "Request failed.";
    });

    // If every request failed (bad login, no balance), surface it as an error.
    if (Object.keys(errors).length === names.length) {
        const first = Object.values(errors)[0];
        throw new Error(`Domain data could not be loaded: ${first}`);
    }

    const data = {
        configured: true,
        provider: "DataForSEO",
        target,
        location: location.name,
        fetchedAt: new Date().toISOString(),
        overview: shapeOverview(raw.overview),
        keywords: shapeKeywords(raw.keywords, target),
        totalKeywords: round(raw.keywords?.total_count),
        competitors: shapeCompetitors(raw.competitors, target),
        history: shapeHistory(raw.history),
        backlinks: shapeBacklinks(raw.backlinks),
        errors
    };
    cache.set(cacheKey, { at: Date.now(), data });
    return data;
}

// ---------- Metrics for a list of keywords ----------
// Search volume, CPC, competition and keyword difficulty for any keywords (for example
// the phrases found by the crawl or Search Console queries), plus the website's
// current Google position for each one. Two DataForSEO Labs requests, a few cents.
const keywordCache = new Map();
const cleanKeyword = k => String(k || "").toLowerCase().replace(/[^\p{L}\p{N}\s'&.-]/gu, " ").replace(/\s+/g, " ").trim();

async function getKeywordMetrics(input, keywordsInput, locationInput, ip = "local") {
    const target = toTarget(input);
    const location = resolveLocation(locationInput);
    if (!isConfigured()) return { configured: false, provider: "DataForSEO", target, location: location.name, keywords: [] };
    const keywords = [...new Set((Array.isArray(keywordsInput) ? keywordsInput : []).map(cleanKeyword).filter(k => k.length >= 2 && k.length <= 80 && k.split(" ").length <= 8))].slice(0, 30);
    if (!keywords.length) return { configured: true, provider: "DataForSEO", target, location: location.name, keywords: [] };

    const cacheKey = `${target}|${location.code}|${[...keywords].sort().join(",")}`;
    const hit = keywordCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS * 2) return { ...hit.data, cached: true };
    chargeLookup(ip);

    const [overview, ranked] = await Promise.allSettled([
        call("dataforseo_labs/google/keyword_overview/live", { keywords, location_code: location.code, language_code: "en" }),
        call("dataforseo_labs/google/ranked_keywords/live", {
            target, location_code: location.code, language_code: "en", limit: 100,
            filters: [["keyword_data.keyword", "in", keywords]]
        })
    ]);
    if (overview.status === "rejected" && ranked.status === "rejected") throw new Error(`Keyword data could not be loaded: ${overview.reason?.message}`);

    const positions = new Map();
    if (ranked.status === "fulfilled") {
        for (const row of shapeKeywords(ranked.value, target)) {
            const key = cleanKeyword(row.keyword);
            const best = positions.get(key);
            if (row.position && (!best || row.position < best.position)) positions.set(key, { position: row.position, url: row.url });
        }
    }
    const info = new Map();
    if (overview.status === "fulfilled") {
        for (const item of overview.value?.items || []) {
            info.set(cleanKeyword(item.keyword), {
                volume: item.keyword_info?.search_volume ?? null,
                cpc: item.keyword_info?.cpc ?? null,
                competition: item.keyword_info?.competition_level || null,
                difficulty: item.keyword_properties?.keyword_difficulty ?? null,
                intent: item.search_intent_info?.main_intent || null
            });
        }
    }
    const data = {
        configured: true,
        provider: "DataForSEO",
        target,
        location: location.name,
        fetchedAt: new Date().toISOString(),
        // Position is null when the site isn't in Google's top 100 for that keyword.
        positionsChecked: ranked.status === "fulfilled",
        keywords: keywords.map(keyword => ({ keyword, ...(info.get(keyword) || { volume: null, cpc: null, competition: null, difficulty: null, intent: null }), position: positions.get(keyword)?.position ?? null, rankingUrl: positions.get(keyword)?.url || "" })),
        errors: {
            ...(overview.status === "rejected" ? { metrics: overview.reason?.message } : {}),
            ...(ranked.status === "rejected" ? { positions: ranked.reason?.message } : {})
        }
    };
    keywordCache.set(cacheKey, { at: Date.now(), data });
    if (keywordCache.size > 500) keywordCache.delete(keywordCache.keys().next().value);
    return data;
}

// ---------- Backlink list for a website ----------
// Summary + up to 1,000 live backlinks (strongest linking pages first) from the
// DataForSEO Backlinks API. Pay-as-you-go: about $0.024 per request + $0.000036 per row,
// so a full lookup costs a few US cents. Cached for 12 hours per website.
const backlinkCache = new Map();
const iso = v => (v ? String(v).slice(0, 10) : "");

async function getBacklinks(input, ip = "local") {
    const target = toTarget(input);
    if (!isConfigured()) return { configured: false, provider: "DataForSEO", target };
    const hit = backlinkCache.get(target);
    if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.data, cached: true };
    chargeLookup(ip);

    const limit = Math.min(1000, Number(process.env.BACKLINKS_LIMIT) || 1000);
    const [summary, list] = await Promise.allSettled([
        call("backlinks/summary/live", { target, include_subdomains: true, rank_scale: "one_hundred" }),
        call("backlinks/backlinks/live", {
            target, mode: "as_is", include_subdomains: true, rank_scale: "one_hundred",
            backlinks_status_type: "live", order_by: ["rank,desc"], limit
        })
    ]);
    if (list.status === "rejected") {
        const message = list.reason?.message || "Backlinks could not be loaded.";
        // Accounts that haven't switched on the Backlinks API get an access error.
        throw new Error(/access|denied|subscri|forbidden|40[13]/i.test(message)
            ? `DataForSEO refused the backlink request: ${message}. Make sure the Backlinks API is enabled in your DataForSEO account.`
            : message);
    }
    const s = summary.status === "fulfilled" ? summary.value || {} : {};
    const items = (list.value?.items || []).map(item => ({
        sourceUrl: item.url_from || "",
        sourceDomain: item.domain_from || "",
        sourceTitle: item.page_from_title || "",
        targetUrl: item.url_to || "",
        anchor: item.anchor || (item.item_type === "image" ? (item.alt ? `[image] ${item.alt}` : "[image]") : ""),
        type: item.item_type || "anchor",
        dofollow: item.dofollow !== false,
        attributes: Array.isArray(item.attributes) ? item.attributes : [],
        pageRank: item.page_from_rank ?? item.rank ?? null,
        domainRank: item.domain_from_rank ?? null,
        spamScore: item.backlink_spam_score ?? null,
        firstSeen: iso(item.first_seen),
        lastSeen: iso(item.last_seen),
        isNew: Boolean(item.is_new),
        isBroken: Boolean(item.is_broken),
        country: item.domain_from_country || ""
    })).filter(item => item.sourceUrl);

    const data = {
        configured: true,
        provider: "DataForSEO",
        target,
        fetchedAt: new Date().toISOString(),
        summary: {
            backlinks: s.backlinks ?? items.length,
            referringDomains: s.referring_domains ?? new Set(items.map(i => i.sourceDomain)).size,
            referringMainDomains: s.referring_main_domains ?? null,
            rank: s.rank ?? null,
            brokenBacklinks: s.broken_backlinks ?? null,
            spamScore: s.backlinks_spam_score ?? null,
            nofollowDomains: s.referring_domains_nofollow ?? null,
            firstSeen: iso(s.first_seen)
        },
        totalAvailable: list.value?.total_count ?? items.length,
        backlinks: items,
        ...(summary.status === "rejected" ? { warning: `Summary unavailable: ${summary.reason?.message}` } : {})
    };
    backlinkCache.set(target, { at: Date.now(), data });
    if (backlinkCache.size > 200) backlinkCache.delete(backlinkCache.keys().next().value);
    return data;
}

module.exports = { getDomainOverview, getKeywordMetrics, getBacklinks, isConfigured, toTarget, resolveLocation };
