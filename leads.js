// ======================================
// LEADS: free report requests from the public website check
// ======================================
// POST /api/leads            -> save the lead, email the PDF report to the visitor,
//                               and notify you (needs BREVO_API_KEY, free plan is enough)
// GET  /api/leads/export     -> download all leads as CSV (needs ADMIN_KEY)
//
// Leads are saved one per line in backend/data/leads.jsonl. Move to a database
// (Supabase, PostgreSQL) once you have many leads.

const fs = require("fs");
const path = require("path");
const express = require("express");

const DATA_DIR = path.join(__dirname, "data");
const LEADS_FILE = path.join(DATA_DIR, "leads.jsonl");
const MAX_PDF_BYTES = 3 * 1024 * 1024;

const env = name => String(process.env[name] || "").trim();
const clip = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i;

// Simple per-IP limit: protects your email quota from bots.
const hits = new Map();
function tooMany(ip) {
    const now = Date.now();
    const limit = Number(env("LEADS_PER_HOUR")) || 6;
    const recent = (hits.get(ip) || []).filter(t => now - t < 3600000);
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 5000) for (const [key, times] of hits) if (!times.some(t => now - t < 3600000)) hits.delete(key);
    return recent.length > limit;
}

function saveLead(lead) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LEADS_FILE, JSON.stringify(lead) + "\n", { mode: 0o600 });
}

function readLeads() {
    if (!fs.existsSync(LEADS_FILE)) return [];
    return fs.readFileSync(LEADS_FILE, "utf8").split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

async function sendBrevo(message) {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": env("BREVO_API_KEY"), "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || `Brevo HTTP ${response.status}`);
    }
}

function brand() {
    return {
        name: env("BRAND_NAME") || "SudPixel",
        fromEmail: env("LEAD_FROM_EMAIL"),
        notifyEmail: env("LEAD_NOTIFY_EMAIL"),
        phone: env("BRAND_PHONE"),
        whatsapp: env("BRAND_WHATSAPP").replace(/\D/g, ""),
        website: env("BRAND_WEBSITE"),
        bookingUrl: env("BRAND_BOOKING_URL")
    };
}

function visitorEmail(lead, b) {
    const s = lead.summary || {};
    const issues = (s.topIssues || []).slice(0, 3).map(i => `<li><b>${escapeHtml(i.name)}</b> (${escapeHtml(i.priority)}): ${escapeHtml(i.finding)}</li>`).join("");
    const contact = [
        b.bookingUrl && `<a href="${escapeHtml(b.bookingUrl)}">Book a free 15-minute call</a>`,
        b.whatsapp && `<a href="https://wa.me/${b.whatsapp}">Chat on WhatsApp</a>`,
        b.phone && `Call ${escapeHtml(b.phone)}`
    ].filter(Boolean).join(" &nbsp;·&nbsp; ");
    return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#26334c;line-height:1.55;max-width:560px">
<p>Hi ${escapeHtml(lead.name.split(" ")[0])},</p>
<p>Thanks for checking <b>${escapeHtml(lead.host)}</b> with ${escapeHtml(b.name)}. Your full website health report is attached as a PDF.</p>
<p style="font-size:16px"><b>Site health: ${escapeHtml(s.score ?? "n/a")}/100</b>${s.performance != null ? ` &nbsp;·&nbsp; Mobile speed: ${escapeHtml(s.performance)}/100` : ""}${s.criticalIssues != null ? ` &nbsp;·&nbsp; ${escapeHtml(s.criticalIssues)} high-priority issues` : ""}</p>
${issues ? `<p>The issues hurting your website most right now:</p><ol>${issues}</ol>` : ""}
<p>Want help fixing these? Reply to this email${contact ? ` or: ${contact}` : ""}.</p>
<p>Team ${escapeHtml(b.name)}${b.website ? `<br><a href="${escapeHtml(b.website)}">${escapeHtml(b.website.replace(/^https?:\/\//, ""))}</a>` : ""}</p>
<p style="font-size:11px;color:#8a94a6">You received this because you asked for a website report on our site. Reply "unsubscribe" and we won't email you again.</p>
</div>`;
}

function notifyEmail(lead) {
    const s = lead.summary || {};
    const rows = [
        ["Name", lead.name], ["Email", lead.email], ["WhatsApp / phone", lead.phone || "-"], ["Business", lead.business || "-"],
        ["Website", lead.website], ["Site health", s.score != null ? `${s.score}/100` : "-"], ["Mobile speed", s.performance != null ? `${s.performance}/100` : "-"],
        ["High-priority issues", s.criticalIssues ?? "-"], ["Competitor", lead.competitor || "-"], ["Marketing consent", lead.marketingConsent ? "Yes" : "No"], ["Time", lead.createdAt]
    ];
    return `<div style="font-family:Arial,sans-serif;font-size:14px"><h2 style="margin:0 0 10px">New website-check lead</h2><table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#6b7891">${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`).join("")}</table>
${lead.phone ? `<p><a href="https://wa.me/${escapeHtml(lead.phone.replace(/\D/g, ""))}">Open WhatsApp chat</a></p>` : ""}</div>`;
}

function csvCell(value) {
    const text = String(value ?? "");
    // Leading = + - @ would run as a formula in Excel.
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
}

function register(app) {
    const bigJson = express.json({ limit: "5mb" });

    app.post("/api/leads", bigJson, async (req, res) => {
        try {
            const ip = req.ip || req.socket?.remoteAddress || "unknown";
            if (tooMany(ip)) return res.status(429).json({ error: "Too many report requests from this network. Please try again in an hour." });
            const body = req.body || {};
            if (body.company_website) return res.json({ ok: true, emailed: false }); // honeypot field: bots fill it, people don't

            const lead = {
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
                createdAt: new Date().toISOString(),
                name: clip(body.name, 80),
                email: clip(body.email, 120).toLowerCase(),
                phone: clip(body.phone, 20),
                business: clip(body.business, 80),
                website: clip(body.website, 300),
                host: clip(body.host, 120),
                competitor: clip(body.competitor, 300),
                marketingConsent: Boolean(body.marketingConsent),
                summary: {
                    score: Number.isFinite(Number(body.summary?.score)) ? Number(body.summary.score) : null,
                    performance: Number.isFinite(Number(body.summary?.performance)) ? Number(body.summary.performance) : null,
                    criticalIssues: Number.isFinite(Number(body.summary?.criticalIssues)) ? Number(body.summary.criticalIssues) : null,
                    topIssues: (Array.isArray(body.summary?.topIssues) ? body.summary.topIssues : []).slice(0, 5).map(i => ({ name: clip(i?.name, 80), priority: clip(i?.priority, 10), finding: clip(i?.finding, 200) }))
                },
                ip
            };
            if (!lead.name) return res.status(400).json({ error: "Please enter your name." });
            if (!EMAIL_RE.test(lead.email)) return res.status(400).json({ error: "Please enter a valid email address." });
            if (lead.phone && !/^\+?[\d\s-]{7,20}$/.test(lead.phone)) return res.status(400).json({ error: "Please enter a valid WhatsApp / phone number." });
            if (!lead.host) return res.status(400).json({ error: "Run a website check first." });

            saveLead(lead);
            console.log(`New lead: ${lead.name} <${lead.email}> for ${lead.host}`);

            let emailed = false;
            let emailError = "";
            const b = brand();
            if (env("BREVO_API_KEY") && b.fromEmail) {
                const pdf = typeof body.pdfBase64 === "string" ? body.pdfBase64.replace(/^data:application\/pdf;[^,]*,/, "") : "";
                const attachment = pdf && pdf.length * 0.75 <= MAX_PDF_BYTES && /^[A-Za-z0-9+/=]+$/.test(pdf)
                    ? [{ name: `${lead.host}-website-report.pdf`, content: pdf }] : undefined;
                try {
                    await sendBrevo({
                        sender: { name: b.name, email: b.fromEmail },
                        to: [{ email: lead.email, name: lead.name }],
                        replyTo: { email: b.notifyEmail || b.fromEmail, name: b.name },
                        subject: `Your website report for ${lead.host}`,
                        htmlContent: visitorEmail(lead, b),
                        ...(attachment ? { attachment } : {})
                    });
                    emailed = true;
                } catch (error) {
                    emailError = error.message;
                    console.error("Lead email failed:", error.message);
                }
                if (b.notifyEmail) {
                    sendBrevo({
                        sender: { name: `${b.name} website`, email: b.fromEmail },
                        to: [{ email: b.notifyEmail }],
                        replyTo: { email: lead.email, name: lead.name },
                        subject: `New lead: ${lead.name} · ${lead.host}${lead.summary.score != null ? ` · ${lead.summary.score}/100` : ""}`,
                        htmlContent: notifyEmail(lead)
                    }).catch(error => console.error("Lead notification failed:", error.message));
                }
            }
            res.json({ ok: true, emailed, emailConfigured: Boolean(env("BREVO_API_KEY") && b.fromEmail), ...(emailError ? { emailError: "We couldn't email the report, but it has been downloaded." } : {}) });
        } catch (error) {
            console.error("Lead save failed:", error.message);
            res.status(500).json({ error: "Could not save your request. Please try again." });
        }
    });

    // Delete everything saved for one email address (privacy / deletion requests).
    // Browser: /api/leads/delete?key=YOUR_ADMIN_KEY&email=person@example.com
    app.get("/api/leads/delete", (req, res) => {
        const key = env("ADMIN_KEY");
        const given = String(req.get("x-admin-key") || req.query.key || "");
        if (!key || key.length < 12 || given !== key) return res.status(401).json({ error: "Set ADMIN_KEY (12+ characters) in backend/.env and pass it as ?key=..." });
        const email = clip(req.query.email, 120).toLowerCase();
        if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Add &email=person@example.com" });
        const all = readLeads();
        const keep = all.filter(l => String(l.email || "").toLowerCase() !== email);
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(LEADS_FILE, keep.map(l => JSON.stringify(l)).join("\n") + (keep.length ? "\n" : ""), { mode: 0o600 });
        console.log(`Deleted ${all.length - keep.length} lead(s) for ${email}`);
        res.json({ ok: true, deleted: all.length - keep.length });
    });

    app.get("/api/leads/export", (req, res) => {
        const key = env("ADMIN_KEY");
        const given = String(req.get("x-admin-key") || req.query.key || "");
        if (!key || key.length < 12 || given !== key) return res.status(401).json({ error: "Set ADMIN_KEY (12+ characters) in backend/.env and pass it as ?key=..." });
        const head = ["createdAt", "name", "email", "phone", "business", "website", "competitor", "score", "performance", "criticalIssues", "marketingConsent"];
        const lines = readLeads().map(l => [l.createdAt, l.name, l.email, l.phone, l.business, l.website, l.competitor, l.summary?.score, l.summary?.performance, l.summary?.criticalIssues, l.marketingConsent ? "yes" : "no"].map(csvCell).join(","));
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
        res.send("﻿" + [head.join(","), ...lines].join("\n"));
    });
}

module.exports = { register };
