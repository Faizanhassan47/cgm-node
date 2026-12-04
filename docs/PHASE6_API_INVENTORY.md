# Phase 6 — API Inventory

Mount prefix from `src/app.js`. Auth: JWT via `requireAuth` / `requireActiveUser` unless noted.

| Method | Route | Auth | Notes / bottlenecks |
|--------|-------|------|---------------------|
| GET | `/health` | none | liveness |
| GET | `/health/live` | none | liveness |
| GET | `/health/ready` | none | DB ping |
| GET | `/metrics` | METRICS_TOKEN | JSON ops snapshot |
| GET | `/metrics/prometheus` | METRICS_TOKEN | Prometheus text |
| POST | `/internal/ws/publish` | INTERNAL_API_TOKEN | worker→WS bridge |
| POST | `/api/Auth/register` | none + auth limiter | email uniqueness |
| POST | `/api/Auth/login` | none + burst | JWT issue |
| POST | `/api/Auth/social` | none + burst | social token |
| POST | `/api/Auth/forgot-password` | none | email |
| POST | `/api/Auth/resend-verification` | none | email |
| POST | `/api/Auth/verify-email` | none | |
| POST | `/api/Auth/reset-password` | none | |
| POST | `/api/Auth/verify-reset-code` | none | |
| POST | `/api/Auth/change-password` | auth | |
| POST | `/api/Auth/logout` | auth | revocation |
| POST | `/api/Auth/refresh` | auth/refresh | |
| DELETE | `/api/Auth/...` | auth | account ops (see routes) |
| GET/PUT | `/api/Profile` | auth | |
| GET/POST | `/api/Profile/picture` | auth | S3 |
| GET/POST/PUT/DELETE | `/api/Devices` | auth | |
| GET/POST | `/api/Sensors/*` | auth | active/start/stop/calibrate |
| POST/GET | `/api/sensor/*` | auth | session activate/ready |
| POST | `/api/Glucose/measurement` | auth + glucose limiter | SP write path; ~120ms Hostinger RTT |
| POST | `/api/Glucose/sync-bulk` | auth + glucose limiter | batch upsert; counts must match DB |
| GET | `/api/Glucose/history` | auth | pagination risk if unbounded |
| GET | `/api/Glucose/summary` | auth | aggregates |
| GET | `/api/Glucose/latest` | auth | |
| * | `/api/Family/*` | auth | membership checks |
| * | `/api/Alerts/*` | auth | |
| * | `/api/alert-rules/*` | auth | |
| * | `/api/wellness/*` | auth | |
| * | `/api/notification-endpoints/*` | auth | FCM tokens |
| WS | `/socket.io` / hubs | JWT handshake | sticky preferred behind LB |

Controllers → services → `mysql2` pool (`src/config/db.js`). Background: `src/workers/notification.worker.js` (AlertQueue + wellness).
