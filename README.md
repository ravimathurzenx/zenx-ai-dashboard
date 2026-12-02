# ZenX AI – Performance dashboard

One internal web app for every client and platform (Meta, Google Ads, LinkedIn Ads), with:

| Page | What it does |
|---|---|
| **Overview** | All-clients scoreboard (cost per result vs goal, pacing, alerts). Pick a client to see KPIs vs goal and previous period, a daily chart, a platform split, an AI summary, and what needs attention. |
| **Performance** | Campaign → ad set / ad group → ad table for every platform, with change vs the previous period, sorting, search and CSV export. |
| **Action Center** | Live alerts using the same rules as the Slack scripts: tracking drops, disapproved ads, frequency, pause / refresh, scale, red line, funnel and pacing. You can mark alerts resolved (they stay hidden for 7 days) or add them to the team's growth tracker. |
| **Budget & Pacing** | Month-to-date spend vs monthly budget per platform, projected month-end spend, and the daily spend needed for the rest of the month. |
| **Ask ZenX AI** | Ask Claude questions about the client and dates you've selected. It answers only from the dashboard data and only recommends changes; it never makes them in the ad accounts. |
| **Settings** | Shows whether each platform's credentials are set, the connection status per client, and a **Test** button. |

Data is pulled live from each platform's API and cached for 5 minutes (past days are cached for 6 hours). The page refreshes every 5 minutes, and the ⟳ button forces a fresh pull.

---

## 1. Run it (5 minutes, sample data)

Needs **Node.js 18.17+**.

```bash
npm install
npm start            # → http://localhost:3000
```

With no `.env`, the app runs in **local mode**: there's no login, it only listens on localhost, and it uses the 3 sample clients in `config/clients.example.json`. All screens work.

## 2. Add your real clients

```bash
cp config/clients.example.json config/clients.json
```

Edit `config/clients.json`. Remove `"sample": true` from a client and enter its real account IDs. One entry per client:

```json
{
  "id": "amrutam",
  "name": "Amrutam Global",
  "currency": "INR",
  "timezone": "Asia/Kolkata",
  "resultLabel": "bookings",
  "resultUnit": "booking",
  "goals":   { "cprGoal": 400, "cprRed": 600, "maxCostPerVisit": 25, "targetConvRate": 0.05 },
  "budgets": { "monthly": 600000, "meta": 450000, "google": 150000 },
  "rules":   { "trackingMinSpend": 500, "pauseMinSpend": 1500, "freqCap": 1.6 },
  "campaignRules": [
    { "match": "TOF", "trackResults": false, "trackingCheck": false },
    { "match": "MOF", "freqCap": 2.0 }
  ],
  "platforms": {
    "meta":     { "accountId": "act_1234567890", "resultActionType": "offsite_conversion.custom.123456789" },
    "google":   { "customerId": "123-456-7890" },
    "linkedin": { "accountId": "512345678", "resultMetric": "leads" }
  }
}
```

* **goals**
  * `cprGoal`: the target cost per result.
  * `cprRed`: the red line.
  * `maxCostPerVisit`: the most you'll pay per landing-page visit.
  * `targetConvRate`: the share of visits that should convert (for example 0.05 = 5%).
* **rules** are alert thresholds, in the client's currency. Any you leave out use the defaults in `server/config.js`. **campaignRules** override them for any campaign whose name contains `match`.
* **Meta `resultActionType`** is the action type you count as a result. You'll usually use a custom conversion, written as `offsite_conversion.custom.<id>` (the ID is in Events Manager → Custom conversions). You can also use `lead`, `purchase`, or `offsite_conversion.fb_pixel_lead`. Add `revenueActionType` (for example `purchase`) to track revenue and ROAS.
* **Google** counts *Conversions* (your primary conversion actions).
* **LinkedIn `resultMetric`** is `leads` (Lead Gen Forms), `conversions` (website conversions) or `both`.

Restart the server after editing.

**Goals & budget from the dashboard.** Each client's Overview has a *Goals & budget* card with boxes for the cost-per-result goal, the red line and each monthly platform budget. Saved values apply straight away to alerts, pacing and the AI summary for the whole team. No restart is needed. They are stored in `data/targets.json` and override `clients.json`. Leave a box blank to fall back to the `clients.json` value.

## 3. Connect the platforms

Copy `.env.example` to `.env`, fill it in, and restart. Tokens stay on the server and never reach the browser.

### Meta (quickest; do this first)
1. In Business Settings, go to **System users**, add one with the Admin role, then click **Assign assets** and give it *view performance* on each ad account.
2. Click **Generate token**, choose your app (any Business-type app linked to the Business Manager), and tick **`ads_read`**.
3. Put the token in `META_ACCESS_TOKEN`. System-user tokens don't expire.

### Google Ads
Google Ads *scripts* can't feed an outside app, so this uses the **Google Ads API**.
1. **Developer token:** in the ZenX MCC, go to **Tools → API Center** and apply. A new token only works on test accounts until Google grants **Basic access**, which usually takes a few days. Apply for it straight away.
2. **OAuth client:** in Google Cloud Console, enable the *Google Ads API*, then go to Credentials and create an **OAuth client ID** (type Desktop).
3. **Refresh token:** sign in as a Google user with access to the MCC, with the scope `https://www.googleapis.com/auth/adwords`. The simplest way is the OAuth Playground (gear icon → "Use your own OAuth credentials").
4. Fill in the `GOOGLE_ADS_*` values. `GOOGLE_ADS_LOGIN_CUSTOMER_ID` is the MCC ID. Each client's `customerId` is its own account under the MCC.

### LinkedIn
1. At linkedin.com/developers, create an app and request the **Advertising API** product. Access needs LinkedIn's approval.
2. Generate a token with `r_ads` and `r_ads_reporting`, from a member who has access to the ad accounts.
3. Put it in `LINKEDIN_ACCESS_TOKEN`. Tokens last 60 days. Add the client ID, client secret and refresh token so the server can renew them automatically.
4. Each client's `accountId` is the number in Campaign Manager's URL.

LinkedIn is mapped as **campaign group → campaign → creative**, which matches Meta's campaign → ad set → ad.

### ZenX AI (Claude)
Put an Anthropic API key in `ANTHROPIC_API_KEY` (get one at console.anthropic.com). Without a key, the AI panels show a rule-based summary instead.

Use **Settings → Test** to check each connection.

## 4. Deploy for the team

Set `DASHBOARD_PASSWORD`, `SESSION_SECRET` and `COOKIE_SECURE=true`, then run it on any small server behind HTTPS:

* **Render / Railway / Fly.io:** create a new Web Service from this folder, add the `.env` values as environment variables, and set the start command to `npm start`. Attach a persistent disk at `/app/data` so resolved alerts and the tracker survive restarts.
* **Docker:** `docker build -t zenx-ai . && docker run -p 3000:3000 --env-file .env -v $PWD/data:/app/data -v $PWD/config:/app/config zenx-ai`
* **A VM:** `npm install && npm start` under pm2 or systemd, behind Nginx or Caddy for HTTPS.

Everyone signs in with the shared team password and their name. Names are recorded on resolved alerts and tracker items.

## How it fits with the Slack alerts

The Action Center uses the same rules as the Meta and Google Ads Slack scripts, and you can keep those scripts running for push alerts. Resolving an alert here doesn't mute Slack.

## Files

```
server/index.js           routes, login, API
server/connectors/*.js    Meta, Google Ads, LinkedIn (+ sample data)
server/data.js            fetching + caching + connection status
server/rules.js           alerts engine + pacing
server/ai.js              Claude analyst (context builder, summary, Q&A)
server/state.js           resolved alerts + tracker (data/state.json)
data/targets.json         goals & budgets edited in the dashboard
public/                   the web interface (no build step)
config/clients.json       your clients, goals, budgets, rules
```

## Known limits (v1)

* The connectors follow each platform's documented API, but they have only been tested here with sample data. When you first connect a real account, compare totals against the platform UI. API versions change every few months; update them in `.env`.
* Google Ads Performance Max shows as one "asset groups" row per campaign, and keyword and search-term reports aren't included yet.
* Frequency, and "ad sets with too few live ads", are Meta-only.
* Login is one shared team password. Google Workspace sign-in for `@zenxmedia.com` is a natural next step.
