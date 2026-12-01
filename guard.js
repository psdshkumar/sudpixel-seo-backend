// ======================================
// PUBLIC-SITE PROTECTION
// ======================================
// Active when PUBLIC_MODE=true (the free website check on sudpixel.in):
//   1. Allow-list: only the server functions the public page uses are reachable.
//      Google Search Console / Analytics, keyword research, backlinks, page speed and
//      everything else from the admin tool answer 404, so nobody can read data from a
//      Google account connected on this server.
//   2. Origins: only your own website(s) may call the API (ALLOWED_ORIGINS).
//   3. Rate limits per visitor IP (scans, free data, keyword data).
//   4. Scan queue: at most SCAN_CONCURRENCY website scans run at once; others wait.
// Admin mode (PUBLIC_MODE not "true") keeps everything open on your own computer.

const PUBLIC = process.env.PUBLIC_MODE === "true";
const num = (name, fallback) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : fallback; };

// Server functions the public page needs. Everything else is blocked in public mode.
const PUBLIC_ROUTES = new Set([
    "GET /api/health",
    "POST /api/seo-audit",
    "POST /api/free-signals",
    "GET /api/domain-overview/status",
    "POST /api/domain-overview",
    "POST /api/keyword-metrics",
    "POST /api/page-speed",
    "POST /api/keyword-research",
    "POST /api/leads",
    "GET /api/leads/export", // protected by ADMIN_KEY
    "GET /api/leads/delete"  // protected by ADMIN_KEY
]);

function allowedOrigins() {
    const list = String(process.env.ALLOWED_ORIGINS || "https://sudpixel.in,https://www.sudpixel.in")
        .split(",").map(s => s.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
    return new Set(list);
}

// ---------- Per-IP rate limits ----------
const buckets = new Map();
function limiter(name, max, windowMs, message) {
    return (req, res, next) => {
        const key = `${name}|${req.ip}`;
        const now = Date.now();
        const hits = (buckets.get(key) || []).filter(t => now - t < windowMs);
        if (hits.length >= max) {
            const waitMin = Math.max(1, Math.ceil((windowMs - (now - hits[0])) / 60000));
            res.set("Retry-After", String(waitMin * 60));
            return res.status(429).json({ error: `${message} Please try again in ${waitMin} minute${waitMin === 1 ? "" : "s"}.` });
        }
        hits.push(now);
        buckets.set(key, hits);
        next();
    };
}
setInterval(() => {
    const now = Date.now();
    for (const [key, hits] of buckets) if (!hits.some(t => now - t < 24 * 3600000)) buckets.delete(key);
}, 3600000).unref();

// ---------- Scan queue ----------
// Website scans are heavy (up to 100 pages each). Run a few at a time; the rest wait
// their turn instead of overloading the server.
const queue = { running: 0, waiting: [] };
function scanQueue(req, res, next) {
    const max = num("SCAN_CONCURRENCY", PUBLIC ? 3 : 6);
    const maxWaiting = num("SCAN_QUEUE_MAX", 30);
    const maxWaitMs = num("SCAN_QUEUE_WAIT_SECONDS", 240) * 1000;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        queue.running--;
        const nextJob = queue.waiting.shift();
        if (nextJob) nextJob();
    };
    const start = () => {
        queue.running++;
        res.on("finish", release);
        res.on("close", release);
        next();
    };
    if (queue.running < max) return start();
    if (queue.waiting.length >= maxWaiting) return res.status(503).json({ error: "Lots of people are checking websites right now. Please try again in a minute." });
    let timer;
    const job = () => { clearTimeout(timer); if (!res.writableEnded && !req.destroyed) start(); else if (queue.waiting.length) queue.waiting.shift()(); };
    timer = setTimeout(() => {
        const i = queue.waiting.indexOf(job);
        if (i >= 0) queue.waiting.splice(i, 1);
        if (!res.headersSent) res.status(503).json({ error: "Lots of people are checking websites right now. Please try again in a minute." });
    }, maxWaitMs);
    // A visitor who closes the page leaves the queue.
    req.on("close", () => { const i = queue.waiting.indexOf(job); if (i >= 0) { queue.waiting.splice(i, 1); clearTimeout(timer); } });
    queue.waiting.push(job);
}

function register(app) {
    // Scan queue applies in both modes (protects the server); limits and allow-list only in public mode.
    app.use("/api/seo-audit", (req, res, next) => (req.method === "POST" ? scanQueue(req, res, next) : next()));
    if (!PUBLIC) return;

    const origins = allowedOrigins();
    app.use("/api", (req, res, next) => {
        // 1. Origin check: browsers send Origin on cross-site requests and on POSTs.
        const origin = String(req.get("origin") || "").replace(/\/+$/, "").toLowerCase();
        const own = `${req.protocol}://${req.get("host")}`.toLowerCase();
        if (origin && origin !== own && !origins.has(origin)) {
            return res.status(403).json({ error: "This service can only be used from the SudPixel website." });
        }
        // Google connection status: always "not connected" on the public site.
        if (req.method === "GET" && (req.path === "/gsc/status" || req.path === "/ga4/status")) {
            return res.json({ configured: false, connected: false });
        }
        // 2. Allow-list.
        if (req.method !== "OPTIONS" && !PUBLIC_ROUTES.has(`${req.method} /api${req.path}`)) {
            return res.status(404).json({ error: "Not available on the public website." });
        }
        next();
    });

    // 3. Rate limits per visitor (your own scan + up to 4 competitors fit in one session).
    const hour = 3600000;
    app.use("/api/seo-audit", limiter("scan", num("SCANS_PER_HOUR", 12), hour, "You've reached the limit of free website checks for now."));
    app.use("/api/free-signals", limiter("free", num("FREE_SIGNALS_PER_HOUR", 24), hour, "Too many checks from your network."));
    app.use("/api/domain-overview", limiter("domain", num("KEYWORD_LOOKUPS_PER_HOUR", 12), hour, "Too many keyword lookups from your network."));
    app.use("/api/keyword-metrics", limiter("kw", num("KEYWORD_LOOKUPS_PER_HOUR", 12), hour, "Too many keyword lookups from your network."));
    app.use("/api/page-speed", limiter("pagespeed", num("PAGESPEED_PER_HOUR", 20), hour, "Too many speed tests from your network."));
    app.use("/api/keyword-research", limiter("kwresearch", num("KEYWORD_LOOKUPS_PER_HOUR", 12), hour, "Too many keyword lookups from your network."));
    console.log(`Public mode: API limited to the public page. Allowed sites: ${[...origins].join(", ")}`);
}

module.exports = { register, PUBLIC };
