# Relay observability

The self-hosted relay logs to stdout and keeps no external telemetry. Read it with:

```bash
docker compose logs -f relay
```

Every HTTP request logs its method, path and status; Effect spans name the operation that failed (for example `relay.managed_endpoint_reaper.sweep`). `GET /health` answers 200 when the relay is up, and the container's health check uses it.

## Common problems

- **Computers unreachable over Cloudflare:** Check the tunnel in the Cloudflare dashboard and the relay log for Cloudflare API errors. Sustained 429s mean the API token is rate limited or a recovery loop is running.
- **Computers unreachable over the relay tunnel:** The host's control WebSocket must reach `https://<relay>/v1/tunnel/connect`. A 401 there means the tunnel secret changed (restore `/data/tunnel-secret` from backup or re-link). Public requests that answer 502 mean no host is connected for that name; 504 means the host did not open a data stream in time.
- **Certificates for tunnel hostnames:** Caddy asks `relay:8081/v1/tunnel/ask` before issuing an on-demand certificate. A 404 there means the name has no allocation, which is expected for scanners.
- **Push delivery failing:** Look for `relay.fcm.process` errors; an expired FCM service account fails every job.
- **Tunnel cleanup:** `RELAY_TUNNEL_CLEANUP_MODE` accepts `off` (default), `dry-run` or `enabled`. To stop cleanup during an incident, set it to `off` and run `docker compose up -d relay`.
