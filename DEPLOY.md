# Deploying Print Hub (with Dev Request email alerts)

This folder is the complete, deploy-ready app. It has **no dependencies** (no `npm install` needed) and needs Node 18+.

## 0. Before you start (2 minutes, recommended)
On your live site: Admin → Settings → **Export** and keep the backup file. Updating is additive (your data is migrated automatically and untouched), but a backup is cheap insurance.

## 1. Set up email (Resend)
1. Create a free account at https://resend.com and go to **API Keys → Create API Key**. Copy it (starts with `re_`).
2. Decide who gets alerts:
   - **Only you, quickest:** use your own Resend sign-up email as `DEV_NOTIFY_EMAIL`. The default sender (`onboarding@resend.dev`) works for that address only.
   - **Anyone else (and requester status emails to other admins):** in Resend → **Domains**, add and verify a domain you own, then set `MAIL_FROM` to e.g. `Print Hub <hub@yourdomain.com>`.

## 2. Push the code
Replace the contents of your existing GitHub repo with the files in this folder (keep the hidden `.gitignore`), then:
```
git add -A && git commit -m "Add Dev Requests, screenshots, status emails" && git push
```
Render auto-deploys on push. (If you deploy by Blueprint, Render will ask for the new variables below on sync.)

## 3. Add environment variables in Render
Dashboard → your service → **Environment**. Keep the existing ones (`ADMIN_PASSWORD`, `DATA_DIR=/var/data`, `TRUST_PROXY=1`, ...) and add:

| Variable | Value |
| --- | --- |
| `DEV_NOTIFY_EMAIL` | your email (comma-separate several) |
| `RESEND_API_KEY` | the key from step 1 |
| `MAIL_FROM` | only if you verified a domain |
| `PUBLIC_URL` | your live address, e.g. `https://print-hub.onrender.com` (used for links in emails) |
| `DEV_WEBHOOK_URL` | optional: Slack / Discord / ntfy.sh URL for instant push |

Saving variables restarts the service. Never put the API key in the code or in GitHub.

## 4. Verify
1. Open the live site → Admin → **Dev Requests**. The green "Alerts on" panel should name Email.
2. Click **Send test alert**. An email should arrive within a minute (check spam the first time).
3. Submit a real request with a screenshot. The email arrives with the image attached.
4. Open the request, change the status with a note, and leave "Email the requester" ticked. The address on the ticket gets an email.

## Troubleshooting
- **"Alerts" panel shows a red warning:** `DEV_NOTIFY_EMAIL` and/or `RESEND_API_KEY` is missing or misspelled. Check the Render Environment tab.
- **Failed with `403 ... only send testing emails to your own email address`:** you are using the default sender. Verify a domain in Resend and set `MAIL_FROM`.
- **Failed with `401`:** the API key is wrong or revoked; create a new one.
- **Anything else:** Render → Logs; lines starting with `[notify]` show the exact reason. Tickets are always saved even when an alert fails; use **Send alert again** on the ticket.
- **Phone apps look stale after deploy:** the service worker version was bumped; reopen the app once or twice.

## Rolling back
Render → **Deploys** → pick the previous deploy → **Rollback**. Data lives on the persistent disk and is unaffected (tickets simply won't show in the older version).
