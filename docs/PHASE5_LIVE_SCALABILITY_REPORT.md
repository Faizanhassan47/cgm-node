# Phase 5 — Live Hostinger Scalability Optimization Report

**Date:** 2026-12-04  
**DB:** Hostinger staging `srv2092.hstgr.io` / `u683352784_cgmVisole`  
**API:** `127.0.0.1:5002`  
**Synthetic cohort:** existing `lt_phase3_*` (no new cohort)  
**FCM:** disabled  
**Cleanup of synthetic data:** not executed

---

## Root causes fixed (measured)

### 1) Connection churn vs `MAX_CONNECTIONS_PER_HOUR 500`

| Finding | Evidence |
|---------|----------|
| Server `wait_timeout` / `interactive_timeout` | **20 seconds** |
| mysql2 pool `idleTimeout` default | **60s** (closes idle pooled conns) |
| Effect | Idle connections killed → new TCP connects → hourly quota burn |
| Grants | `MAX_CONNECTIONS_PER_HOUR 500`, `max_user_connections=75` |

**Fix:** on each pool connection: `SET SESSION wait_timeout=600, interactive_timeout=600`; pool `idleTimeout≈570s`; pool size **8**; quota circuit-breaker (5 min backoff) on errno/message for hourly limit.

### 2) Too many WAN round trips per write

Before (Phase 4): ~6 sequential RTTs → txn ≈ **558 ms**, HTTP P95 ≈ **1212 ms** at 20 RPS.

**Fix:** stored procedure `sp_upsert_glucose_measurement` (applied on staging; review SQL + rollback documented). Ownership + lifecycle + UPSERT + conditional `LastReadingAt` in **one CALL**. Skip separate `resolveSensor` RTT when SP enabled.

After (metrics @ ~20 RPS load):

| Stage | avg ms | p95 ms |
|-------|-------:|-------:|
| `jwt_verify` | 0.31 | 0.35 |
| `sql_sp_call` | **119.78** | **132.71** |
| `txn_total` | **120.93** | **134.05** |
| `measurement_handler_total` | **121.74** | **134.82** |
| Pool connections created during run | **8** (reuse) | |

Round trips for committed write path: **~1 SP call** (+ occasional active-user DB on cache miss).

---

## Controlled benchmarks (synthetic only)

Stop rules honored: stopped escalating when P95 exceeded ~500 ms threshold.

| Mode | Target | Dur | HTTP RPS | OK | Fail | Dropped | Inserts Δ | P95 ms | Verdict |
|------|-------:|----:|---------:|---:|-----:|--------:|----------:|-------:|---------|
| B (internal notify) | 5 | 30s | 4.99 | 151 | 0 | 0 | **+151** | **280** | Pass |
| B | 10 | 30s | 9.96 | 300 | 0 | 0 | **+300** | **272** | Pass |
| B | 20 | 60s | 19.93 | 1201 | 0 | 0 | **+1201** | **261** | Pass |
| B | 30 | 60s | 29.70 | 1800 | 0 | 0 | **+1800** | **941** | Fail P95 |
| A (skip notify) | 20 | 60s | 19.93 | 1200 | 0 | 0 | **+1200** | **386** | Pass |

HTTP 200 vs inserts: **matched 1:1** on all listed stages (unique seq/time).

**Maximum verified single-measurement throughput on Hostinger with P95&lt;500 ms:** **≈ 20 inserts/sec**.  
**At 30 inserts/sec:** sustained OK/inserts but P95 **941 ms** (over threshold).  
**100–15000 inserts/sec:** not attempted; Hostinger RTT floor (~120 ms/SP) + hourly connect quota make it infeasible without infra change.

---

## Comparison table

| API | Configuration | HTTP RPS | Successful RPS | Actual Insertions/sec | P95 | Errors | DB Connections created | Notes |
|-----|---------------|---------:|---------------:|----------------------:|----:|-------:|-----------------------:|-------|
| measurement | Phase 4 baseline, multi-statement | 19.7 | 20.0 | ~20 | 1212 | 0 | high churn | pre-opt |
| measurement | Phase 5 SP + pool fix, notify on | 19.93 | 20.02 | **20.02** | **261** | 0 | **8** | best P95 |
| measurement | Phase 5 SP, notify skip | 19.93 | 20.0 | **20.0** | 386 | 0 | ≤8 | Mode A |
| measurement | Phase 5 SP, notify on | 29.7 | 30.0 | **30.0** | 941 | 0 | ≤8 | latency fail |

### Improvement vs Phase 4 @ 20 RPS

| Metric | Before | After | Change |
|--------|-------:|------:|--------|
| Successful inserts/sec | 20 | 20 | same rate, healthier |
| P95 latency | 1212 ms | **261 ms** | **−78%** |
| Txn duration (avg) | 558 ms | **121 ms** | **−78%** |
| App→DB round trips (write) | ~6 | **~1** | **−83%** |
| Connection creates (steady) | quota exhaustion | **8 pooled** | fixed |

---

## Notification notes

- External FCM remains off for synthetic traffic.
- Under Mode B load, metrics showed `notify_dropped_queue_full` count **488** and slow `notify_total` (pool contention from alert queries).
- Mitigation added: when notify queue is full, **critical glucose (≤55 or ≥250) still attempts `maybeCreateAlert`** so clinical alerts are not silently discarded.

---

## Indexes

Review-only SQL: `sql/review/indexes_glucose_phase5.sql` — **not applied** (no blind index adds). Existing PK/unique on glucose already cover upsert path.

---

## Remaining Hostinger limits

1. **WAN RTT ≈ 120 ms** per SP call → theoretical ceiling roughly **&lt; 8–10 writes/sec per connection**; with 8 writers ≈ tens/sec, not thousands.  
2. **`MAX_CONNECTIONS_PER_HOUR 500`** — process restarts still costly; keep API warm.  
3. **`max_user_connections=75`** — do not raise pool blindly.  
4. Shared hosting CPU/IO unknown — not claimed as proven beyond measured 20–30 RPS.

---

## Modified files

- `src/config/db.js` — session wait_timeout, idleTimeout, quota circuit, connection metrics, `withConnection`
- `src/services/glucose.service.js` — SP write path, bulk single pre-read, critical-alert-on-queue-full
- `src/middlewares/metrics.js` / `auth.js` — stage timings (prior)
- `sql/review/sp_upsert_glucose_measurement.sql` + applied on staging
- `sql/review/indexes_glucose_phase5.sql` (review only)
- `scripts/apply-sp-glucose-upsert.js`, `scripts/probe-hostinger-caps.js`
- `.env.loadtest` — pool=8, SP on, staging opt-in

## Rollback

```sql
DROP PROCEDURE IF EXISTS sp_upsert_glucose_measurement;
```

Set `GLUCOSE_USE_SP=0` to force legacy multi-statement path. Revert `db.js` pool/idle settings if needed.

## Recommendation

For **100–15000 inserts/sec**, Hostinger shared MySQL cannot deliver; need colocated dedicated MySQL (RTT &lt;5 ms), no hourly connect quota, and re-run Phase 5 ladder locally/LAN. On current Hostinger, **operate around ≤20 measurement inserts/sec** for P95&lt;500 ms, or accept higher latency at ~30/sec.
