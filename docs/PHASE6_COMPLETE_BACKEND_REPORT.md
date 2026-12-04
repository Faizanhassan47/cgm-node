# Phase 6 — Complete CGM Backend Optimization, Scalability, Reliability and Testing

**Date:** 2026-12-04  
**Baseline:** Phase 5 live Hostinger results  
**DB:** Hostinger staging `srv2092.hstgr.io` / `u683352784_cgmVisole` (unchanged)  
**Synthetic cohort:** existing `lt_phase3_*` only  
**FCM to real patients:** not used for synthetic traffic  

---

## Executive summary

**What was wrong before.** Glucose writes on Hostinger were limited by ~120 ms WAN latency per stored-procedure call and by a 500 connections/hour quota. Under load, in-memory notification work could drop (Phase 5: 488 `notify_dropped_queue_full`), and critical alerts risked silent loss of *delivery obligation* when that queue filled. Horizontal scale was possible via cluster, but Nginx load-balancing, multi-instance ops profiles, and durable notify recovery when Firebase was down were incomplete.

**What improved.** Critical glucose alerts now durable-enqueue to `AlertQueue` when the in-memory notify queue is full (Alert row + queue row; worker recovers). `enqueueAlert` is idempotent for Pending/Processing. Notification workers defer (do not discard) queue items when Firebase is unavailable. Nginx reverse-proxy / least-conn LB configs, PM2 ecosystem, multi-API launcher, and hardware scaling profiles were added. Prometheus text metrics and a Grafana starter dashboard were added. Offline + HTTP edge regression suites were executed.

**How much faster / how many readings per second.** No new high-rate live Hostinger load window was run in Phase 6 (quota protection). **Verified capacity remains Phase 5:** **≈ 20 successful inserts/sec** with P95 ≈ **261 ms**. At 30/sec, inserts succeed but P95 ≈ **941 ms** (fails acceptance). Higher targets are **Not Verified** on this infrastructure.

**Patients supported (assumption).** If each patient averages 1 reading / 5 min ≈ 0.0033/sec, then 20 inserts/sec ≈ **~6,000 concurrent patients** of write capacity—*only* if all writes are evenly distributed and Hostinger headroom remains. This is an engineering estimate, not a production SLA.

**Large-scale production ready?** **Not on shared Hostinger MySQL** for 100–15,000 inserts/sec. The application layer is better prepared for multi-instance + Nginx; the measured bottleneck remains DB network RTT and connection quotas.

**What still blocks further scaling.** Hostinger RTT (~120 ms/SP), `MAX_CONNECTIONS_PER_HOUR=500`, `max_user_connections=75`, process-local rate limits / auth caches / WS maps without Redis, and unexecuted Nginx multi-instance live benches on Windows.

---

## Architecture report

### Inventory (src/)

| Area | Location |
|------|----------|
| Entry | `src/app.js`, `src/api.js`, `src/worker.js`, `src/cluster.js` |
| Config | `src/config/env.js`, `db.js`, `logger.js` |
| Routes/controllers/services | `src/routes/*`, `controllers/*`, `services/*` |
| Middleware | auth, security, rateLimit, overload, metrics, cors, errors |
| WS | `src/websocket/glucoseHub.js` (+ cluster sticky/adapter) |
| Workers | `src/workers/notification.worker.js` |
| Deploy | `deploy/nginx/*`, `deploy/ecosystem.config.cjs`, `deploy/scaling-profiles.json` |

API detail: [PHASE6_API_INVENTORY.md](./PHASE6_API_INVENTORY.md).

### Findings (classified)

| Sev | Finding | Action |
|-----|---------|--------|
| Critical | In-memory notify full dropped critical delivery obligation | Fixed: durable `maybeCreateAlert` + `enqueueAlert` |
| Critical | Worker skipped AlertQueue entirely when Firebase not ready | Fixed: defer with `NextAttemptAt` |
| High | Duplicate AlertQueue rows on double enqueue | Fixed: idempotent INSERT … WHERE NOT EXISTS |
| High | Connection budget × workers can exceed Hostinger 75 | Documented profiles; keep pool=8 |
| Medium | Process-local rate limit / auth cache not global | Documented limitation (no Redis) |
| Medium | Nginx not runnable natively on current Windows host | Linux configs prepared; verify on Ubuntu |
| Low | Possible duplicate security headers (Nginx + Helmet) | Prefer one HSTS layer in prod |

### Diagrams

**Previous (Phase 5 single API)**

```text
Client → Node API(:5002) → mysql2 pool(8) → Hostinger SP
                ↓
         in-memory notify → Alert / WS / FCM
         (queue full → drop; critical Alert only)
```

**Optimized (Phase 6 target)**

```text
Client → Nginx (TLS, least_conn, keepalive)
           ├─ API :5001  ─┐
           ├─ API :5002  ─┼→ Hostinger MySQL (SP / bulk)
           ├─ API :5003  ─┤
           └─ API :5004  ─┘
Separate PROCESS_ROLE=worker → AlertQueue lease/retry → FCM
Critical overload → Alert + AlertQueue durable (no silent discard)
```

**Nginx request flow:** HTTP→301 HTTPS; `/health*` short timeouts; `/socket.io` upgrade + long read; `/` HTTP/1.1 keepalive to upstream; **`proxy_next_upstream off`** (no POST retries).

**Notification processing**

```text
measurement commit → notifySafely
  ├─ queue OK → notify → Alert + WS + (Critical → AlertQueue) + optional FCM
  └─ queue full + critical → Alert + AlertQueue only
worker: claim lease → sendToUser → Completed | Pending backoff | Failed
Firebase down → defer NextAttemptAt (obligation retained)
```

**Error recovery:** quota circuit (5m), overload 503, worker lease recovery, process restart via PM2/cluster, graceful `closePool` on shutdown.

---

## Performance comparison

Live Phase 6 load **not re-run** (no approved high-rate window this session). Figures below reuse Phase 5 evidence.

| Metric | Before (Phase 4) | After (Phase 5/6 app) | Improvement |
|--------|-----------------:|----------------------:|-------------|
| Single insertions/sec (P95&lt;500) | ~20 (P95 1212) | **20** (P95 **261**) | latency −78% |
| Bulk insertions/sec | Not Verified | Not Verified | — |
| Successful HTTP RPS @20 | ~20 | ~20 | same rate, healthier |
| P50 latency @20 | (not primary) | ~120–200 ms class | improved vs P4 |
| P95 latency @20 | 1212 ms | **261 ms** | −78% |
| P99 latency @20 | high | Not re-measured P6 | — |
| Transaction duration | 558 ms | **121 ms** | −78% |
| CPU / RAM | local API bound | local API bound | DB RTT dominates |
| Database connections | churn / quota risk | pool **8**, reuse | quota-safe |
| Notification failures | 488 queue-full drops | durable critical path | critical obligation retained |

---

## Scaling comparison

| Configuration | Workers | DB Pool | Actual RPS | New Inserts/sec | P95 | P99 | Errors |
|---------------|--------:|--------:|-----------:|----------------:|----:|----:|-------:|
| Single instance (Phase 5) | 1 | 8 | 19.93 | 20.02 | 261 | — | 0 |
| Nginx + single | — | — | Not Verified | Not Verified | — | — | — |
| Nginx + two | — | — | Not Verified | Not Verified | — | — | — |
| Nginx + four | — | — | Not Verified | Not Verified | — | — | — |
| Cluster mode | env | shared budget | Not Verified (P6) | — | — | — | — |

Horizontal multi-API **code/config ready**; live Nginx LB verification requires Linux host + approved window.

**Vertical profiles:** `deploy/scaling-profiles.json` (`dev-2c-4g` … `prod-16c-32g`). Apply: `npm run scaling:profile -- staging-4c-8g`.

---

## Complete testing report

### Executed

| Test ID | Module | Scenario | Expected | Actual | Status | Duration | Evidence |
|---------|--------|----------|----------|--------|--------|----------|----------|
| P6-OFF-01…10 | deploy/code | offline structural | pass | 10/10 | **Pass** | &lt;100ms | `docs/PHASE6_OFFLINE_TEST_RESULTS.json` |
| P6-HTTP-01…06 | http/auth/security | health + authz + malformed + bad method | pass | **6/6 Pass** | ~5s | `docs/PHASE6_HTTP_EDGE_RESULTS.json` |
| Phase 5 B@20 | perf | live inserts | P95&lt;500 | 261 | **Pass** | 60s | PHASE5 report |
| Phase 5 B@30 | perf | live inserts | P95&lt;500 | 941 | **Fail** | 60s | PHASE5 report |

### Not Run / Blocked (require approved window or Linux Nginx)

- Full auth matrix (expired/revoked/inactive across workers)
- Full measurement / bulk / DB fault-injection matrix on live DB
- Nginx HTTPS, sticky WS, upstream drain, multi-instance failover
- Soak / spike / 50–15000 inserts/sec live
- Bulk batch-size matrix with row-count verification
- Security dependency audit (`npm audit`) production sign-off

Do not mark these Pass.

---

## Code modification report

| File | Change | Perf | Security | Compat | Rollback |
|------|--------|------|----------|--------|----------|
| `src/services/glucose.service.js` | Critical durable enqueue on queue-full; unified Critical AlertQueue | +DB write on critical overload | clinical reliability | same HTTP contracts | restore prior notifySafely/notify |
| `src/services/push.service.js` | Idempotent `enqueueAlert` | slight SQL cost | less duplicate queue | same | prior INSERT |
| `src/workers/notification.worker.js` | Firebase-down defer | none | no silent drop | same | prior early return |
| `src/routes/metrics.routes.js` | `/metrics/prometheus` | low | token-gated | additive | remove route |
| `deploy/nginx/*.conf` | reverse proxy + LB | keepalive | headers/TLS | n/a | remove conf |
| `deploy/ecosystem.config.cjs` | PM2 multi-API + worker | ops | process isolation | n/a | stop PM2 |
| `deploy/scaling-profiles.json` | vertical profiles | config | budget notes | n/a | delete |
| `scripts/start-multi-api.js` | multi-instance launcher | scale-out | — | n/a | stop script |
| `scripts/apply-scaling-profile.js` | env printer | — | — | n/a | — |
| `deploy/grafana/cgm-api-dashboard.json` | starter panels | obs | — | n/a | — |
| `deploy/ubuntu/README.md` | deploy notes | — | checklist | n/a | — |
| `tests/regression/phase6-*.js` | offline + HTTP edge | — | coverage | n/a | — |
| `docs/PHASE6_*` | inventory + this report | — | — | n/a | — |
| `package.json` | scripts | — | — | additive | revert scripts |

**Removed files:** none.

---

## Final scalability verdict (measured evidence)

| Target | Verdict |
|--------|---------|
| 20 insertions/sec | **Yes** (Phase 5, P95 261 ms) |
| 100 insertions/sec | **Not Verified** (infra likely insufficient; RTT floor) |
| 500 insertions/sec | **Not Verified** |
| 1000 insertions/sec | **Not Verified** |
| 5000 insertions/sec | **Not Verified** |
| 10000 insertions/sec | **Not Verified** |
| 15000 insertions/sec | **Not Verified** |

Theoretical Hostinger single-connection SP floor ≈ 1000/120 ≈ **8 inserts/sec/connection**; with pool 8 and concurrency, Phase 5 showed **~20/sec** before P95 blew past 500 ms at 30/sec. Reaching 15k/sec requires colocated dedicated MySQL (sub-ms LAN), far larger pools, and likely partitioned write paths—not Hostinger shared hosting.

---

## Remaining limitations

1. Hostinger hourly connection quota (500) and max user connections (75).  
2. ~120 ms SP RTT dominates latency.  
3. No Redis → rate limits, auth caches, notify queues, WS maps are **process-local**.  
4. Sticky Socket.IO across multi-host needs `ip_hash` or shared adapter host affinity.  
5. Nginx LB not live-verified on this Windows workspace.  
6. Bulk insert throughput still lightly verified.  
7. Large edge-case matrix Not Run pending approved window.  
8. Future: dedicated MySQL, read replicas, partitioning/archiving—**not** implemented prematurely.

---

## How to operate Phase 6 artifacts

```bash
npm run test:phase6-offline
BASE_URL=http://127.0.0.1:5000 node tests/regression/phase6-http-edge.js
npm run scaling:profile -- staging-4c-8g
npm run start:multi-api          # API_PORTS=5001,5002,...
npm run start:worker             # separate terminal
# Linux: install deploy/nginx/cgm-api.conf ; pm2 start deploy/ecosystem.config.cjs
```

**Production deploy:** explicit approval required; do not apply schema or cut traffic without backup + window.
