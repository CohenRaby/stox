# Deploying Stox

Everything here runs on free tiers. Do the parts in order. Each part ends with a check, so you know it worked before moving on.

Throughout, replace:

- `YOUR-GITHUB-USERNAME` with the GitHub username
- `YOUR-WORKER-URL` with the Worker URL you get in Part 3, for example `https://stox-api.yourname.workers.dev`

**Never paste a key or secret into `index.html`, a commit, or a chat.** Keys only go into `wrangler secret put` (Part 3).

---

## Part 1: Put the app online (GitHub Pages)

1. Create a new **public** repository named `stox` at <https://github.com/new>. Leave "Add a README" unticked.
2. From this folder, push the code:

   ```bash
   git remote add origin https://github.com/YOUR-GITHUB-USERNAME/stox.git
   git branch -M main
   git push -u origin main
   ```

3. On GitHub, open **Settings → Pages**. Under "Build and deployment", set **Source: Deploy from a branch**, **Branch: `main`**, **folder: `/ (root)`**, and click **Save**.
4. Wait about a minute, then open `https://YOUR-GITHUB-USERNAME.github.io/stox/`.

**Check:** the app loads, and you can finish onboarding with the demo card `4242 4242 4242 4242`. Prices are still simulated at this point, which is expected.

---

## Part 2: Get the two API keys (an adult account holder)

| Key | Where | Free tier |
| --- | --- | --- |
| `FINNHUB_API_KEY` | <https://finnhub.io/register>, then the dashboard shows the key | 60 calls/min |
| `GEMINI_API_KEY` | <https://aistudio.google.com/apikey>, then **Create API key** | Free tier rate limits apply. On the free tier Google may use prompts to improve its products (the Privacy page says so). |

Keep them somewhere private for the next step.

---

## Part 3: Deploy the Worker (Cloudflare)

You need Node.js 18 or newer (<https://nodejs.org>) and a free Cloudflare account (<https://dash.cloudflare.com/sign-up>).

```bash
cd worker

# 1. Sign in to Cloudflare (opens a browser)
npx wrangler login

# 2. Create the KV namespace that stores verified payments
npx wrangler kv namespace create STOX_KV
#    It prints an id. Paste it into wrangler.toml in place of REPLACE_WITH_KV_NAMESPACE_ID
```

3. In `worker/wrangler.toml`, set `ALLOWED_ORIGIN = "https://YOUR-GITHUB-USERNAME.github.io"`. That's the origin only, with no `/stox` and no trailing slash. To also test from your computer, list both, separated by a comma: `"https://YOUR-GITHUB-USERNAME.github.io,http://localhost:8080"`.

4. Add the secrets. Each command asks you to paste the value:

   ```bash
   npx wrangler secret put FINNHUB_API_KEY
   npx wrangler secret put GEMINI_API_KEY
   ```

   (`STRIPE_WEBHOOK_SECRET` comes in Part 5.)

5. Deploy:

   ```bash
   npx wrangler deploy
   ```

   It prints the Worker URL (`https://stox-api.<something>.workers.dev`). That is `YOUR-WORKER-URL`.

**Check:**

```bash
curl YOUR-WORKER-URL/health
# {"ok":true,"services":{"quotes":true,"ai":true,"stripeWebhook":false,"kv":true},...}
```

`/quotes` and `/ask` deliberately refuse requests that don't come from `ALLOWED_ORIGIN`. You test those from the app in Part 4.

> If `wrangler deploy` complains about `[[ratelimits]]`, update Wrangler (`npm i -g wrangler@latest`) or delete the two `[[ratelimits]]` blocks. The Worker falls back to a simpler built-in limiter.

---

## Part 4: Switch the app to live data and real AI

1. In `index.html`, near the top of the `<script>`, set:

   ```js
   var API_BASE = 'YOUR-WORKER-URL';
   ```

2. Commit and push:

   ```bash
   git commit -am "Use live Worker" && git push
   ```

**Check (after about a minute):** open the site and wait about 20 seconds. The movers board footer changes from "simulated feed" to "Live quotes, may be delayed". Ask Stox AI a question. The answer's "Factors used" line should start with "Google Gemini".

How the quote budget works: each phone asks for at most 10 symbols every 20 seconds. Held, watched and on-screen tickers come first, and the rest rotate slowly. The Worker caches each symbol for 45 s and caps itself at 50 Finnhub calls a minute. Any ticker without a fresh real quote keeps the simulated price, so nothing goes blank. The four index tiles (S&P 500, Nasdaq, Dow, Russell) stay simulated, because Finnhub's free plan doesn't include index levels.

---

## Part 5: Real payments (Stripe, adult account holder)

Do all of this in **Test mode** first (toggle at the top of the Stripe dashboard), then repeat it in live mode.

### 5a. Product and Payment Links

1. Go to **Product catalog → Add product**: name "Stox Pro", recurring price **$14.99 / month**. Add a second price: **$119.99 / year**.
2. Go to **Payment Links → New**, choose the monthly price.
   - Optional: under subscriptions, tick **Include a free trial** and set it to 3 days, so it matches the in-app trial wording.
   - Under **After payment**, choose **Don't show confirmation page → Redirect customers to your website** and enter:

     ```
     https://YOUR-GITHUB-USERNAME.github.io/stox/?checkout=success&session_id={CHECKOUT_SESSION_ID}
     ```

     Type `{CHECKOUT_SESSION_ID}` exactly like that. Stripe fills it in.
   - Create the link and copy it (`https://buy.stripe.com/...`).
3. Repeat step 2 for the annual price.

### 5b. Webhook (this is what proves a payment really happened)

1. Go to **Developers → Webhooks → Add endpoint**.
2. Endpoint URL: `YOUR-WORKER-URL/stripe-webhook`
3. Select these events:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
4. Save, then click **Reveal** under "Signing secret" (`whsec_...`) and store it:

   ```bash
   cd worker
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   ```

   Test mode and live mode have different signing secrets. When you switch to live, put the live one in.

### 5c. Customer portal (so subscribers can cancel)

1. Go to **Settings → Billing → Customer portal**, turn it on, and allow cancelling subscriptions.
2. Copy the **customer portal login link** (`https://billing.stripe.com/p/login/...`).

### 5d. Paste the links into the app

In `index.html`:

```js
var STRIPE_PAYMENT_LINK = 'https://buy.stripe.com/...';         // monthly
var STRIPE_PAYMENT_LINK_ANNUAL = 'https://buy.stripe.com/...';  // annual
var STRIPE_PORTAL_LINK = 'https://billing.stripe.com/p/login/...';
```

```bash
git commit -am "Stripe payment links" && git push
```

**Check (test mode):** in the app, choose a plan, tap **Continue to Stripe**, and pay with `4242 4242 4242 4242`, any future date, and any CVC. Stripe sends you back to the app, it shows "Checking your payment with Stripe…", and then Pro switches on. In Stripe, **Developers → Webhooks → your endpoint** should show the events delivered with status 200.

How it works: the app adds `client_reference_id=stox_<plan>_<device id>` to the link. Stripe sends a signed webhook to the Worker, and the Worker checks the signature and saves the session in KV. After the redirect, the app calls `/verify?session_id=...` (or `/verify?ref=<device id>` from the original tab) and only turns Pro on if Stripe recorded the payment. Without `API_BASE` set, the old prototype button is used instead.

---

## Running it locally (optional)

```bash
# app
python3 -m http.server 8080        # then open http://localhost:8080

# worker, with fake keys (the *_BASE_URL lines point at local mock servers; drop them to call the real APIs)
cd worker
cat > .dev.vars <<'VARS'
FINNHUB_API_KEY=test-finnhub
GEMINI_API_KEY=test-gemini
STRIPE_WEBHOOK_SECRET=whsec_test123
FINNHUB_BASE_URL=http://127.0.0.1:9911/finnhub/quote
GEMINI_BASE_URL=http://127.0.0.1:9911/gemini/
ALLOWED_ORIGIN=http://127.0.0.1:8080,http://localhost:8080
ALLOW_NO_ORIGIN=true
VARS
npx wrangler dev --port 8787
```

`.dev.vars` is git-ignored. Never commit real keys. The `*_BASE_URL` and `ALLOW_NO_ORIGIN` variables are for local testing only, so don't set them in production.
