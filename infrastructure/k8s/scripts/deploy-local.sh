#!/usr/bin/env bash
# One-shot deployment script for the LogiX backend stack on a local k3d cluster.
# Can be invoked from any working directory, e.g.:
#   cd infrastructure/k8s && ./scripts/deploy-local.sh --seed
#
# Flags:
#   --skip-build   Skip Docker image builds and k3d image import
#   --seed         Run the manual demo data seeding Job after cluster readiness
#   --reset        Delete and recreate the local k3d cluster from scratch

set -euo pipefail

CLUSTER_NAME="logix-dev"
NAMESPACE="logix"
SKIP_BUILD=false
RUN_SEED=false
RESET_CLUSTER=false

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=true ;;
    --seed)       RUN_SEED=true ;;
    --reset)      RESET_CLUSTER=true ;;
    -h|--help)
      echo "Usage: $0 [--skip-build] [--seed] [--reset]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--skip-build] [--seed] [--reset]" >&2
      exit 1
      ;;
  esac
done

# Resolve paths relative to this script so it works from any cwd.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
K8S_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$K8S_DIR/../.." && pwd)"
OVERLAY_DIR="$K8S_DIR/overlays/local"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "ERROR: '$1' is not installed or not in PATH." >&2
    exit 1
  fi
}

wait_for_pod_exists() {
  local pod_name="$1"
  local retries=30
  local i=0
  until kubectl -n "$NAMESPACE" get pod "$pod_name" >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -ge "$retries" ]; then
      echo "ERROR: Pod '$pod_name' was not created within timeout." >&2
      exit 1
    fi
    sleep 2
  done
}

echo ">>> [1/6] Checking prerequisites..."
require_cmd docker
require_cmd k3d
require_cmd kubectl
docker info >/dev/null 2>&1 || {
  echo "ERROR: Docker daemon is not running. Start Docker Desktop and retry." >&2
  exit 1
}

echo ">>> [2/6] Ensuring k3d cluster '$CLUSTER_NAME' is running..."
if [ "$RESET_CLUSTER" = true ] && k3d cluster list "$CLUSTER_NAME" >/dev/null 2>&1; then
  echo "    Deleting existing cluster '$CLUSTER_NAME' (--reset)..."
  k3d cluster delete "$CLUSTER_NAME"
fi

if ! k3d cluster list "$CLUSTER_NAME" >/dev/null 2>&1; then
  # Use --no-lb + :direct port mapping to avoid Windows Docker Desktop serverlb TLS timeouts.
  k3d cluster create "$CLUSTER_NAME" \
    --agents 0 \
    --no-lb \
    --api-port 127.0.0.1:6550 \
    -p "3000:80@server:0:direct"
else
  k3d cluster start "$CLUSTER_NAME" >/dev/null 2>&1 || true
fi

kubectl config use-context "k3d-${CLUSTER_NAME}" >/dev/null
kubectl get nodes

if [ "$SKIP_BUILD" = false ]; then
  echo ">>> [3/6] Building all 13 Docker images from $REPO_ROOT..."
  cd "$REPO_ROOT"

  docker build -f infrastructure/docker/tools/Dockerfile -t logix/tools:dev .

  NODE_SERVICES=(
    "api-gateway:3000"
    "identity-service:3001"
    "order-service:3002"
    "master-data-service:3003"
    "inventory-service:3004"
    "fulfillment-service:3005"
    "transport-service:3006"
    "notification-service:3007"
    "audit-service:3008"
  )
  for entry in "${NODE_SERVICES[@]}"; do
    svc="${entry%%:*}"
    port="${entry##*:}"
    echo "    Building logix/${svc}:dev (port ${port})..."
    docker build -f infrastructure/docker/node/Dockerfile \
      --build-arg "SERVICE=${svc}" \
      --build-arg "PORT=${port}" \
      -t "logix/${svc}:dev" .
  done

  echo "    Building FastAPI AI services..."
  docker build -f infrastructure/docker/python/Dockerfile \
    --build-arg SERVICE=agent-service \
    --build-arg PACKAGE=logix_agent \
    --build-arg PORT=8001 \
    -t logix/agent-service:dev .

  docker build -f infrastructure/docker/python/Dockerfile \
    --build-arg SERVICE=forecast-service \
    --build-arg PACKAGE=logix_forecast \
    --build-arg PORT=8002 \
    -t logix/forecast-service:dev .

  docker build -f infrastructure/docker/python/Dockerfile \
    --build-arg SERVICE=route-optimizer-service \
    --build-arg PACKAGE=logix_route_optimizer \
    --build-arg PORT=8003 \
    --build-arg EXTRAS=optimization \
    -t logix/route-optimizer-service:dev .

  echo ">>> [4/6] Importing images into k3d cluster '$CLUSTER_NAME'..."
  k3d image import -c "$CLUSTER_NAME" \
    logix/tools:dev \
    logix/api-gateway:dev \
    logix/identity-service:dev \
    logix/order-service:dev \
    logix/master-data-service:dev \
    logix/inventory-service:dev \
    logix/fulfillment-service:dev \
    logix/transport-service:dev \
    logix/notification-service:dev \
    logix/audit-service:dev \
    logix/agent-service:dev \
    logix/forecast-service:dev \
    logix/route-optimizer-service:dev
else
  echo ">>> [3/6 & 4/6] Skipping image build and import (--skip-build)."
fi

echo ">>> [5/6] Applying Namespace, Secrets, and Kustomize manifests..."
kubectl apply -f "$K8S_DIR/base/namespace.yaml"

SECRET_FILE="$OVERLAY_DIR/secret.local.yaml"
if [ ! -f "$SECRET_FILE" ]; then
  echo "    Creating $SECRET_FILE from secret.example.yaml..."
  cp "$OVERLAY_DIR/secret.example.yaml" "$SECRET_FILE"
fi
kubectl apply -f "$SECRET_FILE"
kubectl apply -k "$OVERLAY_DIR"

echo ">>> [6/6] Waiting for stateful infra and init jobs..."
for pod in postgres-0 redis-0 kafka-0; do
  wait_for_pod_exists "$pod"
  kubectl -n "$NAMESPACE" wait --for=condition=ready "pod/${pod}" --timeout=180s
done

kubectl -n "$NAMESPACE" wait --for=condition=complete job/db-migrate --timeout=240s
kubectl -n "$NAMESPACE" wait --for=condition=complete job/kafka-init --timeout=240s

if [ "$RUN_SEED" = true ]; then
  echo ">>> Running demo data seed job..."
  kubectl -n "$NAMESPACE" delete job db-seed --ignore-not-found
  kubectl apply -f "$K8S_DIR/base/jobs/db-seed-job.yaml"
  kubectl -n "$NAMESPACE" wait --for=condition=complete job/db-seed --timeout=180s
  kubectl -n "$NAMESPACE" logs job/db-seed
fi

echo ""
echo ">>> Current pod status:"
kubectl -n "$NAMESPACE" get pods

echo ""
echo ">>> Waiting for api-gateway readiness & probing http://localhost:3000/health..."
kubectl -n "$NAMESPACE" rollout status deployment/api-gateway --timeout=180s
if command -v curl >/dev/null 2>&1; then
  curl -fsS http://localhost:3000/health || true
  echo ""
fi

echo "Done! Start LogiX-Frontend locally with: cd LogiX-Frontend && pnpm dev"
