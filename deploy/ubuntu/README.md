# Ubuntu deployment (CGM API)

## Layout

- Nginx: `deploy/nginx/cgm-api.conf` (prod) / `cgm-api.staging.conf`
- Processes: PM2 `deploy/ecosystem.config.cjs` **or** `npm run start:cluster` **or** `npm run start:multi-api` + `npm run start:worker`
- Do not stack PM2 cluster mode with `src/cluster.js`.

## Connection budget (Hostinger)

`API_INSTANCES × DB_POOL_LIMIT + worker pools + admin` must stay under `max_user_connections=75`, with reserved headroom for real traffic. Prefer profile `staging-4c-8g` until dedicated MySQL.

## Checklist before go-live

1. Backup MySQL
2. Approved change window
3. `TRUST_PROXY=1` behind Nginx only
4. TLS certs installed
5. Separate `PROCESS_ROLE=worker` for notifications
6. `METRICS_TOKEN` set; scrape `/metrics/prometheus`
7. Rollback: previous release tag + PM2 restart + Nginx previous conf
