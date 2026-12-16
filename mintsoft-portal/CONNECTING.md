# Connecting to the portal, and changing it

The portal is live and sites order on it daily. This is the file for "it exists — how do
I get hands on it and change something". DEPLOY.md is the one-time Cloudflare setup,
HANDOVER-UI.md is the brief for improving the screens, DISCOVERY.md is what we know about
Mintsoft's API. This is the operator's guide to the running thing.

## Where everything is

| | |
|---|---|
| Live portal | <https://mintsoft-portal.pages.dev> |
| Code | GitHub `MakiManc/ops`, branch `claude/mintsoft-ordering-portal-t69aoc`, folder `mintsoft-portal/` |
| Hosting | Cloudflare Pages project **mintsoft-portal** |
| Database | Cloudflare D1, **mintsoft-portal**, id `349649e2-8441-4e01-b102-f3f4eec636ad` |
| Background jobs | Cloudflare Worker **mintsoft-portal-sync**, a separate deploy (see §8) |
| Warehouse | Mercium, via Mintsoft. Client id 10, warehouse 5 (Witham) |

The work is **not on `main`**. `main` is well over a hundred commits behind and does not
run. The branch above is the only home of the deployed system — check it out, and push
back to it.

## 1. What you need before you can touch anything

- **Cloudflare account** with access to the `mintsoft-portal` Pages project and D1
  database. Then `npx wrangler login` once, in this folder.
- **GitHub access** to `MakiManc/ops`.
- **Node 22 or newer**. The scripts use `node --experimental-strip-types`, so they run
  TypeScript directly with no build step.
- You do **not** need Mintsoft credentials to work on the portal. You only need them to
  run discovery or to let a local build talk to the real warehouse — and you almost never
  want the second thing.

## 2. Run it locally

```sh
cd mintsoft-portal
npm ci                                   # not npm install — the lockfile is the point
npm run db:migrate:local                 # builds the tables in a local D1
npm run demo:serve                       # migrate + seed + build + serve, all in one
```

`npm run demo:serve` is the quickest way to see a working portal with believable data. For
ordinary development run the two halves separately, so the front end hot-reloads:

```sh
npx wrangler pages dev                   # the API on :8788
npm run dev                              # the front end, proxying /api to it
```

The local database is a **separate copy**. Nothing you do locally touches live data, and
nothing live appears locally unless you put it there. That is the point of it.

## 3. Make a change and get it live

The whole loop:

```sh
npx tsc --noEmit                         # types
npx vitest run                           # the full suite — about 10 seconds
npm run db:migrate:remote                # ONLY if you added a migration. Before the deploy.
npm run build
npx wrangler pages deploy dist --project-name mintsoft-portal --branch main
git push
```

### `--branch main` is not optional

Leave it off and `wrangler` names the deployment after your **current git branch**, which
publishes a Preview at some random `<hash>.mintsoft-portal.pages.dev` and leaves
production serving the old build. It prints "Deployment complete" either way. This has
already cost this project about seven deploys that nobody noticed had not happened.

**Always confirm the live bundle matches what you built:**

```sh
curl -s https://mintsoft-portal.pages.dev/ | grep -o 'index-[A-Za-z0-9_-]*\.js'
ls dist/assets/*.js | sed 's|.*/||'
```

Two identical hashes means it is live. Different means you published a preview.

A server-only change (no client code) legitimately leaves the bundle hash unchanged —
in that case trust the "Uploading Functions bundle" line instead.

### Migrations go before the deploy

New code against an old schema is a 500 for every user until the migration lands. Apply
the migration first, then deploy. Migrations are plain SQL in `migrations/`, applied in
filename order, and already-applied ones are skipped.

## 4. Talk to the live database

Everything is `wrangler d1 execute`. **`--remote` means production.** Leave it off and you
are talking to your local copy, which is usually what you want while developing.

```sh
# read
npx wrangler d1 execute mintsoft-portal --remote \
  --command "SELECT code, name FROM sites WHERE active = 1 ORDER BY code"

# write
npx wrangler d1 execute mintsoft-portal --remote \
  --command "UPDATE settings SET mercium_order_fee = 12.5 WHERE id = 1"

# a whole file, which is how every script applies its changes
npx wrangler d1 execute mintsoft-portal --remote --file changes.sql
```

The output is hard to read. Add `--json` and pipe it:

```sh
npx wrangler d1 execute mintsoft-portal --remote --json \
  --command "SELECT id, name FROM products WHERE active = 1 LIMIT 5" 2>/dev/null | python3 -c "
import sys, json
t = sys.stdin.read(); d = json.loads(t[t.index('['):])
for r in d[0]['results']: print(r)
"
```

There is no undo. Run the `SELECT` before the `UPDATE`, every time.

## 5. Changing things without writing code

Most routine changes are screens, not SQL. Sign in as an admin and use:

Screens are grouped in the sidebar as Approvals, Ordering, Catalogue and Setup.

| Want to | Screen | Group |
|---|---|---|
| Add a person or a site, change a role, change which sites someone orders for | **Sites and people** | Setup |
| Set par levels and max-per-order | **Par levels and limits** (edits as a grid; CSV up and down) | Catalogue |
| Attach a Mintsoft line to a product, fix stock gaps, combine duplicates | **Catalogue mapping** | Catalogue |
| Put a photo on a product | **Product photos** | Catalogue |
| See what each site ordered and what it cost | **Ordered by site** (CSV) | Setup |
| Check the syncs are running | **Sync health** | Setup |
| Sign an order off, or send it to the warehouse | **Approval queue** | Approvals |
| See what is on hand, allocated and inbound | **Stock overview** | Approvals |

Sites and people is one screen, not two — a person and the sites they order for are
edited in the same place.

### The things that still need SQL

There is no settings screen yet, so these are database edits. **This is the main gap in
the admin UI** — worth building.

```sh
# who gets the pick list for stock held outside Mercium
UPDATE settings SET email_route_recipients = 'ross@makiramen.com,ramenhq97@gmail.com' WHERE id = 1;

# Mercium's per-order fee, and whether franchises pay it
UPDATE settings SET mercium_order_fee = 12.5, pass_order_fee_to_franchise = 1 WHERE id = 1;

# move a product between warehouses ('mercium' pushes to Mintsoft, 'email' sends a pick list)
UPDATE products SET supply_route = 'email' WHERE id = 137;

# a site whose code an order number cannot carry (letters and digits only)
UPDATE sites SET order_code = 'M1AND2' WHERE code = 'M1/2';
```

## 6. The data jobs

Every one of these is **dry-run by default** and prints exactly what it would change. Add
`-- --apply` to write. Run them from `mintsoft-portal/`.

| Command | What it does |
|---|---|
| `npm run prices` | Loads our sites' prices (duty and VAT in, shipping out) from `prices/china-stock-prices.json` |
| `npm run sweep-prices -- <results.json>` | Writes prices found in invoices outside that file |
| `npm run recharge` | Sets franchise price = site price + 10% |
| `npm run remap` | Attaches unmapped Mintsoft lines to products after Mercium merge duplicates |
| `npm run offline-stock` | Adds the non-Mercium products; safe to re-run, it is idempotent |
| `npm run photos` | Matches image files to products |
| `npm run backfill:orders` | Pulls historic orders out of Mintsoft into the portal |
| `npm run spot-check` | Compares portal stock against Mintsoft, read-only |

`npm run recharge` is the one to re-run whenever prices change, after `npm run prices` — new
prices do not reach a franchise order until it has.

## 7. Secrets

Set in **Cloudflare → Workers & Pages → mintsoft-portal → Settings → Variables and
secrets**. Never in a file, never in git, never pasted into a chat.

| Name | What it is | Set? |
|---|---|---|
| `GOOGLE_CLIENT_ID` | Google OAuth client for sign-in | yes |
| `SESSION_SECRET` | Signs the session cookie | yes |
| `MINTSOFT_USERNAME` / `MINTSOFT_PASSWORD` | Mintsoft API user | yes |
| `RESEND_API_KEY` | Sends email | **no — see below** |

Non-secret settings live in `wrangler.toml` under `[vars]` and deploy with the code:
`MINTSOFT_WRITES_ENABLED`, `PORTAL_URL`, `MINTSOFT_CLIENT_ID`, `MINTSOFT_WAREHOUSE_ID`.

### `RESEND_API_KEY` is the one outstanding item

Without it the portal **cannot send any email at all**. Notifications silently do nothing,
and an order for stock held outside Mercium cannot be sent — that route's only hand-off is
an email, so pressing Send refuses with "the portal has no email key" and leaves the order
unsent. That refusal is deliberate: it will never mark an order fulfilled when nobody was
told to pick it.

To fix: add the secret, and check which domain is verified in Resend. The default sender
is `ordering@makiramen.co.uk`; if the verified domain is `makiramen.com`, also add a
**variable** (not a secret) `PORTAL_FROM_EMAIL` with the address you want.

## 8. The sync worker is a separate deploy

Easy to forget, and the symptom is stock quietly going stale while the portal looks fine.

```sh
npx wrangler deploy --config wrangler.sync.toml
npx wrangler secret put MINTSOFT_USERNAME --config wrangler.sync.toml
```

It runs on its own schedule: stock every 15 minutes, catalogue and inbound hourly, a full
pass at 03:00. It shares the same database as the Pages project. **A change to anything
under `src/server/sync/` needs this deploy as well as the Pages one.**

## 9. Rules not to break

These are load-bearing. Each one is here because of something that went wrong.

1. **No write to Mintsoft** unless `MINTSOFT_WRITES_ENABLED` is true **and** the order was
   approved by an approver or an admin. One function decides it,
   `src/server/orders/write-gate.ts`, and it is tested. Do not add a second path.
2. **Never mark an order sent unless it was.** An uncertain send stays uncertain and holds
   its claim; it is never recorded as a plain failure, because a failure invites a retry
   and a retry could be a second pallet.
3. **Unknown is not zero.** A missing stock figure means we do not know, never none. A
   partial total is shown as a floor and labelled as one.
4. **Never clean, merge or delete products in Mintsoft**, never create ASNs, never touch a
   client other than Maki & Ramen.
5. **No secrets, tokens, customer addresses or personal data** in logs, in git, or in a
   chat window. Discovery dumps go in a git-ignored folder.
6. **An order cannot mix the two warehouses.** They ship separately and an order carries
   one status and one Mintsoft id. Refused at the basket, at approval and at send.
7. **A near match is not a price.** The 600ml teapot's cost is not the 900ml pot's. A gap
   makes somebody ask; a wrong price just gets invoiced.

## 10. When something goes wrong

| Symptom | What it usually is |
|---|---|
| Deployed, but nothing changed | Missing `--branch main`; you published a preview |
| 500s everywhere after a deploy | A migration that was not applied first |
| `server_error` adding to a basket | A site code that an order number cannot carry — see §5 |
| "cannot be sent: the portal has no email key" | `RESEND_API_KEY`, §7. Working as intended |
| Stock hours out of date | The sync worker, §8. Check Admin → Sync health |
| Somebody cannot sign in | Google consent screen, or they are not in `users`. DEPLOY.md has the symptoms |
| `npm ci` or `tsc` fails on a fresh clone | Run `npm ci` first; the type definitions come from `node_modules` |

If you are unsure whether something already went to Mercium, **look before you retry**.
Admin → Sync health, or the order's own page, will say. A retry on an order that did go is
the one mistake this system cannot take back.
