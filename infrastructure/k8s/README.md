# LogiX Kubernetes Infrastructure (Local MVP)

Kustomize-structured Kubernetes manifests for all **12 LogiX backend microservices** (9 NestJS + 3 FastAPI), **Redis**, **Apache Kafka (KRaft)**, local **PostgreSQL 17**, one-shot initialization/migration Jobs, and **Ingress**.

All workloads default to `replicas: 1` for a lightweight, deterministic local deployment without autoscaling complexity.

---

## Directory Layout

```text
infrastructure/k8s/
├── base/
│   ├── namespace.yaml              # `logix` namespace
│   ├── configmap-common.yaml       # Shared non-sensitive env vars
│   ├── infra/                      # Redis, Kafka KRaft, kafka-init Job
│   ├── jobs/                       # db-migrate Job & manual db-seed Job
│   ├── backend-node/               # 9 NestJS Deployments + ClusterIP Services
│   ├── backend-python/             # 3 FastAPI Deployments + ClusterIP Services
│   ├── ingress.yaml                # Routes `/` -> api-gateway:3000
│   └── kustomization.yaml
├── overlays/
│   └── local/
│       ├── postgres-local.yaml     # Local Postgres 17 StatefulSet + 11-DB init SQL
│       ├── secret.example.yaml     # Secret template (copy to secret.local.yaml)
│       └── kustomization.yaml
└── scripts/
    ├── deploy-local.sh             # One-shot Bash script (Git Bash / WSL / Linux)
    └── deploy-local.ps1            # One-shot PowerShell script (Windows)
```

---

## 1. Prerequisites (Windows + k3d)

Ensure **Docker Desktop** is running, then install `k3d` (and optionally `k9s`), reload `PATH` (or open a new terminal), and create a lightweight single-node cluster:

```powershell
winget install --id k3d.k3d -e   # or: choco install k3d
winget install --id Derailed.k9s -e

# Reload PATH in the current PowerShell session after installing new CLIs
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

# Use --no-lb with direct port mapping to avoid Windows Docker Desktop serverlb TLS timeouts.
k3d cluster create logix-dev --agents 0 --no-lb --api-port 127.0.0.1:6550 -p "3000:80@server:0:direct"
kubectl get nodes
```

---

## Quick Start (One-Shot Deployment)

Once Docker Desktop is running and `k3d` + `kubectl` are installed, you can run the entire workflow (create cluster, build 13 images, import into `k3d`, apply manifests, wait for migrations/topics, and optionally seed demo data) in a single command from `infrastructure/k8s/`:

```bash
# Git Bash / WSL / Linux
cd LogiX-Backend/infrastructure/k8s
./scripts/deploy-local.sh --seed
```

```powershell
# Native Windows PowerShell
cd LogiX-Backend\infrastructure\k8s
.\scripts\deploy-local.ps1 -Seed
```

Useful flags:
- `--skip-build` / `-SkipBuild`: Reuse existing `logix/*:dev` images in `k3d` and only re-apply K8s manifests.
- `--reset` / `-Reset`: Delete and recreate the `logix-dev` cluster cleanly.
- `--seed` / `-Seed`: Run `db-seed` automatically after migrations complete.

---

## 2. Manual Step-by-Step: Build & Import Docker Images

Run all builds from `LogiX-Backend/` root:

```powershell
cd LogiX-Backend

# 1. Migration & Seed tooling image
docker build -f infrastructure/docker/tools/Dockerfile -t logix/tools:dev .

# 2. NestJS services (9 services; shares the cached `deps` layer)
$nodeServices = @(
  @{ name = "api-gateway";          port = 3000 },
  @{ name = "identity-service";     port = 3001 },
  @{ name = "order-service";        port = 3002 },
  @{ name = "master-data-service";  port = 3003 },
  @{ name = "inventory-service";    port = 3004 },
  @{ name = "fulfillment-service";  port = 3005 },
  @{ name = "transport-service";    port = 3006 },
  @{ name = "notification-service"; port = 3007 },
  @{ name = "audit-service";        port = 3008 }
)
foreach ($svc in $nodeServices) {
  docker build -f infrastructure/docker/node/Dockerfile `
    --build-arg SERVICE=$($svc.name) --build-arg PORT=$($svc.port) `
    -t "logix/$($svc.name):dev" .
}

# 3. FastAPI AI services (3 services)
docker build -f infrastructure/docker/python/Dockerfile `
  --build-arg SERVICE=agent-service --build-arg PACKAGE=logix_agent --build-arg PORT=8001 `
  -t logix/agent-service:dev .

docker build -f infrastructure/docker/python/Dockerfile `
  --build-arg SERVICE=forecast-service --build-arg PACKAGE=logix_forecast --build-arg PORT=8002 `
  -t logix/forecast-service:dev .

docker build -f infrastructure/docker/python/Dockerfile `
  --build-arg SERVICE=route-optimizer-service --build-arg PACKAGE=logix_route_optimizer --build-arg PORT=8003 --build-arg EXTRAS=optimization `
  -t logix/route-optimizer-service:dev .

# 4. Import all local images into the k3d cluster
k3d image import -c logix-dev `
  logix/tools:dev `
  logix/api-gateway:dev `
  logix/identity-service:dev `
  logix/order-service:dev `
  logix/master-data-service:dev `
  logix/inventory-service:dev `
  logix/fulfillment-service:dev `
  logix/transport-service:dev `
  logix/notification-service:dev `
  logix/audit-service:dev `
  logix/agent-service:dev `
  logix/forecast-service:dev `
  logix/route-optimizer-service:dev
```

---

## 3. Configure Secrets & Deploy

```powershell
# Preview rendered manifests offline
kubectl kustomize infrastructure/k8s/overlays/local

# Create namespace & apply your local secret (copied from secret.example.yaml)
kubectl apply -f infrastructure/k8s/base/namespace.yaml
Copy-Item infrastructure/k8s/overlays/local/secret.example.yaml infrastructure/k8s/overlays/local/secret.local.yaml
# Edit secret.local.yaml with real secrets if desired, then apply:
kubectl apply -f infrastructure/k8s/overlays/local/secret.local.yaml

# Deploy all workloads, StatefulSets, Jobs, and Ingress
kubectl apply -k infrastructure/k8s/overlays/local
```

---

## 4. Verify & Seed Demo Data

```powershell
# Wait for one-shot initialization jobs
kubectl -n logix wait --for=condition=complete job/db-migrate --timeout=240s
kubectl -n logix wait --for=condition=complete job/kafka-init --timeout=240s

# Check all pods
kubectl -n logix get pods

# Optional: run manual demo data seeding
kubectl -n logix delete job db-seed --ignore-not-found
kubectl apply -f infrastructure/k8s/base/jobs/db-seed-job.yaml
kubectl -n logix wait --for=condition=complete job/db-seed --timeout=120s
kubectl -n logix logs job/db-seed

# Smoke-test API Gateway via k3d Ingress
Invoke-RestMethod http://localhost:3000/health
```

Run `LogiX-Frontend` locally with `pnpm dev` (`http://localhost:3009`), which connects directly to `http://localhost:3000`.
