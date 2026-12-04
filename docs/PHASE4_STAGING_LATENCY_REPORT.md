# Phase 4 — Staging DB Latency Diagnosis & Benchmark Report

**Date:** 2026-12-04  
**Target:** Hostinger staging MySQL `srv2092.hstgr.io` / `u683352784_cgmVisole` (operator-authorized)  
**API:** local Node `127.0.0.1:5002`  
**FCM:** disabled (`DISABLE_EXTERNAL_NOTIFY=1`)  
**Cleanup of `lt_phase3_*`:** prepared, **not executed** (pending approval + backup)

---

## Task 1 — Database protection status

| Item | Status |
|------|--------|
| Load tests stopped after diagnosis | **Yes** (API stopped) |
| Read-only inventory | `docs/LT_PHASE3_INVENTORY.json` |
| Synthetic users | **10,000** (Ids **1244–11243**) |
| Profiles / devices / sensors | 10,000 each |
| Glucose rows (inventory time) | 3,040 (+ later benchmark inserts) |
| Alerts / FCM endpoints / families | 0 |
| Cleanup SQL | `sql/cleanup_lt_phase3_PENDING_APPROVAL.sql` (**ROLLBACK by default**) |
| Startup guards | Default rejects Hostinger; staging requires **`CGM_ALLOW_STAGING_DB=1`** |

---

## Task 2 — Measured lifecycle timings (aggregated)

Source: `docs/phase4-metrics-snapshot.json` after a short measurement run (29 successful writes before Hostinger connection quota exhausted).

| Stage | avg ms | p50 | p95 | p99 | Interpretation |
|-------|-------:|----:|----:|----:|----------------|
| `jwt_verify` | 0.33 | 0.32 | 0.46 | 0.55 | Negligible (app CPU) |
| `active_user_db` (cache miss) | 125.59 | 105.24 | 228.91 | 421.19 | **~1 RTT** to MySQL |
| `sensor_resolve` | 112.99 | 105.10 | 170.92 | 211.70 | **~1 RTT** |
| `db_conn_acquire` | 0.06 | 0.05 | 0.18 | 0.22 | Pool warm — not the bottleneck |
| `db_begin` | 111.46 | 104.38 | 163.01 | 235.81 | **~1 RTT** |
| `sql_select_for_update` | 109.27 | 104.37 | 117.75 | 212.14 | **~1 RTT** |
| `sql_last_reading_update` | 109.28 | 104.37 | 114.84 | 208.39 | **~1 RTT** |
| `sql_glucose_upsert` | 109.45 | 104.67 | 119.25 | 211.27 | **~1 RTT** |
| `db_commit` | 117.14 | 104.74 | 120.07 | 419.24 | **~1 RTT** |
| `txn_total` | 558.29 | 528.63 | 837.97 | 847.56 | Sum of in-txn RTTs |
| `write_slot_occupancy` | 558.60 | 528.88 | 838.17 | 848.76 | Dominated by txn |
| `measurement_handler_total` | 672.18 | 635.93 | 946.66 | 1063.52 | resolve + txn |
| `notify_total` (async) | 225.72 | 210.55 | 377.48 | 419.05 | Extra RTTs off request path when enabled |
| Pool `avgQueryMs` | **411.08** | — | — | — | Includes auth + sensor queries |
| Event-loop delay p50 | 25.3 ms | — | — | — | Mild; not primary bottleneck |
| Process CPU during sample | ~13.7% | — | — | — | Not CPU-bound |
| RSS | ~106 MB | — | — | — | Stable |

**Evidence-based split**

- **Network round-trip to MySQL:** dominant (~100–125 ms per statement). A single measurement does **~6 SQL round trips** inside the transaction path alone → ~550–850 ms.
- **MySQL execution time on server:** not separately measurable without `PERFORMANCE_SCHEMA` on Hostinger; each “statement” latency here is RTT + server time. Uniform ~105 ms p50 across BEGIN/SELECT/UPDATE/INSERT strongly indicates **RTT floor**, not lock waits (lock waits would be uneven).
- **Connection wait:** **not** the bottleneck when pool is warm (0.06 ms).
- **JWT / app processing:** negligible.
- **Notifications:** async; ~226 ms avg when enabled; does not block HTTP success path.

---

## Task 4 — Multi-user CAR results (staging)

Pre-signed tokens; unique seq/time after script fix. DB delta verified where noted.

| Target RPS | Duration | HTTP RPS | OK | Fail | 429 | 503 | Dropped | P95 ms | DB Δ rows | Verdict |
|----------:|---------:|---------:|---:|-----:|----:|----:|---------:|---------:|----------:|---------|
| 20 | 60s | 19.67 | 1201 | 0 | 0 | 0 | 0 | 1212 | **+1201** | Pass HTTP / **Fail P95&lt;500** |
| 50 | 60s | 42.30 | 2807 | 1 | 0 | 0 | **192** | 7116 | **+2807** | **Fail** (drops + latency) |
| 100 (Phase 3) | 60s | ~45 | mixed | 56×503 | 0 | 56 | 2962 | 8793 | upserts inflated | **Fail** |
| 30s@20 (quota) | 30s | 19.7 | 29 | **572×500** | 0 | 0 | 0 | 742 | n/a | **Hard stop** |

**Hostinger hard limit hit (measured log):**

```text
User 'u683352784_root' has exceeded the 'max_connections_per_hour' resource (current value: 500)
```

This is a **shared-hosting account quota**, not an application bug. Further RPS ladder (250→15000), concurrency sweep, cluster, bulk, and soak were **stopped** to protect the staging account.

**Maximum stable successful write rate observed on this path:** ≈ **20 HTTP RPS** with **1:1 persisted rows**, 0 errors, 0 drops — but **P95 ≈ 1.2 s** (acceptance P95&lt;500 ms **not met**).

**15,000 RPS was not achieved** and is not claimed.

---

## Task 5 — Exact bottleneck (ranked)

1. **Network RTT local API → Hostinger MySQL** (~100 ms × N statements/request).  
2. **Chatty transaction** (FOR UPDATE + LastReadingAt UPDATE + UPSERT + BEGIN/COMMIT) multiplies RTT.  
3. **Hostinger `max_connections_per_hour=500`** — hard ceiling for sustained / multi-process testing.  
4. **Load-generator drops** appear when latency rises (50 RPS) — secondary.  
5. **Not primary:** JWT, Node CPU, warm pool acquire, row-lock skew (timings too uniform for lock storms).

---

## Task 6 — Correctness (executed on staging)

`docs/PHASE4_CORRECTNESS_RESULTS.json` — **6/6 passed**

- Cross-sensor concurrency  
- Conflicting sequence vs timestamp → single seq row  
- Protocol: reject `glucoseValue=-1`; allow `null` gap  
- UTC `time_zone=+00:00`  
- Forced transaction rollback  
- Metrics auth gate present  

Still limited without multi-worker live run: full cluster WS fan-out / cross-worker auth cache (architecture remains process-local; documented previously).

---

## Comparison: remote staging vs theoretical local

| | Hostinger staging (measured) | Isolated local MySQL (not re-run this session after quota stop) |
|--|--|--|
| Single write | ~0.9–1.2 s p95 at 20 RPS | Prior local work showed sub-second path without WAN |
| Dominant cost | ~100 ms/statement WAN RTT | Local socket / disk |
| Account caps | **500 connections/hour** | None (self-hosted) |
| 15k RPS | **Impossible on this topology** | Requires local/LAN DB + scale-out proof |

---

## Production recommendation (from measurements)

To approach multi-thousand RPS and P95&lt;500 ms:

| Component | Spec direction |
|-----------|----------------|
| API + MySQL | **Same region / same VPC / ideally same AZ** — eliminate ~100 ms RTT |
| MySQL | Dedicated (not shared Hostinger plan); raise `max_connections`; disable hourly connection quotas |
| API | Start **4–8 vCPU / 8–16 GB** Node hosts; pool ≈ `writeConcurrency + reserve` (e.g. 32–64) |
| Write concurrency | Tune 16–32 first once RTT &lt;5 ms; re-measure |
| Workers | Cluster only after DB is local/LAN; sticky + cluster-adapter already wired |
| Notifications | Keep FCM off critical path; bound notify queue (already) |

Do **not** expect 15k RPS on shared Hostinger MySQL from a remote API process.

---

## Artifacts

- `docs/LT_PHASE3_INVENTORY.json`  
- `sql/cleanup_lt_phase3_PENDING_APPROVAL.sql`  
- `docs/phase4-metrics-snapshot.json`  
- `docs/PHASE4_CORRECTNESS_RESULTS.json`  
- `docs/phase3-measurement-rate-*.json` (k6 stage summaries)  
- Loadtest start: `CGM_ALLOW_STAGING_DB=1 node scripts/start-loadtest-api.js`
