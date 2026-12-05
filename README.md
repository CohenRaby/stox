# Stox

A mobile-first stock research app: market dashboard, AI outlooks on 150 tickers, Ask Stox AI, and Stox Pro subscriptions. **Not financial advice.**

| Path | What it is |
| --- | --- |
| `index.html` | The whole app (single file, no build step). Config block at the top of the `<script>`. |
| `terms.html`, `privacy.html` | Terms of Service and Privacy Policy. |
| `manifest.json`, `icons/` | Add to Home Screen support. |
| `worker/` | Cloudflare Worker: `/health`, `/quotes` (Finnhub), `/ask` (Gemini), `/stripe-webhook`, `/verify`. No npm dependencies. |
| `test/` | Mock upstreams, Worker route tests, headless browser tests. |
| `original/` | The untouched original `stox.html` and its readme, for reference. |
| `tools/apply-launch-patch.py` | The script that produced `index.html` from the original (provenance). |
| `DEPLOY.md` | Step-by-step deploy guide. |

## Config (top of `index.html`)

```js
var API_BASE = '';                    // Worker URL. Empty = offline: simulated prices, built-in AI, demo checkout
var STRIPE_PAYMENT_LINK = '';         // monthly Payment Link
var STRIPE_PAYMENT_LINK_ANNUAL = '';  // annual Payment Link (optional)
var STRIPE_PORTAL_LINK = '';          // Stripe customer portal login link (optional)
```

With everything empty, the app behaves exactly like the original prototype.
