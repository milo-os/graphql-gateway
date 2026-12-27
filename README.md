# GraphQL Gateway for Milo APIServer

This project provides a **GraphQL gateway** that sits in front of Milo APIServer REST/OpenAPI services and exposes a unified GraphQL API. It uses **Hive Gateway** with a supergraph composed in CI from OpenAPI specs and committed to `supergraph/supergraph.graphql`.

> **Status**: This gateway is in an **initial, non‑production stage**. It is intended **only for local testing by the Datum team** and **is not production ready**.

## Architecture

- **Build-time Supergraph Composition**: A scheduled workflow composes the supergraph from the staging OpenAPI discovery document and opens a PR when the SDL changes. Every replica serves the committed bytes.
- **mTLS Authentication**: Uses client certificates (mTLS) to authenticate with the Kubernetes API server.
- **Drift Guard**: At boot the gateway compares the committed path list with the live `/openapi/v3` document and logs a warning when they differ. It never blocks startup.

### What Hive Gateway is

- **Hive Gateway**: a production-ready GraphQL gateway/router from the GraphQL Hive ecosystem.
- It:
  - Serves the supergraph SDL composed in CI from the Milo APIServer OpenAPI specs.
  - Executes incoming GraphQL operations by delegating to the underlying Milo APIs.
  - Handles concerns like header propagation, TLS, caching, and observability.

### Environment Variables

| Variable                 | Description                                                                                                        | Default                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| `PORT`                   | Port the gateway listens on                                                                                        | `4000`                            |
| `KUBECONFIG`             | Path to kubeconfig file for K8s authentication                                                                     | Required                          |
| `SUPERGRAPH_PATH`        | Path to the committed supergraph SDL                                                                               | `./supergraph/supergraph.graphql` |
| `LOGGING`                | Log level (`debug`, `info`, `warn`, `error`)                                                                       | `info`                            |
| `UPSTREAM_TIMEOUT_MS`    | Deadline (ms) per Milo call: headers on the user-token path, whole response on the mTLS path                       | `10000` (10s)                     |
| `TELEMETRY_TIMEOUT_MS`   | Deadline (ms) for response headers on metric and log queries to the telemetry query API                            | `35000` (35s)                     |
| `NODE_EXTRA_CA_CERTS`    | Path to CA certificate for trusting K8s API server                                                                 | Required for mTLS                 |
| `GRAPHQL_MAX_BODY_BYTES` | Largest request body; bigger bodies get a 413                                                                      | `262144` (256 KiB)                |
| `GRAPHQL_MAX_DEPTH`      | Deepest field nesting in an operation                                                                              | `12`                              |
| `GRAPHQL_MAX_ALIASES`    | Most aliased fields in an operation. Sized for cloud-portal's unpaginated per-org members query                    | `200`                             |
| `GRAPHQL_MAX_TOKENS`     | Most lexical tokens in a document                                                                                  | `4000`                            |
| `GRAPHQL_MAX_COST`       | Highest graphql-armor cost score for an operation                                                                  | `5000`                            |
| `GRAPHQL_INTROSPECTION`  | Answer `__schema` / `__type` and keep "Did you mean" hints in errors. Staging turns it on for the portals' codegen | `false`                           |
| `GRAPHQL_LABORATORY`     | Serve the Hive Laboratory UI and landing page                                                                      | `false`                           |

An operation over a limit is refused with a GraphQL error that names the
limit, and the gateway logs a warning. The defaults sit well above the largest
operations the portals send: `src/gateway/runtime/limits.test.ts` replays
every cloud-portal and staff-portal operation against them. Raise a limit with
its variable rather than reshaping a query.

### Project Scripts

Defined in `package.json`:

- **`pnpm build`**
  - Compiles TypeScript source code to JavaScript.

- **`pnpm dev`**
  - Runs the gateway in development mode with hot reloading.

- **`pnpm start`**
  - Runs the compiled gateway from `dist/`.

- **`pnpm lint`**
  - Runs ESLint on the codebase.

- **`pnpm supergraph:compose --server <url> --token <token>`**
  - Composes `supergraph/supergraph.graphql` and `supergraph/paths.json` from a live API server. See [Supergraph Snapshot](#supergraph-snapshot).

### Local Testing

A comprehensive local testing script is provided at `scripts/local-test.sh`. This script:

1. Verifies the correct kubectl context is active
2. Generates client certificates using cert-manager
3. Creates a local kubeconfig with mTLS credentials
4. Sets up port-forwarding to the Milo APIServer
5. Runs the gateway locally

**Prerequisites**:

- `kubectl` configured with access to the staging cluster
- `cert-manager` installed in the cluster
- Entry in `/etc/hosts`: `127.0.0.1 milo-apiserver`

**Usage**:

```bash
./scripts/local-test.sh
```

The gateway serves the committed snapshot, so a local run does not compose. If the local cluster's APIs differ from the snapshot, re-run `pnpm supergraph:compose` against the port-forward and restore the files afterwards.

### Supergraph Snapshot

`supergraph/supergraph.graphql` is the SDL every replica serves and `supergraph/paths.json` records the OpenAPI paths it was composed from. Both are generated by `scripts/compose-supergraph.ts` and committed together.

`.github/workflows/compose-supergraph.yaml` runs the script daily against staging and opens or updates the `compose-supergraph` PR when the output changes. It authenticates with `datum-cloud/setup-datumctl-action` using the `STAGING_DATUMCTL_CREDENTIALS` repository secret.

To compose manually:

```bash
export DATUM_TOKEN="$(datumctl auth get-token --output=token)"
pnpm supergraph:compose \
  --server https://api.staging.env.datum.net \
  --endpoint 'https://milo-apiserver.datum-system.svc.cluster.local:6443{context.headers.x-resource-endpoint-prefix}'
```

The `--endpoint` template is baked into the SDL transports. The workflow passes the in-cluster service URL so the committed snapshot is not tied to the staging ingress.

### Kubernetes Deployment

The gateway is deployed to Kubernetes using the manifests in `config/base/`. Key components:

- **deployment.yaml**: Gateway deployment with mTLS volume mounts
- **service.yaml**: ClusterIP service exposing port 4000
- **http-route.yaml**: HTTPRoute for ingress configuration
- **milo-control-plane-kubeconfig.yaml**: ConfigMap with kubeconfig template

### Querying Milo through the Gateway

- **Using the built‑in GraphQL UI**:
  - When running the gateway, it exposes a GraphQL endpoint at `http://127.0.0.1:4000/graphql`.
  - Open this URL in your browser to use the UI for exploring the schema and running queries against Milo.

- **[Client Usage Guide](docs/CLIENT_USAGE.md)**:
  - Check the detailed guide on how to setup `codegen` and use the gateway from a client application, including **Parent Resources** setup.

- **Health Endpoints**:
  - `/healthcheck` - Liveness probe (the HTTPS server is accepting requests)
  - `/readiness` - Readiness probe (K8s auth initialized and the committed supergraph snapshot loaded)
