# Business Buddies 🤝

**Multi Partner Side Hustle Manager**

A mobile-friendly project ledger and inventory tracking app for partners who flip thrift, buy storage units, and sell across eBay, Facebook Marketplace, and private sales.

## Files

| File | What it is |
|---|---|
| `index.html` | The whole app |
| `sw.js` | Offline support (also saves the Tailwind, font and QR files after the first online launch) |
| `manifest.json`, icons, `logo.jpg` | Install-to-home-screen files |
| `businessbuddies-worker.js` | The Cloudflare Worker: AI scans, barcode lookup, partner sync, trial and subscription checks |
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

**How the trial and subscription work now.** The worker, not the phone, keeps each install's 14-day trial clock and paid status. After the trial the AI routes and anything that changes shared data return "trial ended"; viewing, exporting, leaving a project and recovering access stay open. The 300 AI scans a month are counted per install on the server, and only after Gemini answers.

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

## Barcode lookup

The worker's `/lookup-barcode` asks Open Library and Google Books (ISBNs) and UPCitemdb, Open Products Facts, Open Food Facts, Open Beauty Facts and Open Pet Food Facts (everything else) at the same time, and caches every hit for 90 days (in `BB_CATALOG_DB` if bound, otherwise `BB_SYNC_DB`). UPCitemdb's free address is capped at 100 requests a day per network address, so the worker pauses it for an hour when it says no. Optional secret `UPCITEMDB_KEY` switches to their paid API (DEV plan, 20,000 lookups a day). The AI web-search fallback only runs when the app sends `ai=1`, after the person agrees.
