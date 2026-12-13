# Print Hub

3D print library, request and review hub (Air Force night-ops theme). Zero dependencies, runs on Node 18+.

All files live in the repo root (no folders):

- `server.js`, `package.json`, `render.yaml` – server and deploy config
- `index.html`, `styles.css`, `site.js`, `core.js`, `seed.js`, `sw.js`, `manifest.webmanifest`, `offline.html` – the website and installable mobile app
- `*.png` – logos and app icons

**Run locally:** `node server.js` then open http://localhost:8080 (set `ADMIN_PASSWORD` to choose the admin password).
**Preview without a server:** double-click `index.html` (demo mode, admin password `admin`).
**Deploy:** Render -> New -> Blueprint -> select this repo -> enter `ADMIN_PASSWORD`.
**Install as a phone app:** open the live HTTPS site and tap *Install App* in the menu (iPhone: Share -> Add to Home Screen).
**Update installed apps:** after changing site files, bump `VERSION` in `sw.js`.

Environment variables: `PORT`, `ADMIN_PASSWORD`, `DATA_DIR` (set to the Render disk, `/var/data`), `TRUST_PROXY=1`, `MAX_UPLOAD_MB`, plus the optional dev-request alert settings below.

## Dev Requests (admin -> developer tickets)

Admin -> **Dev Requests** lets an admin submit a change / bug / feature request (title, type, priority, where in the app, details). Every request is saved with an ID (`DEV-0001`…), a status (New, In progress, Needs info, Done, Won't do) and a history, and the developer is alerted immediately. Tickets are stored in `db.json` but are deliberately **not** part of Export/Import backups, so restoring a backup never overwrites them.

Alerts are configured with environment variables (set them in the Render dashboard -> Environment). Use either or both:

| Variable | Purpose |
| --- | --- |
| `DEV_NOTIFY_EMAIL` | Developer's email address (comma-separate several). |
| `RESEND_API_KEY` | API key from [resend.com](https://resend.com) (free tier is plenty). Required for email. |
| `MAIL_FROM` | Optional. Defaults to `Print Hub <onboarding@resend.dev>`, which Resend only delivers to the email address your Resend account was created with. To email anyone else, verify your own domain in Resend and set e.g. `Print Hub <hub@yourdomain.com>`. |
| `DEV_WEBHOOK_URL` | Slack, Discord, Teams or any URL that accepts a JSON POST. A `https://ntfy.sh/<your-topic>` URL gives instant phone push notifications. |
| `PUBLIC_URL` | Optional. Your live address; used for the "Open in Print Hub" link in alerts. |

**Screenshots:** requests can include up to 3 images (5 MB each, PNG/JPG/WebP/GIF), picked from disk or pasted from the clipboard. They are stored privately (admin-only) and attached to the developer's email. Webhook alerts mention them but can't carry them.

**Status emails:** when a request's status or notes change, the requester (the reply email on the ticket) is emailed automatically unless "Email the requester" is unticked. Replies go to the developer (`DEV_NOTIFY_EMAIL`). This needs `RESEND_API_KEY`.

**Test it:** the Dev Requests tab has a **Send test alert** button that verifies your setup without creating a ticket.

If no channel is configured, or an alert fails, the ticket is still saved and the Dev Requests tab shows a warning; use **Send alert again** on a ticket to retry. Locally, run e.g. `DEV_WEBHOOK_URL=https://ntfy.sh/my-topic ./start-local.sh`.

## Filament pages (brand → product → color)

Admin → **Filament** has one page per material (PLA, PETG, …). Each page has a tab per kind of filament you have in stock (Basic, Matte, Silk+, CF …) plus **Colors used before** for colors that hit 0 g.

- **+ Add filament** walks Brand → Product → Color & amount (spools × size). Pick a brand or **+ Add brand** (name + website); pick a product or **+ New product** (its *variant tab* decides where it shows).
- The starter brands are 3D-Fuel, Amolen, Bambu Lab, CookieCad, Creality, Elegoo, eSun, Inland, Overture, Polymaker, Protopasta, Prusament, Sunlu and Voxel. Check their website links and edit any that are wrong.
- Stock you had before sits under **[Unknown brand]**. Open an entry and pick its brand and product to file it properly.
- CF/GF filaments show as a tab on their base material's page (PLA-CF is the CF tab on PLA). Under the hood they stay separate materials, so printers, hardened-nozzle rules and requests work as before. To make another one (e.g. PLA-GF), use **New material type** and set *Variant of*.
- Requests still match on material + color: "Black PLA" adds up every brand's Black PLA. When a print is marked printed, the grams come off the smallest spool that covers it (or the biggest first if none does), and the history note says which.
- Visitors never see brands or products, only the merged colors.
- Backups (Settings → Export) include brands and products.
