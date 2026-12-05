# deild

**Multi Partner Side Hustle Manager**

A mobile-friendly project ledger and inventory tracking app for partners who flip thrift, buy storage units, and sell across eBay, Facebook Marketplace, and private sales.

## Files

| File | What it is |
|---|---|
| `index.html` | The whole app |
| `sw.js` | Offline support (the app itself needs no downloads at launch) |
| `manifest.json`, icons, `favicon.svg`, `logo.jpg` | Install-to-home-screen files |
| `deild-mark.svg`, `deild-logo-light.svg`, `deild-logo-dark.svg` | Master vector logo files (mark only, and full lockup for light and dark backgrounds) |
| `tailwind.css`, `fonts.css`, `*.woff2`, `qrcode.min.js`, `jsqr.min.js` | Styles, fonts and QR library bundled with the app so it no longer downloads them at launch. `tailwind.css` is built from the classes used in `index.html`, so it needs rebuilding after new Tailwind classes are added |
| `businessbuddies-worker.js` | The Cloudflare Worker: AI scans, partner sync, trial and subscription checks |
| `wrangler.example.toml` | Example worker config (KV, Durable Object, secrets list) |

## App: GitHub Pages

1. Upload `index.html`, `sw.js`, `manifest.json`, the icon files and `logo.jpg` to the `main` branch.
2. **Settings > Pages**: branch `main`, folder `/ (root)`. The app is then at `https://ericwoodliff54.github.io/businessbuddies/`.
3. On a phone, open that URL and use **Share > Add to Home Screen**.

## Worker: Cloudflare

**One-time setup after this update** (the AI and sync routes refuse to run without it):

1. Worker > **Settings > Variables and Secrets**: add a secret named `TOKEN_SECRET` with a long random value (for example the output of `openssl rand -hex 32`). Keep `GEMINI_API_KEY` as it is.
2. Paste the new `businessbuddies-worker.js` into the worker and deploy.
3. Optional but recommended: turn on the Durable Object so two phones can never overwrite each other. Copy `wrangler.example.toml` to `wrangler.toml`, put in your KV namespace id, and run `npx wrangler deploy`. Rooms already in KV move over by themselves the first time they are used.

**How the trial and subscription work now.** The worker, not the phone, keeps each install's 7-day trial clock and paid status. After the trial the AI routes and anything that changes shared data return "trial ended"; viewing, exporting, leaving a project and recovering access stay open. AI scans are counted per install on the server, and only after Gemini answers: 40 during the trial, 300 a month once subscribed, and 100 a day for everyone. Setting the `AI_DAILY_GLOBAL_CAP` variable adds an optional limit across all users (unset means none).

**Giving a tester (or yourself) paid access.** In the app, open the plan screen (the Trial/Pro pill) and copy the **Support ID**. Then, with `ADMIN_SECRET` set on the worker:

```
curl -X POST https://YOUR-WORKER/admin/grant -H "X-Admin-Secret: YOUR_ADMIN_SECRET" -d '{"installId":"SUPPORT-ID","days":365}'
```

`days: 0` takes access away again. When real subscriptions exist, RevenueCat calls `/revenuecat-webhook` and sets the same paid date (use each phone's Support ID as its RevenueCat app user id).

## Partner sign-in

- Each partner's phone holds its own key. The project owner invites partners who have not joined yet.
- A partner who already has a phone cannot be replaced by anyone else's invite.
- Every partner gets a **recovery code** when they join. It signs them back in on a new phone.
- No recovery code? Another partner can request a **lost-phone reset**. It waits 48 hours, everyone sees it, and the partner it is about can cancel it.
- Reversing a sale on a shared project needs the other partners' approval, and sold items cannot be deleted while the project is shared.

## AI model

Set the `GEMINI_MODEL` variable (for example `gemini-3.5-flash-lite`). If Google reports that model does not exist, the worker tries `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite`; override that list with `GEMINI_FALLBACK_MODELS`. Each AI call writes one log line with the model and token counts, so you can check real cost in the Cloudflare dashboard.

## AI test log (for checking cost and accuracy)

Open the app once at `https://<your-site>/#aitest`. That switches on an "AI test log" button (next to the backup buttons) on that phone and opens the log. Every AI call is listed with its model, tokens, estimated cost and time. Mark each answer Right or Wrong, type what it should have been, then tap Copy report or Download report.

To compare models on the same item, add a worker variable `ALLOW_MODEL_TEST` set to `1`, type a model name in the log's model box, and scan again. Remove the variable when you finish testing.
