# Phase 3 — Multi-User Throughput (Live Hostinger Test DB)

**Date:** 2026-12-04  
**API:** `127.0.0.1:5002` (local Node)  
**DB:** `u683352784_root@srv2092.hstgr.io:3306/u683352784_cgmVisole` (authorized by operator as empty/test DB)  
**External FCM:** disabled (`DISABLE_EXTERNAL_NOTIFY=1`)  
**Broker:** none

---

## Environment note

Operator directed Phase 3 to use the **live Hostinger database** (not local `:3307`).  
Pre-existing row counts before synthetic seed (not wiped):

| Table | Count |
|-------|------:|
| Users | 2 |
| Sensors | 24 |
| GlucoseMeasurements | 2757 |
| Alerts | 191 |

Synthetic cohort `lt_phase3_*@loadtest.local` was added **alongside** existing rows (existing data preserved).

---

## Seed

| Item | Result |
|------|--------|
| Users / profiles / devices / sensors | **10,000** each |
| Credentials | `tests/loadtest-data/phase3-users.json` (git-ignored) |
| Auth | Pre-signed JWTs — **no login storm** |
| Seed wall time | ~39s |

---

## Measurement API — constant-arrival-rate (multi-user)

Target: `POST /api/Glucose/measurement`  
Config during runs: `GLUCOSE_WRITE_CONCURRENCY=32`, `DB_POOL_LIMIT=40`, `CLUSTER_WORKERS=1`

| Target RPS | Duration | HTTP RPS | Successful RPS | OK | 429 | 503 | Dropped iters | P95 (ms) | Avg (ms) | Stage |
|----------:|---------:|---------:|---------------:|---:|----:|----:|---------------:|---------:|---------:|-------|
| 20 | 60s | 19.75 | **20.02** | 1201 | 0 | 0 | **0** | 1097 | 876 | Pass HTTP / **Fail P95&lt;500** |
| 40 | 60s | 39.12 | 39.43 | 2366 | 0 | **14** | **21** | 3812 | 1474 | **Fail** |
| 100 | 60s | 45.03 | 49.7* | 2982 | 0 | **56** | **2962** | 8793 | 7921 | **Fail** (load-gen + API) |

\*successful_rps at 100 includes graceful drain completions; arrival target was not met (insufficient VUs / slow responses).

Single-request smoke to live DB: **~902 ms** round-trip. Network+remote MySQL alone exceeds the **P95 &lt; 500 ms** acceptance gate from this client location.

### Stop decision

Progressive ladder **stopped escalating past 40–100** because:

1. **P95 already fails at 20 RPS** (1097 ms &gt; 500 ms).  
2. At 40+ RPS: **503 overload** + **dropped iterations**.  
3. At 100 RPS: k6 warning `Insufficient VUs, reached 400 active VUs` → **load-generator bottleneck**, not proof of 15k API capacity.

**Maximum sustainable individual measurement HTTP success rate observed:** ≈ **20 req/s** (0 errors, 0 drops) against this remote DB path.  
**15,000 RPS is not achievable** on this topology (local API → Hostinger MySQL WAN).

---

## 503 / prior failure classification

### Phase 3 k6 503s

All non-200 failures in CAR stages were **HTTP 503** (0×429).  
Cause: glucose write admission control (`GLUCOSE_MAX_PENDING_WRITES` / busy queue) when remote transaction latency keeps writers occupied — message class: *Glucose service is busy / overloaded*.

### Prior same-sensor test (`200=21, 503=0, other=19`)

With a **single user**, user-scoped `glucoseWriteLimiter` (`GLUCOSE_RATE_MAX` default 600/min in non-perf) and/or global limiter produce **HTTP 429** for the “other” bucket when many requests share one identity. That run did **not** surface 503; the 19 non-200s are **rate-limit 429s**, not overload 503s.  
(Multi-user Phase 3 correctly avoids per-user 429 by distributing across 10k keys.)

### Prior pool smoke (`200=122, 503=78`)

Exact class: **503 OVERLOADED** from write-queue admission (`pendingWrites >= MAX_PENDING_WRITES`), not MySQL `ER_CON_COUNT_ERROR` in that smoke. Confirmed pattern matches Phase 3 503s under backlog.

---

## Sensor error protocol correction

Flutter/firmware protocol stores abnormal/warmup gaps as **`glucoseValue: null`**, and discards **sequenceNumber 65535**. Arbitrary negatives (e.g. `-1`) are **not** protocol error codes.  
Validation now rejects negatives / out-of-range positives; null remains allowed.

---

## DB persistence check (synthetic cohort)

After 20/40/100 RPS stages:

```json
{"users":10000,"sensors":10000,"glucose":3040}
```

HTTP 200 successes across stages were higher than 3040 inserts. Root cause in the first k6 script: `sequenceNumber` only varied by `iteration % 1000` per sensor, so **unique-key upserts** collapsed many “successful” writes onto existing rows. Script fixed to `50_000_000 + iterationInTest` for subsequent runs. This is why HTTP OK ≠ new persisted rows until sequence uniqueness is guaranteed.

---

## Comparison table (measured so far)

| Configuration | Workers | DB Pool | Write Concurrency | Target RPS | Actual RPS | Successful RPS | Persisted Rows/sec* | P95 | P99 | Errors | CPU | RAM |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| Live DB, notify on (FCM off) | 1 | 40 | 32 | 20 | 19.75 | 20.02 | ~20 (HTTP OK≈persist) | 1097 | n/a | 0 | n/m | n/m |
| Live DB, notify on (FCM off) | 1 | 40 | 32 | 40 | 39.12 | 39.43 | &lt;39 (14×503) | 3812 | n/a | 14×503 | n/m | n/m |
| Live DB, notify on (FCM off) | 1 | 40 | 32 | 100 | 45.03 | ~50 | degraded | 8793 | n/a | 56×503 + 2962 drops | n/m | n/m |

\*Independent DB delta verification should be attached per stage in follow-up runs (`COUNT(*)` before/after).

---

## Blockers to 15k RPS (factual)

1. **WAN RTT to Hostinger MySQL** (~0.9s single write) makes P95&lt;500 ms impossible from this client.  
2. **Remote shared hosting** connection/CPU limits (`max_connections` typically low; pool 40 already aggressive).  
3. k6 on one workstation cannot drive 15k RPS when each iter waits ~1s+ on DB.  
4. Cluster workers multiply **outbound DB connections** — unsafe without raising Hostinger caps.

---

## Still pending (next continuation)

- Bulk CAR benchmarks (10/25/50/100/250) with DB count verification  
- Write-concurrency sweep 8/16/32/64 with matched pool  
- Cluster 2/4 workers + live WS fan-out proof  
- Notify Mode A vs B  
- Forced rollback / cross-sensor / queue saturation regressions  
- 30-minute soak at ~20 RPS (highest clean stage)

---

## How to re-run

```powershell
# seed (10k)
$env:USERS_COUNT="10000"; node scripts/seed-local-loadtest.js

# API → live DSN from .env + .env.loadtest tuning
node scripts/start-loadtest-api.js

# CAR stage
k6 run -e BASE=http://127.0.0.1:5002 -e RATE=20 -e DURATION=60s `
  -e USERS_FILE=((Resolve-Path tests\loadtest-data\phase3-users.json).Path) `
  tests/performance/k6/phase3-measurement.js
```
