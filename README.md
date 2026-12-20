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

### Official colors (manufacturer-colors.json)

`manufacturer-colors.json` sits next to `server.js`. It holds each maker's own product list and color names (3,678 colors, 348 products, 14 brands, PLA / PETG / ABS / ASA / TPU / PA-CF only), read from the makers' sites on the date in its `checked` field.

- **Products** are merged into the Product list on startup. Anything you typed yourself is kept; if it has the same name as an official product it is linked to that product's colors.
- **Colors** are read from the file when you pick a product. They are not copied into the database. Update the list by replacing the file and redeploying.
- Picking a color fills the name and, when the maker publishes one, the hex (Bambu Lab and eSun do). Other brands have names only, so the hex stays blank and the swatch is hatched until you set one. Nothing is guessed.
- Bambu Lab colors also keep Bambu's color code.
- **Custom color…** is always the last option for anything not on the list.
- **Log order** uses the same Brand → Product → Color pickers. The color is added to stock when the order arrives. PLA-CF is the CF tab of PLA there too.
- A CF or GF product with no variant material yet (e.g. PETG-CF) gets one created automatically, marked abrasive, so its stock is never used for plain PETG requests. It runs on no printer until you enable it under Fleet.


### Product page and slicer profiles (filament-profiles.csv)

Open any product from its material page with **Product ›**. The page shows the specs, a data sheet link, a photo, stock by color, and the exact profile name to select in each slicer: **Bambu Studio (H2C)** and **Orca-FlashForge (AD5X)**.

- **The profile list** is your slicer export (`filament-profiles.csv`, shipped next to `server.js` and loaded the first time the server starts). When your slicer profiles change, re-export it and use **Filament → Slicer profiles → Upload profile list (CSV)**. A wrong file is refused and the old list is kept.
- **Linking is by name only.** A product stores just the profile's name (`profiles: { bambu, orca }`). The temperatures, plate temperature, density and max flow shown on the page are read from the list row each time and are never stored on the product, so Print Hub holds no slicer settings.
- **Automatic links** are made only when a product's name is *exactly* a profile's name (for example "Bambu PLA Matte"). Other brands name their profiles differently, so use **Link a profile** on the product page: it lists the same brand's profiles first and nothing is linked until you pick one. Links you set yourself are never replaced by an upload.
- **Missing profiles are flagged.** After an upload, any linked profile that is no longer in the list is shown on the Filament page and marked "Not in the latest profile list" on its product.
- **Data sheet, photo and maker page** are web addresses you paste in with *Add data sheet / photo*. Only http(s) links are accepted.


### Adding a product: Brand → Filament type → Product → Specifications → Color & amount

- **Filament type** lists only the types that brand makes (from `manufacturer-colors.json`) and starts on the page you are on.
- **Product** lists your products for that brand and type. **+ New product…** shows a **Variant** list of the maker's products for that type, grouped by variant tab. Picking one selects it if you already have it, or creates it in the right tab. **Other…** keeps the plain name and variant boxes.
- **Specifications** (step 4) reads the maker's page from the Print Hub server the first time a product is picked: the data sheet (PDF) if the page links one, otherwise the spec text on the page. It reads nozzle and bed temperature, print speed, drying, density, tensile strength and heat resistance, plus flexural and impact strength when listed. Each value links to where it came from.
- **A value is filled in only when the text states it**, in range and with its unit. Anything else stays blank for you to type. Fahrenheit values are not converted, and pages drawn by scripts give nothing. Several sites refuse automatic reads; you then get a message and blank fields.
- **Every field is editable**, before saving and later on the product page (**Specifications → Save specifications**). A value you change or type is marked *entered by me*; **Add a row** adds your own name + value rows.
- **Refresh specs** updates only values marked *from maker*, and adds newly published ones. It never replaces anything you entered.
- Specs are saved on the product, so the next spool reuses them. Log order skips this step.
- **Safety:** the fetch runs only for an admin, only reads http(s) pages, and refuses private, local and cloud-metadata addresses (also when a page redirects there). `ALLOW_PRIVATE_FETCH=1` lifts that for testing against a local server only; leave it unset on Render.
- `specs.js` holds the reader; it needs no packages.
