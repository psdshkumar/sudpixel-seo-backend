# SudPixel SEO Tools — backend (API)

Node/Express API for the public "Free Website Check". Deploy on Render (free web service).

**Render settings**
- Build command: `npm install`
- Start command: `node server.js`
- Health check path: `/api/health`

**Environment variables (set in Render dashboard, not in the repo):**
- `PUBLIC_MODE=true`
- `SERVE_FRONTEND=false`   (the pages are hosted separately on sudpixel.in)
- `TRUST_PROXY=1`
- `ALLOWED_ORIGINS=https://check.sudpixel.in,https://sudpixel.in,https://www.sudpixel.in`
- `PAGESPEED_API_KEY=...`  (already have one)
- Optional later: `OPEN_PAGERANK_API_KEY`, `CRUX_API_KEY`, `BREVO_API_KEY`, `LEAD_FROM_EMAIL`, `LEAD_NOTIFY_EMAIL`, `ADMIN_KEY`
