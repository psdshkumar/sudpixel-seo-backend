
// SudPixel SEO Tools - Clean Backend
// API: GET /api/health
// API: POST /api/seo-audit

// Always load backend/.env, whichever folder the server is started from.
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
// Startup check (names only, never the values) so a missing key is easy to spot.
for (const [name, purpose] of [["OPEN_PAGERANK_API_KEY", "Domain Authority"], ["CRUX_API_KEY", "real-user trend"], ["PAGESPEED_API_KEY", "PageSpeed"], ["BREVO_API_KEY", "report emails"]]) {
    console.log(`${process.env[name] && String(process.env[name]).trim() ? "OK     " : "MISSING"} ${name} (${purpose})`);
}
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const cheerio = require("cheerio");
const dns = require("node:dns").promises;
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const app = express();

const PORT = Number(process.env.PORT) || 5000;
const DEFAULT_PAGE_LIMIT = 100;
// 30 = quick competitor check. PUBLIC_MODE=true (public marketing site) blocks the big crawls.
const ALLOWED_PAGE_LIMITS = process.env.PUBLIC_MODE === "true" ? [30, 100] : [30, 100, 500, 1000];
const MAX_LINKS = 5000;
const REQUEST_TIMEOUT = 10000;
const CRAWL_CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY) || 5;
const USER_AGENT = "SudPixelSEOAnalyzer/3.0";

// Behind Nginx or another proxy, set TRUST_PROXY=1 so rate limits see the visitor's real IP.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
// Public site: browsers may only call the API from your own website(s) (see guard.js).
const PUBLIC_SITE = process.env.PUBLIC_MODE === "true";
const CORS_ORIGINS = String(process.env.ALLOWED_ORIGINS || "https://sudpixel.in,https://www.sudpixel.in").split(",").map(s => s.trim().replace(/\/+$/, "")).filter(Boolean);
app.use(PUBLIC_SITE ? cors({ origin: CORS_ORIGINS }) : cors());
app.disable("x-powered-by");
// Allow-list, per-visitor limits and scan queue for the public site (see guard.js).
require("./guard").register(app);
// Small JSON bodies everywhere, except /api/leads, which carries the PDF report (see leads.js).
const smallJson = express.json({ limit: "20kb" });
app.use((req, res, next) => (req.path === "/api/leads" ? next() : smallJson(req, res, next)));

// ======================================
// PUBLIC IP VALIDATION
// ======================================

function isPrivateIp(address) {
    const version = net.isIP(address);

    if (version === 4) {
        const p = address.split(".").map(Number);

        return (
            p[0] === 0 ||
            p[0] === 10 ||
            p[0] === 127 ||
            p[0] >= 224 ||
            (p[0] === 169 && p[1] === 254) ||
            (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
            (p[0] === 192 && p[1] === 168) ||
            (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
        );
    }

    if (version === 6) {
        const ip = address.toLowerCase();

        return (
            ip === "::" ||
            ip === "::1" ||
            ip.startsWith("fc") ||
            ip.startsWith("fd") ||
            ip.startsWith("fe80") ||
            ip.startsWith("ff") ||
            ip.startsWith("::ffff:")
        );
    }

    return true;
}

async function validatePublicUrl(value) {
    let url;
    // Accept "example.com" or "www.example.com" as well as full links: add https:// when missing.
    let text = String(value ?? "").trim();
    if (text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text.replace(/^\/+/, "")}`;

    try {
        url = new URL(text);
    } catch {
        throw new Error("Please enter a valid website URL.");
    }

    if (!["http:", "https:"].includes(url.protocol)) {
        throw new Error("Only HTTP and HTTPS URLs are supported.");
    }

    if (url.username || url.password) {
        throw new Error("URLs containing usernames or passwords are not allowed.");
    }

    const host = url.hostname.toLowerCase();

    if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
    ) {
        throw new Error("Local or private websites cannot be analyzed.");
    }

    if (net.isIP(host)) {
        if (isPrivateIp(host)) {
            throw new Error("Private IP addresses are not allowed.");
        }

        return url;
    }

    let records;

    try {
        records = await dns.lookup(host, {
            all: true,
            verbatim: true
        });
    } catch {
        throw new Error("Unable to resolve this website address.");
    }

    if (
        !records.length ||
        records.some(record => isPrivateIp(record.address))
    ) {
        throw new Error("This website resolves to a private or restricted IP address.");
    }

    return url;
}

// ======================================
// HTTP REQUEST WITH REDIRECT HANDLING
// ======================================

async function requestFollowingRedirects(
    startUrl,
    options = {},
    maxRedirects = 5
) {
    let currentUrl = startUrl;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        await validatePublicUrl(currentUrl);

        let response;

        try {
            response = await axios({
                url: currentUrl,
                method: options.method || "get",
                timeout: options.timeout || REQUEST_TIMEOUT,
                maxRedirects: 0,
                responseType: options.responseType || "text",
                transformResponse:
                    options.transformResponse || [data => data],
                maxContentLength: options.maxContentLength || 2 * 1024 * 1024,
                maxBodyLength: options.maxBodyLength || 2 * 1024 * 1024,
                validateStatus: () => true,
                headers: {
                    "User-Agent": USER_AGENT,
                    Accept: options.accept || "text/html,application/xhtml+xml,*/*"
                }
            });
        } catch (error) {
            return {
                ok: false,
                status: 0,
                url: currentUrl,
                data: "",
                error: error.code || error.message
            };
        }

        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.location;

            if (!location || hop === maxRedirects) {
                return {
                    ok: false,
                    status: response.status,
                    url: currentUrl,
                    data: ""
                };
            }

            currentUrl = new URL(location, currentUrl).href;
            continue;
        }

        return {
            ok: response.status >= 200 && response.status < 300,
            status: response.status,
            url: currentUrl,
            data: response.data,
            headers: response.headers
        };
    }

    return {
        ok: false,
        status: 0,
        url: currentUrl,
        data: ""
    };
}

// ======================================
// URL HELPERS
// ======================================

function cleanUrl(value) {
    const url = new URL(value);

    // Fragments do not identify a different HTML page.
    url.hash = "";

    // Normalise host casing and default ports.
    url.hostname = url.hostname.toLowerCase();
    if (
        (url.protocol === "https:" && url.port === "443") ||
        (url.protocol === "http:" && url.port === "80")
    ) {
        url.port = "";
    }

    // Treat /about and /about/ as the same crawl target, while preserving
    // the root path and query string (query parameters may identify content).
    if (url.pathname.length > 1) {
        url.pathname = url.pathname.replace(/\/+$/, "");
    }

    return url.href;
}

function isHtmlUrl(value) {
    return !/\.(jpg|jpeg|png|gif|webp|svg|ico|pdf|zip|rar|mp4|mp3|css|js|json|xml|woff2?|ttf|eot)$/i
        .test(new URL(value).pathname);
}

// ======================================
// PAGE SEO INSPECTION
// ======================================

function isDecorativeImage(img, $) {
    const role = String(img.attr("role") || "").toLowerCase();
    const ariaHidden = String(img.attr("aria-hidden") || "").toLowerCase();
    const parent = img.parent();
    const parentRole = String(parent.attr("role") || "").toLowerCase();
    const parentHidden = String(parent.attr("aria-hidden") || "").toLowerCase();
    const identity = [img.attr("class"), img.attr("id"), img.attr("data-purpose")]
        .filter(Boolean).join(" ").toLowerCase();

    // Conservative classification: only explicit markup signals count as decorative.
    return role === "presentation" || role === "none" ||
        ariaHidden === "true" || parentRole === "presentation" ||
        parentHidden === "true" ||
        /(^|[\s_-])(decorative|spacer|separator|background-only)([\s_-]|$)/i.test(identity);
}

function getTitleRecommendation(title) {
    const length = title.length;
    if (!title) {
        return {
            status: "missing",
            recommendation: "Add a unique, descriptive page title (a practical target is about 30–60 characters)."
        };
    }
    if (length < 30) {
        return {
            status: "too_short",
            recommendation: `Title is ${length} characters. Make it more descriptive; aim for approximately 30–60 characters.`
        };
    }
    if (length > 60) {
        return {
            status: "too_long",
            recommendation: `Title is ${length} characters. Shorten it to the most important topic and brand wording; aim for approximately 30–60 characters.`
        };
    }
    return {
        status: "good",
        recommendation: "Title length is within the suggested 30–60 character range. Keep it unique and relevant to this page."
    };
}

function inspectPage($, pageUrl) {
    const title = $("title").first().text().trim();
    const titleRecommendation = getTitleRecommendation(title);
    const description = ($('meta[name="description"]').attr("content") || "").trim();
    const h1 = $("h1").map((i, el) => $(el).text().trim()).get().filter(Boolean);

    const images = $("img").map((i, el) => {
        const img = $(el);
        const raw = img.attr("src") || img.attr("data-src") || img.attr("data-lazy-src") || "";
        let imageUrl = raw;
        try {
            if (raw && !/^(data:|blob:)/i.test(raw)) imageUrl = new URL(raw, pageUrl).href;
        } catch { }
        const alt = (img.attr("alt") || "").trim();
        const decorative = isDecorativeImage(img, $);
        return {
            imageUrl,
            src: imageUrl,
            alt,
            title: img.attr("title") || "",
            decorative,
            informative: !decorative,
            hasAlt: alt.length > 0
        };
    }).get();

    const missingAltImages = images
        .filter(img => !img.decorative && !img.hasAlt)
        .map((img, index) => ({
            imageUrl: img.imageUrl || `URL unavailable (${pageUrl} image ${index + 1})`,
            src: img.src,
            alt: img.alt,
            title: img.title,
            decorative: false,
            sourcePage: pageUrl,
            recommendation: "Add meaningful ALT text describing the image's purpose or content."
        }));

    const canonicalRaw = $('link[rel="canonical"]').first().attr("href") || "";
    let canonical = canonicalRaw;
    try { if (canonicalRaw) canonical = new URL(canonicalRaw, pageUrl).href; } catch { }

    const viewport = $('meta[name="viewport"]').attr("content") || "";
    const robots = $('meta[name="robots"]').attr("content") || "";
    const ogTitle = $('meta[property="og:title"]').attr("content") || "";
    const ogDescription = $('meta[property="og:description"]').attr("content") || "";
    const language = $("html").attr("lang") || "";
    const structuredDataTypes = [];
    let jsonLdDate = "";
    $('script[type="application/ld+json"]').each((i, el) => {
        try {
            const parsed = JSON.parse($(el).contents().text());
            const items = Array.isArray(parsed) ? parsed : (parsed["@graph"] || [parsed]);
            for (const item of items) {
                if (item && !jsonLdDate && (item.datePublished || item.dateCreated)) jsonLdDate = String(item.datePublished || item.dateCreated);
                const type = item && item["@type"];
                if (type) structuredDataTypes.push(...(Array.isArray(type) ? type : [type]).map(String));
            }
        } catch { structuredDataTypes.push("Invalid JSON-LD"); }
    });
    $("[itemscope][itemtype]").each((i, el) => {
        const type = String($(el).attr("itemtype") || "").split("/").pop();
        if (type) structuredDataTypes.push(type);
    });
    // Visible word count (scripts, styles and navigation chrome removed) for thin-content checks.
    const bodyClone = $("body").clone();
    bodyClone.find("script,style,noscript,svg,template,iframe").remove();
    const bodyText = bodyClone.find("*").addBack().contents().filter((i, node) => node.type === "text").map((i, node) => node.data).get().join(" ").replace(/\s+/g, " ").trim();
    const wordCount = bodyText ? bodyText.split(" ").filter(word => /[\p{L}\p{N}]/u.test(word)).length : 0;

    // Publish date, if the page declares one, for the content-age summary.
    const rawDate = $('meta[property="article:published_time"]').attr("content")
        || $('meta[name="date"]').attr("content")
        || jsonLdDate
        || $("time[datetime]").first().attr("datetime")
        || "";
    const parsedDate = rawDate ? new Date(rawDate) : null;
    const publishedDate = parsedDate && !Number.isNaN(parsedDate.getTime()) && parsedDate.getFullYear() > 1990 && parsedDate <= new Date(Date.now() + 86400000)
        ? parsedDate.toISOString().slice(0, 10)
        : "";
    const h2Texts = $("h2").map((i, el) => $(el).text().replace(/\s+/g, " ").trim()).get().filter(Boolean).slice(0, 15);

    const findings = [];

    if (!title) findings.push("Page title missing");
    else if (titleRecommendation.status !== "good") findings.push(titleRecommendation.recommendation);
    if (!description) findings.push("Meta description missing");
    if (h1.length !== 1) findings.push(`${h1.length} H1 headings found`);
    if (!canonical) findings.push("Canonical tag missing");
    if (!viewport) findings.push("Mobile viewport tag missing");
    if (/\bnoindex\b/i.test(robots)) findings.push("Robots meta contains noindex");
    if (!ogTitle) findings.push("Open Graph title missing");
    if (!ogDescription) findings.push("Open Graph description missing");
    if (!language) findings.push("HTML lang attribute missing");
    if (missingAltImages.length) findings.push(`${missingAltImages.length} informative image(s) missing ALT text`);

    return {
        url: pageUrl,
        title,
        titleLength: title.length,
        titleStatus: titleRecommendation.status,
        titleRecommendation: titleRecommendation.recommendation,
        description,
        descriptionLength: description.length,
        h1,
        h1Count: h1.length,
        h2Count: $("h2").length,
        h2Texts,
        h3Count: $("h3").length,
        wordCount,
        publishedDate,
        totalImages: images.length,
        imageUrls: [...new Set(images.map(img => img.imageUrl).filter(url => url && !/^(data:|blob:)/i.test(url)).map(url => { try { return cleanUrl(url); } catch { return url; } }))],
        decorativeImages: images.filter(img => img.decorative).length,
        informativeImages: images.filter(img => img.informative).length,
        missingAlt: missingAltImages.length,
        missingAltImages,
        canonical,
        viewport,
        robots,
        ogTitle,
        ogDescription,
        language,
        structuredDataTypes: [...new Set(structuredDataTypes)].slice(0, 20),
        hasStructuredData: structuredDataTypes.some(type => type !== "Invalid JSON-LD"),
        failedChecks: [],
        findings,
        internalLinks: 0,
        externalLinks: 0
    };
}

// ======================================
// ROBOTS.TXT AND SITEMAP
// ======================================

// robots.txt and sitemap files are requested by both sitemap discovery and the
// technical checks during one audit. A short-lived cache avoids fetching them twice.
const technicalFileCache = new Map();
const TECHNICAL_FILE_CACHE_MS = 60 * 1000;

function fetchTechnicalFile(url) {
    const cached = technicalFileCache.get(url);
    if (cached && Date.now() - cached.at < TECHNICAL_FILE_CACHE_MS) return cached.promise;

    const promise = fetchTechnicalFileUncached(url);
    technicalFileCache.set(url, { at: Date.now(), promise });
    if (technicalFileCache.size > 500) {
        const cutoff = Date.now() - TECHNICAL_FILE_CACHE_MS;
        for (const [key, entry] of technicalFileCache) {
            if (entry.at < cutoff) technicalFileCache.delete(key);
        }
    }
    return promise;
}

async function fetchTechnicalFileUncached(url) {
    const result = await requestFollowingRedirects(url, {
        accept: "text/plain,application/xml,text/xml,*/*",
        maxContentLength: 1024 * 1024
    });

    return {
        found: result.ok,
        url: result.url,
        status: result.status,
        error: result.error || "",
        body: typeof result.data === "string" ? result.data : ""
    };
}

async function inspectRobotsAndSitemap(origin) {
    const robots = await fetchTechnicalFile(
        new URL("/robots.txt", origin).href
    );

    const candidates = (robots.body || "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => /^sitemap\s*:/i.test(line))
        .map(line => line.replace(/^sitemap\s*:/i, "").trim())
        .filter(Boolean)
        .map(value => {
            try {
                return new URL(value, origin).href;
            } catch {
                return null;
            }
        })
        .filter(Boolean);

    candidates.push(
        new URL("/sitemap.xml", origin).href,
        new URL("/sitemap_index.xml", origin).href
    );

    let sitemap = {
        found: false,
        url: "",
        status: 0
    };

    for (const candidate of [...new Set(candidates)].slice(0, 8)) {
        const result = await fetchTechnicalFile(candidate);

        const validXml =
            typeof result.body === "string" &&
            /<(urlset|sitemapindex)\b/i.test(result.body);

        if (result.found && validXml) {
            sitemap = {
                found: true,
                url: result.url,
                status: result.status
            };

            break;
        }
    }

    return {
        robots: {
            found: robots.found,
            url: robots.url,
            status: robots.status,
            error: robots.error
        },
        sitemap
    };
}

// ======================================
// SITEMAP URL DISCOVERY
// ======================================

async function discoverSitemapPageUrls(origin, host, limit) {
    const sitemapCandidates = new Set([
        new URL("/sitemap.xml", origin).href,
        new URL("/sitemap_index.xml", origin).href
    ]);

    const robots = await fetchTechnicalFile(new URL("/robots.txt", origin).href);
    (robots.body || "").split(/\r?\n/).forEach(line => {
        const match = line.trim().match(/^sitemap\s*:\s*(.+)$/i);
        if (match) {
            try { sitemapCandidates.add(new URL(match[1].trim(), origin).href); } catch { }
        }
    });

    const pageUrls = new Set();
    const visitedSitemaps = new Set();
    const queue = [...sitemapCandidates];

    while (queue.length && visitedSitemaps.size < 20 && pageUrls.size < limit * 5) {
        const sitemapUrl = queue.shift();
        if (visitedSitemaps.has(sitemapUrl)) continue;
        visitedSitemaps.add(sitemapUrl);

        let parsed;
        try {
            const sitemap = new URL(sitemapUrl);
            if (!["http:", "https:"].includes(sitemap.protocol) || sitemap.hostname.toLowerCase() !== host) continue;
            const fetched = await fetchTechnicalFile(sitemap.href);
            if (!fetched.found || !fetched.body) continue;
            parsed = cheerio.load(fetched.body, { xmlMode: true });
        } catch {
            continue;
        }

        parsed("sitemapindex > sitemap > loc").each((_, el) => {
            const loc = parsed(el).text().trim();
            try {
                const child = new URL(loc, sitemapUrl);
                if (child.hostname.toLowerCase() === host && !visitedSitemaps.has(child.href)) queue.push(child.href);
            } catch { }
        });

        parsed("urlset > url > loc").each((_, el) => {
            const loc = parsed(el).text().trim();
            try {
                const page = new URL(loc, origin);
                if (["http:", "https:"].includes(page.protocol) && page.hostname.toLowerCase() === host && isHtmlUrl(page.href)) {
                    pageUrls.add(cleanUrl(page.href));
                }
            } catch { }
        });
    }

    return [...pageUrls].slice(0, limit * 5);
}

// ======================================
// INTERNAL LINK CHECKING
// ======================================

async function checkLink(url, sourceUrl) {
    let result = await requestFollowingRedirects(url, {
        method: "head",
        timeout: 8000,
        maxContentLength: 65536
    });

    if ([403, 405, 501].includes(result.status)) {
        result = await requestFollowingRedirects(url, {
            method: "get",
            timeout: 8000,
            maxContentLength: 65536
        });
    }

    for (
        let retry = 0;
        retry < 2 &&
        ([408, 429].includes(result.status) || result.status >= 500);
        retry++
    ) {
        await new Promise(resolve =>
            setTimeout(resolve, 300 * (retry + 1))
        );

        result = await requestFollowingRedirects(url, {
            method: "get",
            timeout: 8000,
            maxContentLength: 65536
        });
    }

    const broken = result.status === 404 || result.status === 410;

    const temporaryError =
        [408, 429].includes(result.status) || result.status >= 500;

    // Any conclusive HTTP response verifies that the server was reached.
    // 404/410 are verified responses and are separately classified as broken.
    // Timeouts, rate limits and 5xx responses remain unverified/temporary.
    const verified =
        (result.status >= 200 && result.status < 400) ||
        (result.status >= 400 && result.status < 500 && ![408, 429].includes(result.status));

    return {
        url,
        sourceUrl,
        status: result.status,
        broken,
        temporaryError,
        verified,
        reason: result.error ||
            (temporaryError
                ? "Temporary server error; not counted as a confirmed broken link."
                : "")
    };
}

// ======================================
// MULTI-PAGE WEBSITE CRAWLER
// ======================================

async function crawlWebsite(startUrl, pageLimit = DEFAULT_PAGE_LIMIT) {
    const start = new URL(startUrl);
    const host = start.hostname.toLowerCase();

    const sitemapUrls = await discoverSitemapPageUrls(start.origin, host, pageLimit);
    const initialUrls = [cleanUrl(startUrl), ...sitemapUrls];
    const queue = [...new Set(initialUrls)].slice(0, pageLimit * 5);
    const queued = new Set(queue);
    const crawled = new Set();
    // Track final response URLs separately from requested queue URLs.
    // A requested URL is marked crawled before fetching, so using `crawled`
    // to detect duplicate final URLs would incorrectly skip every page.
    const auditedUrls = new Set();

    const pageAudits = [];
    const pageErrors = [];
    const redirects = [];
    const linkSources = new Map();
    const inlinkSources = new Map();

    // Pages are fetched by a small pool of concurrent workers instead of one at
    // a time. Each page keeps the order in which it was dequeued so reports stay
    // stable (the start page is always Page 1).
    let dequeueCounter = 0;
    let inFlight = 0;

    async function processPage(current, order) {
        const fetched = await requestFollowingRedirects(current);

        if (
            !fetched.ok ||
            typeof fetched.data !== "string" ||
            !String(fetched.headers?.["content-type"] || "")
                .toLowerCase().includes("html")
        ) {
            pageErrors.push({
                url: fetched.url || current,
                status: fetched.status,
                reason: fetched.error || "Page could not be fetched as HTML"
            });

            return;
        }

        const pageUrl = cleanUrl(fetched.url || current);
        const redirectedFrom = pageUrl !== cleanUrl(current) ? current : "";
        if (redirectedFrom) redirects.push({ from: redirectedFrom, to: pageUrl });

        // Redirects can lead multiple discovered URLs to the same final page.
        // Use a separate set: `crawled` already contains the requested URL.
        if (auditedUrls.has(pageUrl)) {
            return;
        }
        if (pageAudits.length >= pageLimit) return;
        auditedUrls.add(pageUrl);
        crawled.add(pageUrl);

        const $ = cheerio.load(fetched.data);

        const audit = inspectPage($, pageUrl);
        audit.crawlOrder = order;
        if (redirectedFrom) {
            audit.redirected = true;
            audit.redirectedFrom = redirectedFrom;
        }
        const pageImageUrls = new Set();
        $("img").each((index, element) => {
            const img = $(element);
            const raw = img.attr("src") || img.attr("data-src") || img.attr("data-lazy-src") || "";
            if (raw && !/^(data:|blob:)/i.test(raw)) {
                try { pageImageUrls.add(cleanUrl(new URL(raw, pageUrl).href)); } catch { }
            }
        });
        audit.uniqueImageCount = pageImageUrls.size;

        pageAudits.push(audit);

        $("a[href]").each((index, element) => {
            const raw = ($(element).attr("href") || "").trim();

            if (
                !raw ||
                /^(mailto:|tel:|javascript:|data:|blob:)/i.test(raw)
            ) {
                return;
            }

            try {
                const target = new URL(raw, pageUrl);

                if (!["http:", "https:"].includes(target.protocol)) {
                    return;
                }

                if (target.hostname.toLowerCase() === host) {
                    const normalized = cleanUrl(target.href);

                    audit.internalLinks++;

                    // Count how many different pages link to each URL: a free,
                    // crawl-based signal of which pages the site treats as important.
                    if (normalized !== pageUrl) {
                        if (!inlinkSources.has(normalized)) inlinkSources.set(normalized, new Set());
                        inlinkSources.get(normalized).add(pageUrl);
                    }

                    if (!linkSources.has(normalized) && linkSources.size < MAX_LINKS) {
                        linkSources.set(normalized, pageUrl);
                    }

                    if (
                        isHtmlUrl(normalized) &&
                        !queued.has(normalized) &&
                        !crawled.has(normalized) &&
                        queued.size < pageLimit * 10
                    ) {
                        queued.add(normalized);
                        queue.push(normalized);
                    }
                } else {
                    audit.externalLinks++;
                }
            } catch { }
        });
    }

    await new Promise(resolve => {
        const pump = () => {
            while (
                inFlight < CRAWL_CONCURRENCY &&
                queue.length &&
                pageAudits.length + inFlight < pageLimit
            ) {
                const current = queue.shift();
                if (crawled.has(current)) continue;
                crawled.add(current);
                inFlight++;
                processPage(current, dequeueCounter++)
                    .catch(error => {
                        pageErrors.push({ url: current, status: 0, reason: error.message || "Page could not be processed" });
                    })
                    .finally(() => {
                        inFlight--;
                        pump();
                    });
            }
            if (inFlight === 0) resolve();
        };
        pump();
    });

    pageAudits.sort((a, b) => a.crawlOrder - b.crawlOrder);
    for (const audit of pageAudits) {
        const sources = new Set(inlinkSources.get(audit.url) || []);
        if (audit.redirectedFrom) for (const source of inlinkSources.get(cleanUrl(audit.redirectedFrom)) || []) sources.add(source);
        sources.delete(audit.url);
        audit.inlinks = sources.size;
    }

    const entries = [...linkSources.entries()].slice(0, MAX_LINKS);
    const results = [];

    let cursor = 0;

    async function worker() {
        while (cursor < entries.length) {
            const index = cursor++;
            results[index] = await checkLink(
                entries[index][0],
                entries[index][1]
            );
        }
    }

    await Promise.all(
        Array.from(
            { length: Math.min(5, entries.length) },
            () => worker()
        )
    );

    const broken = results.filter(item => item.broken);
    const unverifiedLinks = results.filter(item => !item.verified);

    const temporaryErrors =
        results.filter(item => item.temporaryError);

    // Keep page-level counts, but de-duplicate the overall issue list by image URL.
    const uniqueMissingAltMap = new Map();
    for (const page of pageAudits) {
        for (const image of page.missingAltImages) {
            const key = image.src && !/^URL unavailable/.test(image.src)
                ? cleanUrl(image.src)
                : `${image.sourcePage}::${image.imageUrl}`;
            if (!uniqueMissingAltMap.has(key)) {
                uniqueMissingAltMap.set(key, { ...image, sourcePages: [image.sourcePage] });
            } else {
                const existing = uniqueMissingAltMap.get(key);
                if (!existing.sourcePages.includes(image.sourcePage)) existing.sourcePages.push(image.sourcePage);
            }
        }
    }
    const uniqueMissingAltImages = [...uniqueMissingAltMap.values()];
    const totalImageOccurrences = pageAudits.reduce((sum, page) => sum + page.totalImages, 0);
    const uniqueImageMap = new Set();
    for (const page of pageAudits) {
        for (const imageUrl of (page.imageUrls || [])) uniqueImageMap.add(imageUrl);
    }

    return {
        pagesCrawled: pageAudits.length,
        pageLimit,
        pagesDiscovered: queued.size,
        eligibleFound: linkSources.size,
        checked: results.length,
        // Every checked destination is either verified or unverified.
        // Confirmed broken links are a subset of verified responses.
        countCheckPassed: results.length ===
            results.filter(item => item.verified).length +
            results.filter(item => !item.verified).length,
        brokenCount: broken.length,
        broken,
        unverifiedLinks,
        temporaryErrors,
        temporaryErrorCount: temporaryErrors.length,
        verifiedCount: results.filter(item => item.verified).length,
        unverifiedCount: results.filter(item => !item.verified).length,
        pagesWithErrors: pageErrors.length,
        brokenPageCount: pageErrors.filter(item => item.status >= 400 || item.status === 0).length,
        pageErrors: pageErrors.slice(0, 200),
        redirectCount: redirects.length,
        redirects: redirects.slice(0, 200),
        pageAudits,
        totalImages: totalImageOccurrences,
        uniqueImages: uniqueImageMap.size,
        decorativeImages: pageAudits.reduce((sum, page) => sum + page.decorativeImages, 0),
        missingAlt: uniqueMissingAltImages.length,
        missingAltOccurrences: pageAudits.reduce((sum, page) => sum + page.missingAlt, 0),
        missingAltImages: uniqueMissingAltImages.slice(0, 500)
    };
}

// ======================================
// SEO RECOMMENDATIONS
// ======================================

const recommendationData = {
    "Page Title": [
        "High",
        "A descriptive title helps visitors understand the page.",
        "Add a unique and descriptive title.",
        "<title>Your Service | Your Brand</title>"
    ],
    "Title Length": [
        "Medium",
        "Very short or long titles may be unclear.",
        "Aim for a concise title, often around 30–60 characters.",
        "<title>Digital Marketing Services | SudPixel</title>"
    ],
    "Meta Description": [
        "High",
        "A useful description helps searchers understand the page.",
        "Write a unique summary of the page.",
        '<meta name="description" content="A clear page summary">'
    ],
    "Description Length": [
        "Low",
        "Descriptions should be concise and useful.",
        "Aim for roughly 120–160 characters as a practical guideline.",
        '<meta name="description" content="A concise page summary">'
    ],
    "H1 Heading": [
        "High",
        "The main heading explains the page topic.",
        "Use one clear primary H1 heading.",
        "<h1>Your main page topic</h1>"
    ],
    "H2 Headings": [
        "Medium",
        "Subheadings make content easier to scan.",
        "Use descriptive H2 headings.",
        "<h2>Our Services</h2>"
    ],
    "Image ALT Text": [
        "Medium",
        "ALT text improves accessibility and describes informative images.",
        "Add descriptive ALT text to informative images.",
        '<img src="service.jpg" alt="Our service">'
    ],
    "HTTPS Security": [
        "High",
        "HTTPS encrypts traffic between visitors and your website.",
        "Install a valid SSL certificate.",
        "https://yourwebsite.com/"
    ],
    "Canonical URL": [
        "Medium",
        "Canonical tags identify the preferred URL.",
        "Add an absolute canonical URL when appropriate.",
        '<link rel="canonical" href="https://yourwebsite.com/">'
    ],
    "Mobile Viewport": [
        "High",
        "The viewport tag helps pages scale on mobile.",
        "Add a responsive viewport meta tag.",
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
    ],
    "Robots Meta": [
        "High",
        "An unintended noindex directive can prevent indexing.",
        "Review and remove unintended noindex directives.",
        '<meta name="robots" content="index,follow">'
    ],
    "Open Graph Title": [
        "Low",
        "Open Graph metadata controls social sharing previews.",
        "Add an Open Graph title.",
        '<meta property="og:title" content="Your page title">'
    ],
    "Open Graph Description": [
        "Low",
        "Open Graph descriptions provide social sharing context.",
        "Add an Open Graph description.",
        '<meta property="og:description" content="Your page summary">'
    ],
    "HTML Language": [
        "Low",
        "The language attribute supports browsers and assistive technology.",
        "Set the correct language on the HTML element.",
        '<html lang="en">'
    ],
    "Robots.txt": [
        "Medium",
        "Robots.txt provides crawl guidance.",
        "Publish a valid robots.txt file.",
        "https://yourwebsite.com/robots.txt"
    ],
    "XML Sitemap": [
        "Medium",
        "A sitemap can help search engines discover URLs.",
        "Publish an XML sitemap.",
        "https://yourwebsite.com/sitemap.xml"
    ],
    "Broken Links": [
        "High",
        "Broken links can prevent visitors reaching pages.",
        "Fix confirmed HTTP 404 and 410 internal destinations.",
        "Replace the destination with a working URL."
    ],
    "Duplicate Titles": [
        "Medium",
        "When several pages share one title, searchers and search engines cannot tell them apart, and the pages may compete with each other.",
        "Give every indexable page its own title that names what is specific to that page.",
        "<title>Kitchen Renovation in Pune | YourBrand</title> vs <title>Bathroom Renovation in Pune | YourBrand</title>"
    ],
    "Duplicate Meta Descriptions": [
        "Medium",
        "Repeated descriptions make search snippets look identical and are often ignored by search engines.",
        "Write a short, page-specific summary for each important page.",
        '<meta name="description" content="What this specific page offers, in one or two sentences">'
    ],
    "Structured Data": [
        "Low",
        "Structured data (Schema.org markup) helps search engines understand what a page is about and can make it eligible for rich results such as stars, FAQs or business details.",
        "Add JSON-LD markup that matches the page type, for example Organization or LocalBusiness on the homepage, Product on product pages and Article on blog posts.",
        '<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","name":"Your Business","url":"https://yourwebsite.com/"}</script>'
    ],
    "Duplicate H1 Headings": [
        "Low",
        "Identical main headings on different pages make it unclear which page covers which topic.",
        "Make each page's H1 describe that page's own topic.",
        "<h1>Kitchen Renovation Services</h1>"
    ]
};

// Weight each check by how much it matters, so a missing Open Graph tag
// does not cost as much as a site without HTTPS.
const PRIORITY_WEIGHTS = { High: 3, Medium: 2, Low: 1 };
// Dashboard levels: High = error, Medium = warning, Low = notice.
const PRIORITY_SEVERITY = { High: "error", Medium: "warning", Low: "notice" };

function checkPriority(name) {
    return (recommendationData[name] || ["Medium"])[0];
}

// Site-level check: a single pass/fail for the whole website.
function buildCheck(name, passed, detail, extra = {}) {
    const priority = checkPriority(name);
    return {
        severity: PRIORITY_SEVERITY[priority],
        name,
        status: passed ? "passed" : "failed",
        passed: Boolean(passed),
        detail: String(detail || ""),
        scope: "site",
        priority,
        weight: PRIORITY_WEIGHTS[priority],
        passRate: passed ? 1 : 0,
        affectedPages: [],
        affectedCount: passed ? 0 : 1,
        totalCount: 1,
        ...extra
    };
}

// Page-level check: evaluated on every crawled page. The score uses the share
// of pages that pass, so 3 bad pages out of 200 cost less than 150 out of 200.
function buildPageCheck(name, pages, passes, describe) {
    const priority = checkPriority(name);
    const failing = pages.filter(page => !passes(page));
    for (const page of failing) {
        if (!Array.isArray(page.failedChecks)) page.failedChecks = [];
        page.failedChecks.push(name);
    }
    const total = pages.length;
    const passRate = total ? (total - failing.length) / total : 1;
    return {
        name,
        status: failing.length === 0 ? "passed" : "failed",
        passed: failing.length === 0,
        detail: describe(failing.length, total),
        scope: "pages",
        severity: PRIORITY_SEVERITY[priority],
        priority,
        weight: PRIORITY_WEIGHTS[priority],
        passRate,
        affectedPages: failing.slice(0, 50).map(page => page.url),
        affectedCount: failing.length,
        totalCount: total
    };
}

function normaliseForDuplicates(value) {
    return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

// Groups pages that share the same value (title, description or H1).
// Pages marked noindex are skipped: they are intentionally kept out of search.
function findDuplicateGroups(pages, getValue) {
    const groups = new Map();
    for (const page of pages) {
        if (/\bnoindex\b/i.test(page.robots || "")) continue;
        const raw = getValue(page);
        const key = normaliseForDuplicates(raw);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, { value: String(raw).trim(), pages: [] });
        groups.get(key).pages.push(page.url);
    }
    return [...groups.values()]
        .filter(group => group.pages.length > 1)
        .sort((a, b) => b.pages.length - a.pages.length);
}

function findAllDuplicates(pages) {
    return {
        titles: findDuplicateGroups(pages, page => page.title),
        descriptions: findDuplicateGroups(pages, page => page.description),
        h1s: findDuplicateGroups(pages, page => (page.h1 || [])[0])
    };
}

function duplicateCheck(name, pages, groups, getValue, label) {
    const eligible = pages.filter(page =>
        !/\bnoindex\b/i.test(page.robots || "") && normaliseForDuplicates(getValue(page))
    );
    const duplicated = new Set(groups.flatMap(group => group.pages));
    return buildPageCheck(
        name,
        eligible,
        page => !duplicated.has(page.url),
        (bad, total) => bad
            ? `${bad} of ${total} pages share a ${label} with another page (${groups.length} duplicate group${groups.length === 1 ? "" : "s"})`
            : `All ${total} pages with a ${label} use a unique one`
    );
}

function buildSiteChecks({ pages, finalUrl, technicalFiles, crawl, duplicates }) {
    const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    const ofPages = (bad, total, problem) => bad
        ? `${bad} of ${plural(total, "page")} ${problem}`
        : `All ${plural(total, "page")} passed`;
    const isHttps = new URL(finalUrl).protocol === "https:";
    const httpPages = pages.filter(page => {
        try { return new URL(page.url).protocol !== "https:"; } catch { return false; }
    });

    return [
        buildPageCheck("Page Title", pages, p => Boolean(p.title),
            (b, t) => ofPages(b, t, "have no title")),
        buildPageCheck("Title Length", pages, p => !p.title || p.titleStatus === "good",
            (b, t) => ofPages(b, t, "have a title shorter than 30 or longer than 60 characters")),
        buildPageCheck("Meta Description", pages, p => Boolean(p.description),
            (b, t) => ofPages(b, t, "have no meta description")),
        buildPageCheck("Description Length", pages,
            p => !p.description || (p.descriptionLength >= 120 && p.descriptionLength <= 160),
            (b, t) => ofPages(b, t, "have a meta description outside 120–160 characters")),
        buildPageCheck("H1 Heading", pages, p => p.h1Count === 1,
            (b, t) => ofPages(b, t, "do not have exactly one H1 heading")),
        buildPageCheck("H2 Headings", pages, p => p.h2Count > 0,
            (b, t) => ofPages(b, t, "have no H2 subheadings")),
        buildPageCheck("Image ALT Text", pages, p => !p.missingAlt,
            (b, t) => b
                ? `${b} of ${plural(t, "page")} have informative images without ALT text (${crawl.missingAlt} unique image${crawl.missingAlt === 1 ? "" : "s"})`
                : `All ${plural(t, "page")} passed`),
        buildCheck("HTTPS Security", isHttps && httpPages.length === 0,
            !isHttps ? "Website is served over HTTP, not HTTPS"
                : httpPages.length ? `${plural(httpPages.length, "page")} still served over HTTP`
                    : "All crawled pages use HTTPS",
            {
                affectedCount: !isHttps ? pages.length : httpPages.length,
                totalCount: pages.length,
                affectedPages: (!isHttps ? pages : httpPages).slice(0, 50).map(page => page.url)
            }),
        buildPageCheck("Canonical URL", pages, p => Boolean(p.canonical),
            (b, t) => ofPages(b, t, "have no canonical tag")),
        buildPageCheck("Mobile Viewport", pages, p => Boolean(p.viewport),
            (b, t) => ofPages(b, t, "have no mobile viewport tag")),
        buildPageCheck("Robots Meta", pages, p => !/\bnoindex\b/i.test(p.robots || ""),
            (b, t) => b ? `${b} of ${plural(t, "page")} are set to noindex — confirm this is intended` : `No crawled page is set to noindex`),
        buildPageCheck("Open Graph Title", pages, p => Boolean(p.ogTitle),
            (b, t) => ofPages(b, t, "have no Open Graph title")),
        buildPageCheck("Open Graph Description", pages, p => Boolean(p.ogDescription),
            (b, t) => ofPages(b, t, "have no Open Graph description")),
        buildPageCheck("HTML Language", pages, p => Boolean(p.language),
            (b, t) => ofPages(b, t, "have no lang attribute on the <html> element")),
        duplicateCheck("Duplicate Titles", pages, duplicates.titles, p => p.title, "title"),
        duplicateCheck("Duplicate Meta Descriptions", pages, duplicates.descriptions, p => p.description, "meta description"),
        duplicateCheck("Duplicate H1 Headings", pages, duplicates.h1s, p => (p.h1 || [])[0], "main H1 heading"),
        buildCheck("Robots.txt", technicalFiles.robots.found,
            technicalFiles.robots.found
                ? `Found (HTTP ${technicalFiles.robots.status})`
                : "robots.txt not found or inaccessible"),
        buildCheck("XML Sitemap", technicalFiles.sitemap.found,
            technicalFiles.sitemap.found ? technicalFiles.sitemap.url : "Valid XML sitemap not found"),
        buildPageCheck("Structured Data", pages, p => p.hasStructuredData,
            (b, t) => b ? `${b} of ${plural(t, "page")} have no structured data (Schema.org markup)` : `All ${plural(t, "page")} include structured data`),
        buildCheck("Broken Links", crawl.brokenCount === 0,
            `${crawl.brokenCount} confirmed broken internal link${crawl.brokenCount === 1 ? "" : "s"} out of ${crawl.checked} checked`,
            {
                affectedCount: crawl.brokenCount,
                totalCount: crawl.checked,
                passRate: crawl.brokenCount === 0 ? 1 : 0,
                affectedPages: [...new Set((crawl.broken || []).map(item => item.sourceUrl).filter(Boolean))].slice(0, 50),
                brokenLinks: (crawl.broken || []).slice(0, 200).map(item => ({ url: item.url, status: item.status, sourceUrl: item.sourceUrl }))
            })
    ];
}

function weightedScore(checks) {
    const totalWeight = checks.reduce((sum, check) => sum + check.weight, 0);
    const earned = checks.reduce((sum, check) => sum + check.weight * check.passRate, 0);
    return totalWeight ? Math.round((earned / totalWeight) * 100) : 0;
}

function makeRecommendations(checks) {
    return checks
        .filter(check => check.status === "failed")
        .map(check => {
            const item = recommendationData[check.name] ||
                ["Medium", "", "Review this item.", ""];

            return {
                name: check.name,
                title: check.name,
                priority: item[0],
                finding: check.detail,
                why: item[1],
                fix: item[2],
                example: item[3],
                affectedCount: check.affectedCount,
                affectedPages: check.affectedPages || [],
                severity: check.severity
            };
        })
        .sort((a, b) =>
            (PRIORITY_WEIGHTS[b.priority] || 0) - (PRIORITY_WEIGHTS[a.priority] || 0) ||
            (b.affectedCount || 0) - (a.affectedCount || 0)
        );
}


// ======================================
// SMART RULE-BASED PAGE RECOMMENDATIONS
// No external AI service or API key is used.
// Every recommendation includes evidence, remedy steps and a validation check.
function makePageRecommendations(pageAudits, websiteUrl, crawl = {}, technicalFiles = {}, duplicates = {}) {
    let brand = "Your Website";
    try {
        brand = new URL(websiteUrl).hostname.replace(/^www\./i, "").split(".")[0]
            .replace(/[-_]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase());
    } catch { }

    const recommendations = [];
    const add = (item) => recommendations.push({
        category: "On-page SEO",
        priority: "Medium",
        remedySteps: [],
        verify: "Re-run the audit and confirm the issue is resolved.",
        ...item
    });

    for (const page of (Array.isArray(pageAudits) ? pageAudits : [])) {
        const pageTopic = String(page.h1?.[0] || page.title || "").replace(/\s+/g, " ").trim();
        let pathTopic = "Home";
        try {
            pathTopic = new URL(page.url).pathname.split("/").filter(Boolean).pop() || "Home";
            pathTopic = decodeURIComponent(pathTopic).replace(/\.(html?|php)$/i, "")
                .replace(/[-_]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase());
        } catch { }
        const topic = pageTopic || pathTopic;

        if (!page.title || page.titleStatus !== "good") {
            let suggested = topic || "Main Topic";
            if (!suggested.toLowerCase().includes(brand.toLowerCase())) suggested = `${suggested} | ${brand}`;
            if (suggested.length > 60) suggested = suggested.slice(0, 57).trimEnd() + "...";
            add({
                type: "title", issueCode: "TITLE_MISSING_OR_LENGTH", priority: !page.title ? "High" : "Medium",
                title: !page.title ? "Add a page title" : "Improve page title",
                pageUrl: page.url,
                finding: !page.title ? "No HTML title element was detected." : `The current title has ${page.titleLength} characters and was flagged by the title-length check.`,
                why: "The title appears as the main clickable heading in many search results and helps users understand the page before visiting.",
                fix: "Add a unique, accurate title that describes the page's actual purpose. Keep the important topic near the beginning and include the brand only when it reads naturally.",
                remedySteps: [
                    "Open this page in your website CMS or page editor.",
                    "Find the SEO title or page title field.",
                    `Use this draft as a starting point: ${suggested}`,
                    "Check that the title is unique across the website and accurately describes the page."
                ],
                suggested,
                verify: "Re-run the audit and confirm the page has a unique title of a sensible length. Also inspect the page source for its <title> element.",
                note: "Draft generated from the page heading/title and website name. Review for accuracy before publishing."
            });
        }

        if (!page.description || page.descriptionLength < 120 || page.descriptionLength > 160) {
            const sourceText = String(page.description || pageTopic || page.title || pathTopic)
                .replace(/\s+/g, " ").trim();
            const draftBase = `Learn about ${sourceText.replace(/[.!?]+$/, "")} at ${brand}. Explore the page for useful details and information.`;
            const suggested = draftBase.slice(0, 160);
            add({
                type: "meta-description", issueCode: "META_DESCRIPTION_MISSING_OR_LENGTH",
                priority: !page.description ? "High" : "Low",
                title: !page.description ? "Add a meta description" : "Review meta description length",
                pageUrl: page.url,
                finding: !page.description ? "No meta description was detected." : `The current meta description has ${page.descriptionLength} characters.`,
                why: "A relevant description can help searchers decide whether the page answers their query. Search engines may choose a different snippet.",
                fix: "Write a page-specific summary that accurately reflects the visible content. Avoid repeating the same description across multiple pages or making unsupported promises.",
                remedySteps: [
                    "Review the page content and identify its main service, topic or purpose.",
                    "Write one concise, factual summary for this page.",
                    "Add it in the page's SEO meta description field in your CMS.",
                    "Check that it is not duplicated on other important pages."
                ],
                suggested,
                verify: "Inspect the page source for a meta name=\"description\" tag and re-run the audit. Confirm the text matches the page content.",
                note: "The draft is a starting point based on available page text; edit it to match the page exactly."
            });
        }

        if (page.h1Count !== 1) {
            add({
                type: "h1", issueCode: "H1_COUNT", priority: "High",
                title: "Review the main page heading (H1)", pageUrl: page.url,
                finding: `${page.h1Count || 0} H1 heading(s) were detected.`,
                why: "A clear primary heading helps visitors understand the page's main subject and improves its content structure.",
                fix: page.h1Count === 0
                    ? "Add one visible, descriptive H1 that states the main topic of the page."
                    : "Review the multiple H1 headings. Keep one primary page heading and use H2/H3 elements for supporting sections where appropriate.",
                remedySteps: [
                    "Open the page in the CMS or page builder.",
                    "Identify the main visible heading at the top of the page.",
                    "Set that heading as the single primary H1.",
                    "Change supporting section headings to H2 or H3 according to their hierarchy."
                ],
                suggested: topic || "Add a clear heading describing this page",
                verify: "Re-run the audit and confirm exactly one H1 is detected. Check visually that it is the page's main heading."
            });
        }

        if (page.missingAlt > 0) {
            add({
                type: "image-alt", issueCode: "IMAGE_ALT_MISSING", priority: "Medium",
                title: "Review informative images missing ALT text", pageUrl: page.url,
                finding: `${page.missingAlt} informative image(s) have missing or empty ALT text.`,
                why: "Alternative text helps people using screen readers understand informative images and provides context if an image cannot load.",
                fix: "Inspect each listed image and write concise ALT text describing its content or function. Leave purely decorative images with empty ALT text (alt=\"\").",
                remedySteps: [
                    "Open each affected image in the page editor or media library.",
                    "Decide whether the image conveys information or is purely decorative.",
                    "For informative images, add a short, accurate description of the image's purpose or content.",
                    "For decorative images, keep an empty ALT attribute rather than adding keyword-heavy text."
                ],
                suggested: "",
                verify: "Inspect the image element in page source and confirm informative images have meaningful ALT text while decorative images use empty ALT text.",
                note: "The tool does not infer image contents. A person must inspect each image before writing its ALT text."
            });
        }

        if (!page.canonical) {
            add({
                type: "canonical", issueCode: "CANONICAL_MISSING", priority: "Medium",
                title: "Review the canonical URL", pageUrl: page.url,
                finding: "No canonical link element was detected.",
                why: "A canonical tag can indicate the preferred URL when duplicate or similar URL versions exist. It is not automatically required on every site setup.",
                fix: "First confirm whether this page has duplicate URL variants. If this is the preferred indexable URL, add an absolute canonical URL pointing to it.",
                remedySteps: [
                    "Check whether the page is available through multiple URL variants (for example, parameters, trailing slash or www/non-www).",
                    "Decide which version should be preferred.",
                    "If appropriate, add a rel=\"canonical\" link in the page head pointing to that preferred URL.",
                    "Do not point unrelated pages to the same canonical URL."
                ],
                suggested: `<link rel="canonical" href="${page.url}">`,
                verify: "View the rendered page source and confirm the canonical URL is absolute, returns successfully and points to the intended preferred version.",
                note: "Verify the preferred URL before adding a canonical tag; do not add canonical tags blindly."
            });
        }

        if (!page.viewport) {
            add({
                type: "viewport", issueCode: "VIEWPORT_MISSING", priority: "High",
                title: "Add a mobile viewport declaration", pageUrl: page.url,
                finding: "No meta viewport tag was detected.",
                why: "The viewport declaration helps mobile browsers display the page at the device's width.",
                fix: "Add the standard responsive viewport meta tag in the document head.",
                remedySteps: [
                    "Open the website theme or page template head settings.",
                    "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> if it is not already supplied by the theme.",
                    "Avoid adding duplicate viewport tags."
                ],
                suggested: '<meta name="viewport" content="width=device-width, initial-scale=1">',
                verify: "Inspect the page head and test the page at mobile width. Confirm there is one valid viewport declaration."
            });
        }

        if (/\bnoindex\b/i.test(page.robots || "")) {
            add({
                type: "robots-noindex", issueCode: "ROBOTS_NOINDEX", priority: "High",
                title: "Review the noindex directive", pageUrl: page.url,
                finding: `The page robots directive is: ${page.robots}.`,
                why: "A noindex directive asks compliant search engines not to include the page in search results.",
                fix: "Confirm whether this page is intentionally excluded. If it should appear in search, remove the unintended noindex directive from the CMS or page template.",
                remedySteps: [
                    "Confirm with the site owner whether this page should be indexed.",
                    "If exclusion is intentional, keep the directive.",
                    "If the page should be searchable, remove noindex in the SEO plugin or template.",
                    "Check that no HTTP X-Robots-Tag header is also sending noindex."
                ],
                verify: "Re-fetch the page and check both the meta robots tag and response headers. Use URL Inspection in Search Console to check Google's observed indexing status."
            });
        }
    }

    for (const item of (crawl.broken || [])) {
        add({
            category: "Technical SEO", type: "broken-link", issueCode: "INTERNAL_LINK_BROKEN",
            priority: "High", title: "Fix a confirmed broken internal link",
            pageUrl: item.sourceUrl || "",
            finding: `The internal destination returned HTTP ${item.status || "error"}: ${item.url}`,
            why: "Visitors who follow this link may reach an error page, and crawlers may waste time following invalid internal destinations.",
            fix: "Check whether the destination moved or was deleted. Update the source link to the correct live URL, restore the page if appropriate, or add a relevant 301 redirect when the old URL has a valid replacement.",
            remedySteps: [
                `Open the source page: ${item.sourceUrl || "source page not identified"}`,
                `Check the destination: ${item.url}`,
                "If the destination has moved, update the link to the correct live page.",
                "If the old URL has a relevant replacement, configure a permanent 301 redirect.",
                "If the page was intentionally removed and has no replacement, remove the link rather than redirecting to an unrelated page."
            ],
            suggested: "",
            verify: "Re-run the link check. Confirm the destination returns a successful response and leads to the intended content.",
            note: "Only confirmed broken responses are listed here. Temporary or unverified responses should be reviewed separately."
        });
    }

    const duplicateKinds = [
        {
            groups: duplicates.titles || [], type: "duplicate-title", issueCode: "TITLE_DUPLICATE",
            label: "title", priority: "Medium", field: "SEO title / page title",
            why: "Pages with the same title look identical in search results, so searchers cannot tell which one answers their question, and the pages can compete with each other.",
            verify: "Re-run the audit and confirm these pages no longer appear in a duplicate title group."
        },
        {
            groups: duplicates.descriptions || [], type: "duplicate-description", issueCode: "META_DESCRIPTION_DUPLICATE",
            label: "meta description", priority: "Medium", field: "meta description",
            why: "Search engines often ignore descriptions repeated across many pages and generate their own snippet instead.",
            verify: "Re-run the audit and confirm each of these pages has its own meta description."
        },
        {
            groups: duplicates.h1s || [], type: "duplicate-h1", issueCode: "H1_DUPLICATE",
            label: "H1 heading", priority: "Low", field: "main page heading (H1)",
            why: "When different pages open with the same main heading, it is unclear to visitors and search engines which page covers which topic.",
            verify: "Re-run the audit and confirm each of these pages has a distinct H1."
        }
    ];
    for (const kind of duplicateKinds) {
        for (const group of kind.groups.slice(0, 25)) {
            const shown = group.pages.slice(0, 10);
            add({
                category: "On-page SEO", type: kind.type, issueCode: kind.issueCode,
                priority: group.pages.length >= 5 && kind.priority === "Medium" ? "High" : kind.priority,
                title: `${group.pages.length} pages share the same ${kind.label}`,
                pageUrl: group.pages[0],
                affectedPages: group.pages,
                finding: `"${group.value.slice(0, 120)}" is used on ${group.pages.length} pages.`,
                why: kind.why,
                fix: `Decide what makes each page different (service, location, product or topic) and write a ${kind.label} that names it. If two pages really cover the same thing, consider merging them and redirecting the old URL.`,
                remedySteps: [
                    ...shown.map(url => `Edit the ${kind.field} on ${url}`),
                    ...(group.pages.length > shown.length ? [`…and ${group.pages.length - shown.length} more page(s) listed in this group.`] : []),
                    "Check whether a template or SEO plugin default is filling in the same text on every page. Fixing the template fixes all of them at once."
                ],
                suggested: "",
                verify: kind.verify,
                note: "A shared value often comes from a theme or plugin default rather than being typed on each page."
            });
        }
    }

    if (technicalFiles.robots && !technicalFiles.robots.found) {
        add({
            category: "Technical SEO", type: "robots", issueCode: "ROBOTS_TXT_NOT_FOUND",
            priority: "Medium", title: "Review robots.txt availability",
            pageUrl: technicalFiles.robots.url || "",
            finding: "The crawler could not retrieve a usable robots.txt file.",
            why: "robots.txt can communicate crawl rules to compliant crawlers. Its absence is not automatically a blocking error.",
            fix: "Check whether the website needs crawl directives. If required, publish a valid robots.txt at the website root and ensure it does not unintentionally block important sections.",
            remedySteps: [
                "Check the robots.txt URL in a browser and review the server response.",
                "If the file is required, create it at the domain root.",
                "Add only the intended crawler rules.",
                "Include the sitemap URL if a sitemap is available."
            ],
            verify: "Open /robots.txt and confirm it returns HTTP 200 with plain-text directives. Test important URLs against the intended rules."
        });
    }

    if (technicalFiles.sitemap && !technicalFiles.sitemap.found) {
        add({
            category: "Technical SEO", type: "sitemap", issueCode: "SITEMAP_NOT_DETECTED",
            priority: "Medium", title: "Publish or locate an XML sitemap",
            pageUrl: "",
            finding: "The crawler did not detect a valid XML sitemap at the checked locations or in robots.txt.",
            why: "A sitemap can help search engines discover canonical URLs, especially on larger or frequently updated websites. It does not guarantee indexing.",
            fix: "Check whether the CMS or SEO plugin already generates a sitemap. If so, locate the correct sitemap URL; otherwise enable or generate an XML sitemap containing preferred, indexable URLs.",
            remedySteps: [
                "Check the CMS or SEO plugin for its sitemap setting.",
                "Open the generated sitemap URL and confirm it contains valid XML.",
                "Ensure it lists preferred URLs that return successfully.",
                "Submit the sitemap URL in Google Search Console."
            ],
            verify: "Open the sitemap URL, confirm valid XML, then check its processing status in Search Console."
        });
    }

    const priorityOrder = { High: 0, Medium: 1, Low: 2 };
    recommendations.sort((a, b) =>
        (priorityOrder[a.priority] ?? 3) - (priorityOrder[b.priority] ?? 3)
    );
    return recommendations.slice(0, 200);
}


// ======================================
// HEALTH CHECK
// ======================================

// ======================================
// GOOGLE SEARCH CONSOLE (ORGANIC TRAFFIC)
// ======================================
const GSC_TOKEN_FILE = path.join(__dirname, ".gsc-token.json");
let gscTokens = null;
try {
    if (fs.existsSync(GSC_TOKEN_FILE)) {
        const saved = JSON.parse(fs.readFileSync(GSC_TOKEN_FILE, "utf8"));
        if (saved && saved.refresh_token) gscTokens = { refresh_token: saved.refresh_token };
    }
} catch (e) {
    console.warn("Could not read saved Search Console token file:", e.message);
}
function persistGscTokens() {
    if (!gscTokens?.refresh_token) return;
    const temporary = `${GSC_TOKEN_FILE}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ refresh_token: gscTokens.refresh_token }), { mode: 0o600 });
    try { fs.chmodSync(temporary, 0o600); } catch {}
    fs.renameSync(temporary, GSC_TOKEN_FILE);
    try { fs.chmodSync(GSC_TOKEN_FILE, 0o600); } catch {}
}
let gscOAuthStates = new Set();
const GSC_REDIRECT_URI = process.env.GSC_REDIRECT_URI || process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/api/gsc/callback`;
const GSC_SCOPES = "https://www.googleapis.com/auth/webmasters.readonly";

function gscCredentialsConfigured() {
    return Boolean(process.env.GSC_CLIENT_ID || process.env.GOOGLE_CLIENT_ID) && Boolean(process.env.GSC_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET);
}
function gscClientId() { return process.env.GSC_CLIENT_ID || process.env.GOOGLE_CLIENT_ID; }
function gscClientSecret() { return process.env.GSC_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET; }
async function refreshGscToken() {
    if (!gscTokens?.refresh_token) throw new Error("Search Console is not connected. Connect your Google account first.");
    const response = await axios.post("https://oauth2.googleapis.com/token", {
        client_id: gscClientId(), client_secret: gscClientSecret(), refresh_token: gscTokens.refresh_token, grant_type: "refresh_token"
    }, { timeout: 20000 });
    gscTokens = { ...gscTokens, access_token: response.data.access_token, expires_at: Date.now() + (response.data.expires_in || 3600) * 1000 };
    persistGscTokens();
    return gscTokens.access_token;
}
async function gscAccessToken() {
    if (!gscTokens?.refresh_token) throw new Error("Search Console is not connected. Connect your Google account first.");
    if (!gscTokens.access_token || (gscTokens.expires_at && Date.now() > gscTokens.expires_at - 60000)) return refreshGscToken();
    return gscTokens.access_token;
}
app.get("/api/gsc/status", (req, res) => res.json({ configured: gscCredentialsConfigured(), connected: Boolean(gscTokens?.refresh_token) }));
app.get("/api/gsc/auth", (req, res) => {
    if (!gscCredentialsConfigured()) return res.status(400).json({ error: "Google OAuth credentials are not configured. Add GSC_CLIENT_ID and GSC_CLIENT_SECRET to backend/.env." });
    const state = require("crypto").randomBytes(24).toString("hex");
    gscOAuthStates.add(state);
    const params = new URLSearchParams({ client_id: gscClientId(), redirect_uri: GSC_REDIRECT_URI, response_type: "code", scope: GSC_SCOPES, access_type: "offline", prompt: "consent", state });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});
app.get("/api/gsc/callback", async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`Google authorization failed: ${String(error)}`);
    if (!code || !state || !gscOAuthStates.has(String(state))) return res.status(400).send("Invalid or expired Google authorization state. Please try connecting again.");
    gscOAuthStates.delete(String(state));
    try {
        const tokenResponse = await axios.post("https://oauth2.googleapis.com/token", { code, client_id: gscClientId(), client_secret: gscClientSecret(), redirect_uri: GSC_REDIRECT_URI, grant_type: "authorization_code" }, { timeout: 20000 });
        gscTokens = { access_token: tokenResponse.data.access_token, refresh_token: tokenResponse.data.refresh_token || gscTokens?.refresh_token, expires_at: Date.now() + (tokenResponse.data.expires_in || 3600) * 1000 };
        if (!gscTokens.refresh_token) throw new Error("Google did not return a refresh token. Disconnect the app from your Google Account permissions and connect again.");
        persistGscTokens();
        res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Search Console connected</title></head><body style="font-family:Arial;background:#101629;color:#fff;padding:32px"><h2>Google Search Console connected!</h2><p>You can close this window and return to SudPixel.</p><script>if(window.opener){window.opener.postMessage({type:'sudpixel-gsc-connected'},'*')}setTimeout(()=>window.close(),1200)</script></body></html>`);
    } catch (e) { res.status(500).send(`Could not complete Google connection: ${e.response?.data?.error_description || e.message}`); }
});
app.get("/api/gsc/sites", async (req, res) => {
    try { const token = await gscAccessToken(); const response = await axios.get("https://www.googleapis.com/webmasters/v3/sites", { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 }); res.json(response.data.siteEntry || []); }
    catch (e) { res.status(e.response?.status || 400).json({ error: e.response?.data?.error?.message || e.message }); }
});
app.get("/api/gsc/performance", async (req, res) => {
    const siteUrl = String(req.query.site || "").trim();
    if (!siteUrl) return res.status(400).json({ error: "Select a Search Console property first." });
    const requestedDays = Number(req.query.days || 28);
    const days = [7, 28, 90].includes(requestedDays) ? requestedDays : 28;
    try {
        const token = await gscAccessToken();
        const today = new Date();
        // Search Console data has a reporting delay; end three days ago.
        const end = new Date(today); end.setDate(end.getDate() - 3);
        const start = new Date(end); start.setDate(start.getDate() - (days - 1));
        const previousEnd = new Date(start); previousEnd.setDate(previousEnd.getDate() - 1);
        const previousStart = new Date(previousEnd); previousStart.setDate(previousStart.getDate() - (days - 1));
        const fmt = d => d.toISOString().slice(0, 10);
        const query = async (body) => (await axios.post(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, body, { headers: { Authorization: `Bearer ${token}` }, timeout: 25000 })).data;
        const [daily, queries, pages, prev] = await Promise.all([
            query({ startDate: fmt(start), endDate: fmt(end), dimensions: ["date"], rowLimit: 1000 }),
            query({ startDate: fmt(start), endDate: fmt(end), dimensions: ["query"], rowLimit: 100 }),
            query({ startDate: fmt(start), endDate: fmt(end), dimensions: ["page"], rowLimit: 100 }),
            // Previous-period totals are aggregated without a date dimension.
            query({ startDate: fmt(previousStart), endDate: fmt(previousEnd), rowLimit: 1 })
        ]);
        const sum = rows => (rows || []).reduce((a, r) => ({
            clicks: a.clicks + (r.clicks || 0),
            impressions: a.impressions + (r.impressions || 0),
            ctr: 0,
            position: a.position + (r.position || 0) * (r.impressions || 0),
            weight: a.weight + (r.impressions || 0)
        }), { clicks: 0, impressions: 0, ctr: 0, position: 0, weight: 0 });
        const totals = sum(daily.rows);
        const old = sum(prev.rows);
        totals.ctr = totals.impressions ? totals.clicks / totals.impressions : 0;
        totals.position = totals.weight ? totals.position / totals.weight : 0;
        const oldCtr = old.impressions ? old.clicks / old.impressions : 0;
        old.position = old.weight ? old.position / old.weight : 0;
        res.json({ period: { startDate: fmt(start), endDate: fmt(end), days }, totals, previous: { ...old, ctr: oldCtr }, daily: daily.rows || [], queries: queries.rows || [], pages: pages.rows || [] });
    } catch (e) { res.status(e.response?.status || 400).json({ error: e.response?.data?.error?.message || e.message }); }
});

// ======================================
// GOOGLE ANALYTICS 4 (ACTUAL WEBSITE TRAFFIC)
// Reuses Google OAuth client credentials, but keeps GA4 token separate from GSC.
// ======================================
const GA4_TOKEN_FILE = path.join(__dirname, ".ga4-token.json");
let ga4Tokens = null;
try {
    if (fs.existsSync(GA4_TOKEN_FILE)) {
        const saved = JSON.parse(fs.readFileSync(GA4_TOKEN_FILE, "utf8"));
        if (saved && saved.refresh_token) ga4Tokens = { refresh_token: saved.refresh_token };
    }
} catch (e) { console.warn("Could not read saved GA4 token file:", e.message); }
function persistGa4Tokens() {
    if (!ga4Tokens?.refresh_token) return;
    const temporary = `${GA4_TOKEN_FILE}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ refresh_token: ga4Tokens.refresh_token }), { mode: 0o600 });
    try { fs.chmodSync(temporary, 0o600); } catch {}
    fs.renameSync(temporary, GA4_TOKEN_FILE);
    try { fs.chmodSync(GA4_TOKEN_FILE, 0o600); } catch {}
}
let ga4OAuthStates = new Set();
const GA4_REDIRECT_URI = process.env.GA4_REDIRECT_URI || `http://localhost:${PORT}/api/ga4/callback`;
const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
function ga4CredentialsConfigured() { return gscCredentialsConfigured(); }
async function refreshGa4Token() {
    if (!ga4Tokens?.refresh_token) throw new Error("Google Analytics is not connected. Connect your Google account first.");
    const response = await axios.post("https://oauth2.googleapis.com/token", {
        client_id: gscClientId(), client_secret: gscClientSecret(), refresh_token: ga4Tokens.refresh_token, grant_type: "refresh_token"
    }, { timeout: 20000 });
    ga4Tokens = { ...ga4Tokens, access_token: response.data.access_token, expires_at: Date.now() + (response.data.expires_in || 3600) * 1000 };
    persistGa4Tokens();
    return ga4Tokens.access_token;
}
async function ga4AccessToken() {
    if (!ga4Tokens?.refresh_token) throw new Error("Google Analytics is not connected. Connect your Google account first.");
    if (!ga4Tokens.access_token || (ga4Tokens.expires_at && Date.now() > ga4Tokens.expires_at - 60000)) return refreshGa4Token();
    return ga4Tokens.access_token;
}
app.get("/api/ga4/status", (req, res) => res.json({ configured: ga4CredentialsConfigured(), connected: Boolean(ga4Tokens?.refresh_token) }));
app.get("/api/ga4/auth", (req, res) => {
    if (!ga4CredentialsConfigured()) return res.status(400).json({ error: "Google OAuth credentials are not configured. Add GSC_CLIENT_ID and GSC_CLIENT_SECRET to backend/.env." });
    const state = require("crypto").randomBytes(24).toString("hex");
    ga4OAuthStates.add(state);
    const params = new URLSearchParams({ client_id: gscClientId(), redirect_uri: GA4_REDIRECT_URI, response_type: "code", scope: GA4_SCOPE, access_type: "offline", prompt: "consent", state });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});
app.get("/api/ga4/callback", async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`Google authorization failed: ${String(error)}`);
    if (!code || !state || !ga4OAuthStates.has(String(state))) return res.status(400).send("Invalid or expired Google authorization state. Please try connecting again.");
    ga4OAuthStates.delete(String(state));
    try {
        const tokenResponse = await axios.post("https://oauth2.googleapis.com/token", { code, client_id: gscClientId(), client_secret: gscClientSecret(), redirect_uri: GA4_REDIRECT_URI, grant_type: "authorization_code" }, { timeout: 20000 });
        ga4Tokens = { access_token: tokenResponse.data.access_token, refresh_token: tokenResponse.data.refresh_token || ga4Tokens?.refresh_token, expires_at: Date.now() + (tokenResponse.data.expires_in || 3600) * 1000 };
        if (!ga4Tokens.refresh_token) throw new Error("Google did not return a refresh token. Revoke SudPixel's Google permissions and reconnect GA4.");
        persistGa4Tokens();
        res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Analytics connected</title></head><body style="font-family:Arial;background:#101629;color:#fff;padding:32px"><h2>Google Analytics connected!</h2><p>Close this window and return to SudPixel.</p><script>if(window.opener){window.opener.postMessage({type:'sudpixel-ga4-connected'},'*')}setTimeout(()=>window.close(),1200)</script></body></html>`);
    } catch (e) { res.status(500).send(`Could not complete Google Analytics connection: ${e.response?.data?.error_description || e.message}`); }
});
app.get("/api/ga4/properties", async (req, res) => {
    try {
        const token = await ga4AccessToken();
        const response = await axios.get("https://analyticsadmin.googleapis.com/v1beta/accountSummaries", { headers: { Authorization: `Bearer ${token}` }, params: { pageSize: 200 }, timeout: 25000 });
        const properties = (response.data.accountSummaries || []).flatMap(account => (account.propertySummaries || []).map(property => ({ propertyId: String(property.property || "").split("/").pop(), displayName: property.displayName, accountName: account.displayName })));
        res.json(properties);
    } catch (e) { res.status(e.response?.status || 400).json({ error: e.response?.data?.error?.message || e.message }); }
});
app.get("/api/ga4/report", async (req, res) => {
    const propertyId = String(req.query.property || "").trim();
    if (!/^\d+$/.test(propertyId)) return res.status(400).json({ error: "Select a valid GA4 property first." });
    const days = [7, 28, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 28;
    try {
        const token = await ga4AccessToken();
        const endpoint = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`;
        const headers = { Authorization: `Bearer ${token}` };
        const dateRange = [{ startDate: `${days}daysAgo`, endDate: "yesterday" }];
        const [overall, organic] = await Promise.all([
            axios.post(endpoint, { dateRanges: dateRange, metrics: [{ name: "totalUsers" }, { name: "sessions" }, { name: "screenPageViews" }, { name: "newUsers" }] }, { headers, timeout: 25000 }),
            axios.post(endpoint, { dateRanges: dateRange, metrics: [{ name: "sessions" }], dimensionFilter: { filter: { fieldName: "sessionDefaultChannelGroup", stringFilter: { matchType: "EXACT", value: "Organic Search", caseSensitive: false } } } }, { headers, timeout: 25000 })
        ]);
        const values = overall.data.rows?.[0]?.metricValues || [];
        const organicSessions = Number(organic.data.rows?.[0]?.metricValues?.[0]?.value || 0);
        res.json({ propertyId, days, totals: { users: Number(values[0]?.value || 0), sessions: Number(values[1]?.value || 0), pageViews: Number(values[2]?.value || 0), newUsers: Number(values[3]?.value || 0), organicSessions }, dataSource: "Google Analytics 4", actual: true });
    } catch (e) { res.status(e.response?.status || 400).json({ error: e.response?.data?.error?.message || e.message }); }
});

// Domain overview: organic traffic, keywords, backlinks, paid traffic and
// competitors for any domain (needs DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD).
const domainData = require("./domainData");
app.get("/api/domain-overview/status", (req, res) => res.json({ configured: domainData.isConfigured(), provider: "DataForSEO" }));
app.post("/api/domain-overview", async (req, res) => {
    try {
        const data = await domainData.getDomainOverview(req.body?.url, req.body?.location, req.ip);
        res.json(data);
    } catch (e) {
        console.error("Domain overview error:", e.message);
        res.status(e.limit ? 429 : /valid domain/i.test(e.message) ? 400 : 502).json({ error: e.message });
    }
});
// All backlinks pointing to a website (DataForSEO Backlinks API).
app.post("/api/backlinks/list", async (req, res) => {
    try {
        res.json(await domainData.getBacklinks(req.body?.url, req.ip));
    } catch (e) {
        console.error("Backlinks error:", e.message);
        res.status(e.limit ? 429 : /valid domain/i.test(e.message) ? 400 : 502).json({ error: e.message });
    }
});

// Volume, CPC, competition, keyword difficulty and Google position for a keyword list.
app.post("/api/keyword-metrics", async (req, res) => {
    try {
        res.json(await domainData.getKeywordMetrics(req.body?.url, req.body?.keywords, req.body?.location, req.ip));
    } catch (e) {
        console.error("Keyword metrics error:", e.message);
        res.status(e.limit ? 429 : /valid domain/i.test(e.message) ? 400 : 502).json({ error: e.message });
    }
});

// Free, real (not estimated) signals for ANY website: PageSpeed + CrUX,
// CrUX history, Open PageRank, Tranco rank and Wayback domain age.
const freeSignals = require("./freeSignals");
app.post("/api/free-signals", async (req, res) => {
    try {
        res.json(await freeSignals.getFreeSignals(req.body?.url));
    } catch (e) {
        console.error("Free signals error:", e.message);
        res.status(/valid domain|Invalid URL/i.test(e.message) ? 400 : 502).json({ error: e.message });
    }
});

// Free-report leads from the public website check (see leads.js).
require("./leads").register(app);

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "SudPixel SEO Tools API is running",
        timestamp: new Date().toISOString()
    });
});

// ======================================
// MAIN SEO AUDIT API
// ======================================

// ======================================
// GOOGLE PAGESPEED INSIGHTS
// ======================================

app.post("/api/page-speed", async (req, res) => {
    try {
        const { url: submittedUrl, strategy = "mobile" } = req.body || {};
        if (!submittedUrl) {
            return res.status(400).json({ success: false, error: "Please enter a website URL." });
        }
        if (!["mobile", "desktop"].includes(strategy)) {
            return res.status(400).json({ success: false, error: "Choose mobile or desktop analysis." });
        }

        const safeUrl = await validatePublicUrl(String(submittedUrl).trim());
        const params = new URLSearchParams({ url: safeUrl.href, strategy });
        ["performance", "accessibility", "best-practices", "seo"].forEach(category => params.append("category", category));
        // A key is optional for initial testing. Add PAGESPEED_API_KEY to backend/.env
        // later if the project needs a higher quota or more predictable access.
        if (process.env.PAGESPEED_API_KEY) params.set("key", process.env.PAGESPEED_API_KEY);

        const response = await axios.get(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params.toString()}`, {
            timeout: 120000,
            headers: { "User-Agent": USER_AGENT }
        });
        const lighthouse = response.data?.lighthouseResult;
        if (!lighthouse) throw new Error("Google PageSpeed Insights did not return a Lighthouse report.");

        const categories = lighthouse.categories || {};
        const audits = lighthouse.audits || {};
        const metric = id => {
            const item = audits[id] || {};
            return { id, title: item.title || id, displayValue: item.displayValue || "Not available", numericValue: Number.isFinite(item.numericValue) ? item.numericValue : null, score: item.score ?? null, explanation: item.description || "" };
        };
        const opportunities = Object.values(audits)
            .filter(item => item && item.details?.type === "opportunity" && item.score !== null && item.score < 1)
            .map(item => ({ id: item.id, title: item.title, description: item.description || "", displayValue: item.displayValue || "", savingsMs: item.details?.overallSavingsMs || 0, savingsBytes: item.details?.overallSavingsBytes || 0 }))
            .sort((a, b) => b.savingsMs - a.savingsMs || b.savingsBytes - a.savingsBytes)
            .slice(0, 10);

        return res.json({
            success: true,
            url: safeUrl.href,
            strategy,
            fetchedAt: new Date().toISOString(),
            finalUrl: lighthouse.finalDisplayedUrl || safeUrl.href,
            scores: Object.fromEntries(["performance", "accessibility", "best-practices", "seo"].map(key => [key, categories[key]?.score == null ? null : Math.round(categories[key].score * 100)])),
            metrics: [metric("first-contentful-paint"), metric("largest-contentful-paint"), metric("total-blocking-time"), metric("cumulative-layout-shift"), metric("speed-index"), metric("server-response-time")],
            opportunities,
            environment: { formFactor: lighthouse.configSettings?.formFactor || strategy, userAgent: lighthouse.environment?.hostUserAgent || "" }
        });
    } catch (error) {
        const status = error.response?.status || 500;
        const googleMessage = error.response?.data?.error?.message;
        const message = status === 429
            ? "Google PageSpeed Insights rate limit reached. Please wait and try again."
            : googleMessage || error.message || "Page Speed analysis failed.";
        console.error("Page Speed error:", message);
        return res.status(status >= 400 && status < 500 ? status : 500).json({ success: false, error: message });
    }
});

app.post("/api/seo-audit", async (req, res) => {
    try {
        const input = String(req.body?.url || "").trim();

        if (!input) {
            return res.status(400).json({
                success: false,
                error: "Please enter a website URL."
            });
        }

        if (input.length > 2048) {
            return res.status(400).json({
                success: false,
                error: "Website URL is too long."
            });
        }

        const requestedLimit = Number(req.body?.pageLimit);
        const pageLimit = ALLOWED_PAGE_LIMITS.includes(requestedLimit)
            ? requestedLimit
            : DEFAULT_PAGE_LIMIT;

        const parsed = await validatePublicUrl(input);
        const fetchStart = target => requestFollowingRedirects(target, { timeout: 20000, maxContentLength: 4 * 1024 * 1024 });

        let homepage = await fetchStart(parsed.href);
        let startNote = "";

        // The entered page doesn't load (e.g. a mistyped link like /b → 404):
        // check the website's homepage instead and say so.
        if ((!homepage.ok || typeof homepage.data !== "string") && parsed.pathname !== "/" ) {
            const origin = await validatePublicUrl(`${parsed.origin}/`);
            const fallback = await fetchStart(origin.href);
            if (fallback.ok && typeof fallback.data === "string") {
                startNote = `${parsed.pathname} returned ${homepage.status ? `HTTP ${homepage.status}` : "an error"}, so the homepage was checked instead.`;
                homepage = fallback;
            }
        }

        if (!homepage.ok || typeof homepage.data !== "string") {
            const status = homepage.status;
            const reason = status === 404 || status === 410 ? "that page doesn't exist. Check the address, or enter just the domain (e.g. example.com)"
                : status === 401 || status === 403 || status === 429 ? "the website blocked our checker (some sites block automated tools)"
                : status >= 500 ? "the website's server returned an error. Try again in a few minutes"
                : status && typeof homepage.data !== "string" ? "it didn't return a web page"
                : "it didn't respond. Check the address is correct and the site is online";
            return res.status(502).json({
                success: false,
                error: `Couldn't check this website: ${reason}${status ? ` (HTTP ${status})` : ""}.`
            });
        }

        const finalUrl = homepage.url;
        const $ = cheerio.load(homepage.data);
        const home = inspectPage($, finalUrl);

        const crawl = await crawlWebsite(finalUrl, pageLimit);

        const technicalFiles = await inspectRobotsAndSitemap(
            new URL(finalUrl).origin
        );

        const missingAltImages = crawl.pagesCrawled
            ? crawl.missingAltImages
            : home.missingAltImages;

        const totalImages = crawl.pagesCrawled
            ? crawl.totalImages
            : home.totalImages;
        const uniqueImages = crawl.pagesCrawled
            ? crawl.uniqueImages
            : home.totalImages;
        const decorativeImages = crawl.pagesCrawled
            ? crawl.decorativeImages
            : home.decorativeImages;

        // Every check now looks at all crawled pages (not just the homepage).
        // If the crawl could not audit any page, fall back to the homepage.
        const auditedPages = crawl.pageAudits.length ? crawl.pageAudits : [home];
        const duplicates = findAllDuplicates(auditedPages);

        const checks = buildSiteChecks({
            pages: auditedPages,
            finalUrl,
            technicalFiles,
            crawl,
            duplicates
        });

        const passed = checks.filter(
            check => check.status === "passed"
        ).length;

        const score = weightedScore(checks);

        const grade =
            score >= 90 ? "Excellent" :
                score >= 75 ? "Good" :
                    score >= 50 ? "Needs Improvement" : "Poor";

        const recommendations = makeRecommendations(checks);

        const pageAuditSummary = {
            pagesAudited: crawl.pageAudits.length,
            pagesWithFindings: crawl.pageAudits.filter(
                page => page.findings?.length
            ).length,
            totalImages: crawl.totalImages,
            imageOccurrences: crawl.totalImages,
            uniqueImages: crawl.uniqueImages,
            uniqueImageFiles: crawl.uniqueImages,
            decorativeImages: crawl.decorativeImages,
            missingAltImages: crawl.missingAlt,
            missingAltOccurrences: crawl.missingAltOccurrences,
            pageLimit: crawl.pageLimit,
            pagesDiscovered: crawl.pagesDiscovered
        };

        return res.json({
            success: true,
            url: finalUrl,
            website: finalUrl,
            ...(startNote ? { startNote } : {}),
            httpStatus: homepage.status,
            score,
            grade,
            passed,
            totalChecks: checks.length,
            checks,
            recommendations,
            smartRecommendations: makePageRecommendations(crawl.pageAudits, finalUrl, crawl, technicalFiles, duplicates),
            duplicates,
            scoreMethod: "Weighted by priority (High 3, Medium 2, Low 1). Page-level checks count the share of crawled pages that pass.",

            title: home.title,
            titleLength: home.titleLength,
            description: home.description,
            descriptionLength: home.descriptionLength,
            h1: home.h1,
            h2Count: home.h2Count,
            h3Count: home.h3Count,

            totalImages,
            imageOccurrences: totalImages,
            uniqueImages,
            uniqueImageFiles: uniqueImages,
            decorativeImages,
            missingAlt: missingAltImages.length,
            missingAltCount: missingAltImages.length,
            missingAltOccurrences: crawl.missingAltOccurrences || missingAltImages.length,

            internalLinks: crawl.eligibleFound,
            externalLinks: home.externalLinks,

            canonical: home.canonical,
            viewport: home.viewport,
            robots: home.robots,
            ogTitle: home.ogTitle,
            ogDescription: home.ogDescription,
            language: home.language,

            homepageData: home,
            imageAltScope: "all_crawled_pages",
            missingAltImages,

            pageAudits: crawl.pageAudits,
            titleRecommendations: crawl.pageAudits
                .filter(page => page.titleStatus !== "good")
                .map(page => ({
                    url: page.url,
                    title: page.title,
                    titleLength: page.titleLength,
                    status: page.titleStatus,
                    recommendation: page.titleRecommendation
                })),
            pageAuditSummary,
            technicalFiles,

            robotsFile: technicalFiles.robots,
            sitemap: technicalFiles.sitemap,

            brokenLinks: {
                ...crawl,
                broken: crawl.broken
            },

            temporaryErrors: crawl.temporaryErrors,

            crawlSummary: {
                pagesCrawled: crawl.pagesCrawled,
                pageLimit: crawl.pageLimit,
                linksDiscovered: crawl.eligibleFound,
                linksChecked: crawl.checked,
                brokenCount: crawl.brokenCount,
                temporaryErrorCount: crawl.temporaryErrorCount,
                verifiedCount: crawl.verifiedCount,
                unverifiedCount: crawl.unverifiedCount,
                pagesWithErrors: crawl.pagesWithErrors,
                brokenPageCount: crawl.brokenPageCount,
                pageErrors: crawl.pageErrors,
                redirectCount: crawl.redirectCount,
                redirects: crawl.redirects
            },

            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error("SEO audit error:", error);

        const message =
            error.message || "Unable to complete the SEO audit.";

        return res.status(500).json({
            success: false,
            error: message,
            message
        });
    }
});


// ======================================
// KEYWORD RESEARCH (FREE AUTOCOMPLETE)
// ======================================
app.post("/api/keyword-research", async (req, res) => {
    const keyword = String(req.body?.keyword || "").trim().replace(/\s+/g, " ");
    const location = String(req.body?.location || "India").trim().slice(0, 80);
    const language = String(req.body?.language || "English").trim().slice(0, 40);

    if (!keyword || keyword.length > 120) {
        return res.status(400).json({ error: "Enter a seed keyword (maximum 120 characters)." });
    }

    const languageCodes = { English: "en", Hindi: "hi", Kannada: "kn", Tamil: "ta", Malayalam: "ml" };
    const languageCode = languageCodes[language] || "en";
    const country = /United Kingdom|London|Manchester|Birmingham|Leeds|Glasgow/i.test(location) ? "uk" :
        /United States|New York|Los Angeles|Chicago|Houston|San Francisco/i.test(location) ? "us" : "in";
    const cityMatch = location.match(/^(.+?),\s*(India|United States|United Kingdom)$/i);
    const selectedCity = cityMatch && !/^(India|United States|United Kingdom)$/i.test(cityMatch[1]) ? cityMatch[1] : "";
    const countryCities = {
        uk: ["London", "Manchester", "Birmingham", "Leeds", "Glasgow", "Liverpool", "Bristol", "Edinburgh"],
        us: ["New York", "Los Angeles", "Chicago", "Houston", "San Francisco", "Seattle", "Boston", "Austin"],
        in: ["Bengaluru", "Mumbai", "Delhi", "Chennai", "Hyderabad", "Pune", "Kolkata", "Ahmedabad"]
    };
    // Explicit aliases and disambiguators prevent common cross-market suggestions
    // (for example Bangalore in UK results and London, Ontario in UK results).
    const foreignLocationPatterns = {
        uk: [
            ...countryCities.in, "Bangalore", "New Delhi", ...countryCities.us,
            "London, Ontario", "London Ontario", "Ontario", "Toronto", "Vancouver", "Montreal", "Canada"
        ],
        us: [
            ...countryCities.in, "Bangalore", "New Delhi", ...countryCities.uk,
            "London, Ontario", "London Ontario", "Ontario", "Toronto", "Vancouver", "Montreal", "Canada"
        ],
        in: [
            ...countryCities.uk, ...countryCities.us,
            "London, Ontario", "London Ontario", "Ontario", "Toronto", "Vancouver", "Montreal", "Canada"
        ]
    };
    const targetCities = selectedCity ? [selectedCity] : countryCities[country];
    const modifiers = ["", "how", "what", "best", "top", "near me", "price", "services", "for small business"];
    const queries = new Set();
    for (const modifier of modifiers) {
        const phrase = modifier ? `${modifier} ${keyword}` : keyword;
        queries.add(phrase);
        // Add explicit target-market city queries so country-level searches are locally relevant.
        for (const city of targetCities.slice(0, selectedCity ? 1 : 5)) queries.add(`${phrase} in ${city}`);
    }

    try {
        const responses = await Promise.all([...queries].map(q =>
            axios.get("https://suggestqueries.google.com/complete/search", {
                params: { client: "firefox", q, gl: country, hl: languageCode },
                timeout: 9000,
                headers: { "User-Agent": "Mozilla/5.0 SudPixelSEOResearch/1.0" }
            }).catch(() => null)
        ));

        const suggestions = new Map();
        const classifyIntent = value => {
            const text = value.toLowerCase();
            if (/\b(job|jobs|career|careers|salary|vacancy|vacancies|internship|internships|hiring)\b/.test(text)) return "Employment";
            if (/^(what|how|why|when|where|who|can|does|is|are)\b/.test(text) || /\b(guide|ideas|tips|meaning|examples|tutorial)\b/.test(text)) return "Informational";
            if (/\b(best|top|review|reviews|vs|compare|comparison|alternative|alternatives)\b/.test(text)) return "Commercial";
            if (/\b(hire|buy|book|order|get a quote|request a quote|contact|near me|nearby|pricing|price|cost)\b/.test(text)) return "Transactional";
            if (/\b(agency|agencies|services|service|company|companies)\b/.test(text)) return "Commercial";
            return "Mixed / research";
        };
        const hasForeignLocation = value => foreignLocationPatterns[country].some(place => {
            const escaped = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`(?:^|[^a-z])${escaped}(?:$|[^a-z])`, "i").test(value);
        });

        for (const response of responses) {
            const list = Array.isArray(response?.data?.[1]) ? response.data[1] : [];
            for (const value of list) {
                if (typeof value !== "string") continue;
                const cleaned = value.trim().replace(/\s+/g, " ");
                if (!cleaned || cleaned.length > 180 || hasForeignLocation(cleaned)) continue;
                const key = cleaned.toLowerCase();
                if (!suggestions.has(key)) {
                    const intent = classifyIntent(cleaned);
                    suggestions.set(key, {
                        keyword: cleaned, intent, source: "Google Autocomplete",
                        note: intent === "Informational" ? "Potential learning or question-focused content" :
                            intent === "Commercial" ? "Potential comparison or consideration-stage content" :
                            intent === "Transactional" ? "Potential service or conversion-focused page" :
                            "Review the phrase and match it to the page objective"
                    });
                }
            }
        }

        let keywordResults = [...suggestions.values()].slice(0, 100);
        let source = "Google Autocomplete (country and city targeted)";

        // Fallback for new or low-search-volume brands: these are rule-based ideas,
        // not Google suggestions or evidence of search demand.
        if (keywordResults.length === 0) {
            const locationLabel = selectedCity || (country === "uk" ? "UK" : country === "us" ? "USA" : "India");
            const generated = [
                `${keyword} services`,
                `${keyword} pricing`,
                `${keyword} reviews`,
                `${keyword} contact`,
                `${keyword} website`,
                `${keyword} portfolio`,
                `${keyword} case studies`,
                `${keyword} ${locationLabel}`,
                `${keyword} near me`,
                `best ${keyword}`,
                `${keyword} for small businesses`,
                `${keyword} consultation`
            ];
            keywordResults = [...new Set(generated.map(value => value.trim()))].map(value => {
                const intent = classifyIntent(value);
                return {
                    keyword: value,
                    intent,
                    source: "Generated keyword idea",
                    note: "Rule-based idea only — validate with a keyword data source before targeting"
                };
            });
            source = "Generated keyword ideas (rule-based fallback; not Google Autocomplete)";
        }

        return res.json({
            success: true, seed: keyword, location, language,
            source,
            metricsNote: "Search volume and keyword difficulty are not provided by Google Autocomplete or this generated-ideas fallback.",
            keywords: keywordResults
        });
    } catch (error) {
        console.error("Keyword research error:", error.message);
        return res.status(502).json({ error: "Google Autocomplete could not be reached. Please try again later." });
    }
});

// ======================================
// START SERVER
// ======================================

// ======================================
// SERVE THE BUILT WEBSITE (one-click desktop use)
// ======================================
// After `npm run build` in frontend/, the backend also serves the tool itself, so
// "Start SudPixel" only needs this one program: open http://localhost:5000.
// Must stay after every /api route.
const FRONTEND_DIST = path.join(__dirname, "..", "frontend", process.env.FRONTEND_DIST || (process.env.PUBLIC_MODE === "true" ? "dist-public" : "dist"));
if (process.env.SERVE_FRONTEND !== "false" && fs.existsSync(path.join(FRONTEND_DIST, "index.html"))) {
    app.use(express.static(FRONTEND_DIST, { index: "index.html", maxAge: "1h" }));
    app.use((req, res, next) => {
        if (req.method !== "GET" || req.path.startsWith("/api")) return next();
        res.sendFile(path.join(FRONTEND_DIST, "index.html"));
    });
    console.log(`Serving the SudPixel tool from ${FRONTEND_DIST}`);
}

const server = app.listen(PORT, () => {
    console.log("----------------------------------");
    console.log("SudPixel SEO Tools API");
    console.log(`Server running on port ${PORT}`);
    console.log(`Multi-page crawl: default ${DEFAULT_PAGE_LIMIT} pages / up to ${MAX_LINKS} links`);
    console.log("21 SEO checks enabled (scored across all crawled pages)");
    console.log("----------------------------------");
});

// ======================================
// GRACEFUL SHUTDOWN
// ======================================

function shutdown() {
    console.log("\nShutting down SudPixel SEO Tools...");

    server.close(() => {
        process.exit(0);
    });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
