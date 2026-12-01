// ======================================
// FREE SIGNALS FOR ANY WEBSITE
// ======================================
// Real, non-estimated data that works for websites the user does NOT own.
// Every source is free. Each one is optional and fails on its own without
// breaking the others.
//
//   PageSpeed Insights  -> Lighthouse scores + Google's real-user (CrUX) Core Web Vitals
//                          Key optional: PAGESPEED_API_KEY
//   CrUX History API    -> ~6 months of weekly real-user Core Web Vitals (trend chart)
//                          Needs CRUX_API_KEY (or PAGESPEED_API_KEY with the
//                          "Chrome UX Report API" enabled in the same Google Cloud project)
//   Open PageRank       -> free domain authority score (0-10) built from Common Crawl
//                          Needs OPEN_PAGERANK_API_KEY (free, from keywordseverywhere.com, Open Page Rank tab)
//   Tranco list         -> global popularity rank (top 1M sites), no key
//   Wayback Machine     -> date the domain was first archived (domain age), no key

const CACHE_MS = (Number(process.env.FREE_SIGNALS_CACHE_HOURS) || 12) * 3600 * 1000;
const cache = new Map();

function toUrl(input) {
    let value = String(input || "").trim();
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) throw new Error("Enter a valid domain, for example example.com.");
    return url;
}

async function getJson(url, options = {}, timeoutMs = 15000) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
        const error = new Error(body?.error?.message || `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
    }
    return body;
}

// ---------- PageSpeed Insights (Lighthouse + CrUX field data) ----------

const FIELD_METRICS = {
    lcp: "LARGEST_CONTENTFUL_PAINT_MS",
    inp: "INTERACTION_TO_NEXT_PAINT",
    cls: "CUMULATIVE_LAYOUT_SHIFT_SCORE",
    fcp: "FIRST_CONTENTFUL_PAINT_MS",
    ttfb: "EXPERIMENTAL_TIME_TO_FIRST_BYTE"
};

function readFieldData(experience) {
    const metrics = experience?.metrics;
    if (!metrics || !Object.keys(metrics).length) return null;
    const out = {};
    for (const [key, name] of Object.entries(FIELD_METRICS)) {
        const item = metrics[name];
        if (!item) continue;
        // PSI reports CLS multiplied by 100.
        const p75 = key === "cls" ? item.percentile / 100 : item.percentile;
        out[key] = { p75, category: item.category || null };
    }
    const core = ["lcp", "inp", "cls"].filter(key => out[key]);
    return {
        overall: experience.overall_category || null,
        metrics: out,
        // Google's "Core Web Vitals assessment": passes when LCP, INP and CLS are all good.
        passed: core.length === 3 ? core.every(key => out[key].category === "FAST") : null
    };
}

async function pageSpeed(url) {
    const params = new URLSearchParams({ url: url.href, strategy: "mobile" });
    ["performance", "seo", "accessibility", "best-practices"].forEach(c => params.append("category", c));
    if (process.env.PAGESPEED_API_KEY) params.set("key", process.env.PAGESPEED_API_KEY);
    const data = await getJson(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`, {}, 120000);
    const lh = data?.lighthouseResult;
    if (!lh) throw new Error("PageSpeed Insights returned no report.");
    const score = key => lh.categories?.[key]?.score == null ? null : Math.round(lh.categories[key].score * 100);
    const audit = id => lh.audits?.[id]?.displayValue || null;
    return {
        strategy: "mobile",
        scores: { performance: score("performance"), seo: score("seo"), accessibility: score("accessibility"), bestPractices: score("best-practices") },
        lab: { lcp: audit("largest-contentful-paint"), cls: audit("cumulative-layout-shift"), tbt: audit("total-blocking-time"), fcp: audit("first-contentful-paint") },
        // Prefer origin-level field data (whole site); fall back to this URL.
        field: readFieldData(data.originLoadingExperience) || readFieldData(data.loadingExperience),
        fieldScope: readFieldData(data.originLoadingExperience) ? "origin" : readFieldData(data.loadingExperience) ? "url" : null
    };
}

// ---------- CrUX History API (weekly real-user trend) ----------

const isoDate = d => d ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : "";
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

async function cruxHistory(url) {
    const key = process.env.CRUX_API_KEY || process.env.PAGESPEED_API_KEY;
    if (!key) { const e = new Error("Add CRUX_API_KEY to backend/.env to show the real-user trend."); e.skipped = true; throw e; }
    const metrics = ["largest_contentful_paint", "interaction_to_next_paint", "cumulative_layout_shift"];
    // CrUX stores data per exact origin, so try the entered host first, then with/without "www.".
    const host = url.hostname.toLowerCase();
    const alternate = host.startsWith("www.") ? host.slice(4) : `www.${host}`;
    let lastError;
    for (const h of [host, alternate]) {
        try {
            const body = await getJson(`https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord?key=${encodeURIComponent(key)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ origin: `https://${h}`, metrics })
            });
            const record = body?.record;
            const periods = record?.collectionPeriods || [];
            const series = name => record?.metrics?.[name] || {};
            const p75 = name => series(name).percentilesTimeseries?.p75s || [];
            const goodShare = name => series(name).histogramTimeseries?.[0]?.densities || [];
            const weeks = periods.map((period, i) => ({
                date: isoDate(period.lastDate),
                lcp: num(p75("largest_contentful_paint")[i]),
                inp: num(p75("interaction_to_next_paint")[i]),
                cls: num(p75("cumulative_layout_shift")[i]),
                lcpGood: num(goodShare("largest_contentful_paint")[i])
            })).filter(w => w.lcp != null || w.inp != null || w.cls != null);
            if (!weeks.length) throw new Error("No weekly data for this origin.");
            return { origin: `https://${h}`, weeks };
        } catch (error) {
            lastError = error;
            if (error.status !== 404 && !/No weekly data/.test(error.message)) break;
        }
    }
    if (lastError?.status === 404) throw new Error("Not enough Chrome users visit this site for Google to publish real-user data.");
    throw lastError;
}

// ---------- Open PageRank (free domain authority) ----------

// Open PageRank moved to Keywords Everywhere in 2026. Old DomCop / openpagerank.com keys
// return HTTP 401: create a new key on the Open Page Rank tab of your Keywords Everywhere
// account. Free keys only work from the ONE IPv4 address set on that account page (other
// addresses get HTTP 403), so set it to your server's public IP before deploying.
const OPR_HOST = "https://openpagerank.keywordseverywhere.com";

function oprError(error) {
    if (error.status === 401) return new Error("Open PageRank key rejected. Old DomCop keys stopped working: create a new key at keywordseverywhere.com (Open Page Rank tab).");
    if (error.status === 403) return new Error("Open PageRank refused this server's IP address. Free keys work from one IPv4 address: set your server's IP on your Keywords Everywhere account page.");
    if (error.status === 429) return new Error("Open PageRank rate limit reached. Try again later.");
    return error;
}

// Accept a plain number, a numeric string or an object like { decimal, integer } / { value }.
const oprScore = value => value && typeof value === "object" ? num(value.decimal ?? value.value ?? value.score ?? value.integer) : num(value);

async function openPageRank(domain) {
    const key = String(process.env.OPEN_PAGERANK_API_KEY || "").trim();
    if (!key) { const e = new Error("Add a free OPEN_PAGERANK_API_KEY to backend/.env to show domain authority."); e.skipped = true; throw e; }

    // Current endpoint.
    try {
        const body = await getJson(`${OPR_HOST}/v1/domains/bulk`, {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ domains: [domain], include_history: false })
        });
        const row = (body?.results || []).find(r => String(r.domain || "").toLowerCase().replace(/^www\./, "") === domain) || body?.results?.[0];
        if (row) {
            if (row.found === false) return { score: null, rank: null, found: false };
            const score = oprScore(row.open_page_rank);
            if (score != null) return { score, rank: num(row.rank), referringDomains: num(row.referring_domains), found: true };
        }
    } catch (error) {
        if ([401, 403, 429].includes(error.status)) throw oprError(error);
        // Any other problem: try the legacy (DomCop-compatible) endpoint below.
    }

    // Legacy endpoint, still served on the new host.
    try {
        const body = await getJson(`${OPR_HOST}/api/v1.0/getPageRank?domains%5B%5D=${encodeURIComponent(domain)}`, { headers: { "API-OPR": key } });
        const row = body?.response?.[0];
        if (!row) throw new Error("Open PageRank returned no result.");
        if (Number(row.status_code) !== 200) return { score: null, rank: null, found: false };
        return { score: num(row.page_rank_decimal), rank: num(row.rank), found: true };
    } catch (error) {
        throw oprError(error);
    }
}

// ---------- Tranco (global popularity rank) ----------

async function tranco(domain) {
    const body = await getJson(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(domain)}`);
    const ranks = (body?.ranks || []).map(r => ({ date: String(r.date || ""), rank: num(r.rank) })).filter(r => r.rank).sort((a, b) => a.date.localeCompare(b.date));
    if (!ranks.length) return { rank: null, history: [], note: "Not in the top 1 million websites." };
    return { rank: ranks.at(-1).rank, date: ranks.at(-1).date, history: ranks };
}

// ---------- Wayback Machine (domain age) ----------

async function wayback(domain) {
    const body = await getJson(`https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&output=json&limit=1&fl=timestamp`, {}, 20000);
    const ts = body?.[1]?.[0];
    if (!ts) return { firstSeen: null };
    const firstSeen = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
    const years = (Date.now() - new Date(firstSeen).getTime()) / (365.25 * 86400000);
    return { firstSeen, ageYears: Math.max(0, Math.floor(years)) };
}

// ---------- Combined ----------

async function getFreeSignals(input) {
    const url = toUrl(input);
    const domain = url.hostname.toLowerCase().replace(/^www\./, "");
    const cached = cache.get(domain);
    if (cached && Date.now() - cached.at < CACHE_MS) return { ...cached.data, cached: true };

    const jobs = { pageSpeed: pageSpeed(url), cruxHistory: cruxHistory(url), openPageRank: openPageRank(domain), tranco: tranco(domain), wayback: wayback(domain) };
    const names = Object.keys(jobs);
    const settled = await Promise.allSettled(Object.values(jobs));
    const data = { domain, fetchedAt: new Date().toISOString(), errors: {}, skipped: {} };
    settled.forEach((result, i) => {
        const name = names[i];
        if (result.status === "fulfilled") data[name] = result.value;
        else {
            data[name] = null;
            (result.reason?.skipped ? data.skipped : data.errors)[name] = result.reason?.message || "Unavailable";
        }
    });
    // Errors (a wrong key, a timeout) are never cached, so the next scan retries them.
    if (data.pageSpeed && !Object.keys(data.errors).length) cache.set(domain, { at: Date.now(), data });
    return { ...data, cached: false };
}

module.exports = { getFreeSignals };
