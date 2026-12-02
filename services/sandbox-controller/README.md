# Sandbox controller (scaffold)

HTTP API for provisioning isolated VM / container sandboxes that run `lajid`.

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness |
| POST | `/sandboxes` | Create sandbox; returns `{ sandbox_id, endpoint, status }` |

## Run locally

```bash
cd services/sandbox-controller
go run .
```

Environment:

- `SANDBOX_CONTROLLER_ADDR` — listen address (default `:8091`)
- `SANDBOX_PLACEHOLDER_ENDPOINT` — stub daemon endpoint returned until VM pool is wired

## Next steps (production)

1. Provision VM / K8s Job with workspace clone (`git_url` / `branch`).
2. Start `lajid` inside the sandbox with isolated filesystem + network policy.
3. Return gRPC endpoint (TCP + bearer or UDS forwarded via sidecar).
4. Client `CreateRun` sets `workspace_root` to sandbox path and connects to remote endpoint.
