# Browser acceptance tests (Gate 3A)

Automated browser tests for the Chitrakala Arts site, using [Playwright](https://playwright.dev) (`playwright-core`) with the **Chrome that is already installed** on the machine (no browser download). They replace the manual click-through of the synthetic walkthrough.

**Synthetic data only, disposable databases only.** The tests never touch `chitrakala_dev`, staging or production, and never send e-mail (the contact form runs in dry-run mode in the test backend).

## One command

```powershell
cd C:\Development\Projects\chitrakala-arts
node e2e\run-all.js
```

This resets the independent **e2e** environment (database `chitrakala_scratch_e2e`, backend `:5100`, frontend `:3100`, state folder `%USERPROFILE%\.chitrakala-gate3a-e2e`) with fresh synthetic fixtures, then runs every test file in a fixed order (read-only files first, order-changing files last, the login-limiter test last). It writes `e2e\last-run.json` (Git-ignored) and one log per file in `<artifact root>\ARCH-INV-10\Logs`.

`node e2e\run-all.js --no-reset` runs against the environment as it is (only the read-only files are repeatable).

The **manual retest environment** (`chitrakala_scratch_retest`, ports 5000/3000) is a separate environment. It is never reset by these tests. Read-only checks can be pointed at it with `E2E_PROFILE=retest`; tests that change data refuse to run there.

## Files

| File | Group | What it checks |
|---|---|---|
| `tests/f_customer_pages.test.js` | F | Home and categories, images and placeholders, sized artwork (GB pricing), sold-out / made-to-order / not-found / hidden pages, the request flow and stored quote, access-location pricing (from India, a changing connection, relay missing or location unknown), About (real and empty), Contact, footer, contact form validation and dry-run, in-app footer links |
| `tests/f2_currency_journeys.test.js` | F | Visitors connecting from the US, India and another country: page, cart, confirmation, stored quote and admin agree (India: no amount); legacy single-price page; dashboard navigation |
| `tests/h_responsive.test.js` | H | 390 / 768 / 900 / 1440 px for every public and admin screen (layout health, not just a screenshot), the header at 820–1440 px, the request cart modal on a phone |
| `tests/admin_screens.test.js` | A B D E G | Login / token / logout / session expiry, Review Queue, Physical Inventory (counts, offerability, panel vs public site), Movements (230-row pagination, filters), Shipments (wording, dates, READY_TO_SHIP), artwork editor (no-change save, size refusal, publication warnings) |
| `tests/p0_shipment_to_sale.test.js` | P0 | A new shipment from the creation form to a completed sale: add sized and unsized artworks, units, invalid transitions and rollback, lifecycle with carrier and dates, receiving, inspection, publishing, customer request, reserve, fulfil, audit trails and counts |
| `tests/p0_mto_and_compat.test.js` | P0 | Made-to-order inquiry (unsized, sized with and without stock): price, quote, administrator view, no unit touched; legacy orders and orders whose artwork was deleted |
| `tests/about_real_content.test.js` | F | The owner's real About content on the manual environment (read-only; `E2E_PROFILE=retest`) |
| `tests/c_orders.test.js` | C | Availability request, exact-size reserve, release, cancel, fulfil, audit movements, no bypass of reservation rules |
| `tests/z_login_limit.test.js` | G | The login limiter (deliberately exhausts it on the disposable backend) |

Full-page screenshots are written to `<artifact root>\ARCH-INV-10\Evidence\Gate3A_Automated_Evidence_<date>\` (default root `C:\Development\Testing\Chitrakala Arts\Claude-Testing`, see `docs/inventory-operations/ARCH-INV-10-artifact-locations.md`; override with `E2E_EVIDENCE_DIR` or `CHITRAKALA_ARTIFACT_ROOT`), grouped by test group and viewport.

## Rules these tests follow

* A screenshot is evidence, never the assertion: every page is checked for layout health (no horizontal scroll, content not under the fixed header, no broken images, no console errors) and every number on a screen is compared with the API or the database.
* The throwaway admin password is read from the state folder and exchanged for a token once per run; it is never printed or logged.
* The backend suites (`server/tests`) cover the API-level scenarios; see `docs/inventory-operations/ARCH-INV-10-gate3a-final-report.md` for the full matrix.

## Cross-report reconciliation (ARCH-POS-14, mandatory)

Passing suites one by one does not show that the money agrees between them. `tests/pos14_reconciliation.test.js` does:

* one synthetic scenario in a database and backend of its own (`chitrakala_scratch_recon`), dropped afterwards;
* figures worked out from the tables by `lib/reconcileSource.js`, which shares no code with `server/finance`;
* compared in cents with the Profit, Books and Tax screens as rendered, the API answers those screens received and the
  CSV files their own buttons save, including record IDs, unknown values and estimate flags;
* every capture names its build, a hash of the source tables, its dates and its basis. A different one is a capture
  error, reported apart from a product difference, and either fails the run;
* it proves it still catches differences: an export captured too early, a missing row, one cent, an unknown shown as
  $0.00, a wrong period and a missing screen. `server/tests/arch_pos14_reconcile.test.js` does the same without a browser.

A new money figure, report or export is added to it in the same change. Never change an expected value only to match
what the application shows.

## In CI (ARCH-CICD-01 Phase 3)

The `browser` job in `.github/workflows/ci.yml` runs `node e2e/ci/run-ci.js --report-dir <folder>`. The script needs
`DATABASE_URL` set to a loopback `chitrakala_scratch_*` database, which supplies only the server and its credentials.

It builds its own `chitrakala_scratch_e2e` database from repository files, starts the backend under the CI database
guard, adds the synthetic fixtures, and starts the frontend development server on `localhost:3100`. The development
server is needed because it stands in for the website host: `src/setupProxy.js` runs the pricing relay there and takes
the visitor's network country from the test (`newPage({ country })` / `setNetwork`; the United States by default). A
throwaway `PRICING_EDGE_SECRET` is created for each run. It then runs the suites listed in `.github/ci/test-manifest.json`
`browser.ci`, checks that every suite ran, writes `browser-report.json`/`.md`, and always drops the database.

The browser may reach only the environment's own two ports on loopback (`lib/env.js`, `lib/browser.js`). Anything
else, including another local environment's port, is aborted and recorded.

The frontend's own `/api/` and `/uploads/` requests go straight to the backend under test, never through the
development server's `package.json` proxy, which points at `:5000`. The run fails if that proxy was used.

Locally, the same command runs against a throwaway PostgreSQL cluster, beside the manual retest environment on 3000/5000
and without using it.
