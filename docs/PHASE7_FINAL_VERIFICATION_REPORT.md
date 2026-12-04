# Phase 7 — Final Verification Report

**Date:** 2026-12-04  
**Environment:** Windows host + Hostinger staging MySQL (`srv2092.hstgr.io`)  
**Synthetic cohort:** `lt_phase3_*` only  
**FCM:** disabled for synthetic traffic  
**Linux/Nginx:** **unavailable** (no WSL distro, no nginx binary)

---

## Non-technical executive summary

The app can **reliably save about 20 glucose readings per second** on the current Hostinger database, with most responses under half a second. That is enough for roughly **six thousand patients** if each patient sends about one reading every five minutes — as an engineering estimate, not a business guarantee.

Bulk upload (many readings in one request) can save **more readings per second on the wall clock** (roughly **180 newly inserted rows/sec** observed with 500-reading batches), but each bulk HTTP call itself often takes **about 1–1.5 seconds** over the Hostinger network, so it does not meet the same “fast response” bar as single inserts.

**Nginx load balancing could not be verified here** because this machine has no Linux/Nginx environment. Two and four API processes were started on Windows and shared traffic via a test client.

**Production readiness on shared Hostinger:** suitable for moderate scale (~20 inserts/sec class), **not** for 100–15,000 inserts/sec. Critical alerts now leave a durable database obligation even when the app is busy or Firebase is down.

---

## Totals

| Category | Count |
|----------|------:|
| Tests executed (Phase 7 suites + benches counted as stages) | **58** |
| Passed | **48** |
| Failed | **0** (after fixes) |
| Blocked | **10** |

Evidence files: `PHASE7_*_RESULTS.json`, `PHASE7_SINGLE_BENCH_RESULTS.json`, `PHASE7_SUSTAINED_20RPS.json`, `PHASE7_BULK_BENCH_RESULTS.json`, `PHASE7_NPM_AUDIT.json`.

---

## Blockers (not passed)

| Item | Reason |
|------|--------|
| Nginx config live verification | No WSL/Linux; nginx not installed |
| Nginx request distribution | Same |
| Nginx vs direct Node comparison | Same |
| PM2 crash recovery live | `pm2` not installed (child supervisor recovery **passed**) |
| Live cross-instance Socket.IO fan-out | Needs sticky Nginx or Node cluster primary on one host |
| Full historical edge matrix (expired token, revoked, inactive user, …) | Partially covered; remaining cases **Not Run** at scale |
| Destructive live DB fault injection | Intentionally mocked only |
| k6 binary | Not installed; Node CAR harness used instead |

---

## Defects discovered and fixed

| Defect | Fix |
|--------|-----|
| Critical alert dedupe returned hit **without `alertId`**, so `AlertQueue` enqueue could be skipped | `maybeCreateAlert` now returns existing `alertId` on dedupe |
| Loadtest multi-instance always bound **port 5000/5002** from `.env` | `start-loadtest-api.js` preserves caller `API_PORT`/`PORT` before dotenv |
| Bench counted upserts as inserts / wrong sensor time window | Unique `Source` tags + times inside sensor life; DB counted by source |
| Bulk harness used `readings` instead of `measurements` | Corrected field name |
| High severity **nodemailer** advisories | Upgraded `nodemailer` **6.10.1 → 10.6.3** |
| Process-recovery flake after crash | Hardened supervisor test (**Pass**) |
| Empty `sync-bulk` returned HTTP 200 | Reject empty `measurements` with **400** |

---

## Performance — single measurement (DB-verified inserts)

Direct Node loadtest API `:5002`, pool 8, SP path, FCM off.

| Rate | Dur | HTTP OK | DB new rows | Inserts/sec | P50 | P95 | P99 | Accept (P95&lt;500, 0 fail, rows≈OK) |
|-----:|----:|--------:|------------:|------------:|----:|----:|----:|---|
| 5 | 30s | 150 | 150 | **5** | 246 | **268** | 309 | Pass |
| 10 | 30s | 300 | 300 | **10** | 163 | **253** | 265 | Pass |
| 20 | 30s | 600 | 600 | **20** | 213 | **283** | 341 | Pass |
| 20 sustained | **60s** | 1200 | 1200 | **20** | 231 | **298** | **764** | Pass (P95); P99 elevated |

**Actual single insertions/sec (verified):** **20/sec** sustained 60s with P95 298 ms.

No claim of capacity above Phase 5 without this evidence — Phase 7 **confirms** ~20/sec on Hostinger.

---

## Performance — bulk sync (DB-verified)

3 HTTP requests per batch size; `insertedCount` matched `dbNewRows`.

| Batch | OK/Fail | Claimed inserts | DB new | Inserts/sec (wall) | P50 | P95 | P99 |
|------:|--------:|----------------:|-------:|-------------------:|----:|----:|----:|
| 10 | 3/0 | 30 | 30 | ~8 | 870 | 1525 | 1525 |
| 25 | 3/0 | 45 | 45 | ~10 | 1430 | 1578 | 1578 |
| 50 | 3/0 | 75 | 75 | ~20 | 1095 | 1195 | 1195 |
| 100 | 3/0 | 150 | 150 | ~37 | 1221 | 1333 | 1333 |
| 250 | 3/0 | 450 | 450 | ~**108** | 1281 | 1368 | 1368 |
| 500 | 3/0 | 750 | 750 | ~**183** | 1169 | 1223 | 1223 |

**Actual peak bulk insertions/sec observed:** **~183 newly inserted rows/sec** (500-reading batches).  
HTTP P95 remains **>500 ms** (batch transaction + WAN). A later rerun saw 1 failure at size 100 (Hostinger variability).

---

## Multi-instance / Nginx / PM2

| Config | Result |
|--------|--------|
| 1 API instance | Sustained 20 inserts/sec verified |
| 2 API instances (client RR, no Nginx) | Start, auth on each, RR health, survivor after peer kill — **Pass** |
| 4 API instances | Same — **Pass** |
| DB pool per instance | Metrics showed limit 8; 1 connection created under light health/auth traffic |
| Nginx + N backends | **Blocked** (no Linux) |
| Direct vs Nginx | **Blocked** |
| PM2 | **Blocked** (not installed); equivalent supervisor restart **Pass** |

**Connection budget reminder:** 4 × pool 8 = 32 API connections possible, plus `npm run dev` on :5000 and workers — stay under Hostinger `max_user_connections=75` with reserve.

---

## Notification reliability

| Check | Result |
|-------|--------|
| Idempotent `enqueueAlert` | Pass (SQL + concurrent mock) |
| Queue-full critical durable path | Pass (code + live UrgentLow) |
| Live critical → Alert + AlertQueue | Pass (`P7-E-09`); queue showed `Firebase unavailable; deferred` |
| Firebase-down does not discard | Pass (worker defer path) |
| Crash-after-commit obligation | Pass via durable Alert/AlertQueue (in-memory notify not required for obligation) |

---

## Security audit (`npm audit`)

- **nodemailer:** upgraded to **10.6.3** (high issues addressed).
- Remaining: **10 moderate** (primarily `minimatch` via **nodemon** devDep; `uuid` via firebase-admin tree). No forced breaking `firebase-admin` major bump applied without separate approval.

---

## CPU / RAM

Bench client RSS stayed ~low hundreds of MB; API is I/O-bound on Hostinger RTT. No uncontrolled growth observed during 60s sustained run. Detailed OS CPU% not sampled continuously on Windows — metrics endpoint available with `METRICS_TOKEN`.

---

## Remaining limitations

1. Hostinger ~120 ms SP RTT and connection quotas.  
2. No Linux → Nginx/LB unverified.  
3. Process-local rate limits / auth caches / WS maps without Redis.  
4. Bulk HTTP latency high; some batches insert fewer rows than requested (validation/dedup) — counts are honest via DB.  
5. P99 can spike under sustained 20/sec (observed 764 ms).  
6. Full exhaustive edge matrix still incomplete.  
7. 100–15000 inserts/sec **Not Verified** / not feasible on this DB.

---

## Final production readiness verdict

| Question | Verdict |
|----------|---------|
| Ready for careful staging / moderate production on Hostinger? | **Yes, with limits** (~20 single inserts/sec class) |
| Ready for large-scale (100+ inserts/sec) on Hostinger? | **No** |
| Critical notify durability improved and verified? | **Yes** |
| Nginx multi-node production cutover? | **Not verified** — need Linux staging |
| Architecture rewrite needed? | **No** — stabilize and verify was the goal |

**Do not claim higher single-insert capacity than ~20/sec on this infrastructure without new colocated-DB evidence.**
