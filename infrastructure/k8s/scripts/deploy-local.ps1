<#
.SYNOPSIS
  One-shot deployment script for the LogiX backend stack on a local k3d cluster.

.DESCRIPTION
  Can be invoked from any working directory, e.g.:
    cd infrastructure/k8s
    .\scripts\deploy-local.ps1 -Seed

.PARAMETER SkipBuild
  Skip Docker image builds and k3d image import.

.PARAMETER Seed
  Run the manual demo data seeding Job after cluster readiness.

.PARAMETER Reset
  Delete and recreate the local k3d cluster from scratch.
#>
[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$Seed,
  [switch]$Reset
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ClusterName = "logix-dev"
$Namespace = "logix"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$K8sDir = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$RepoRoot = (Resolve-Path (Join-Path $K8sDir "..\..")).Path
$OverlayDir = Join-Path $K8sDir "overlays\local"

function Assert-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' was not found in PATH."
  }
}

function Invoke-Checked([scriptblock]$Command, [string]$ErrorMessage) {
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$ErrorMessage (exit code $LASTEXITCODE)"
  }
}

function Wait-PodExists([string]$PodName) {
  $retries = 30
  for ($i = 0; $i -lt $retries; $i++) {
    kubectl -n $Namespace get pod $PodName *> $null
    if ($LASTEXITCODE -eq 0) { return }
    Start-Sleep -Seconds 2
  }
  throw "Timed out waiting for pod '$PodName' to be created."
}

Write-Host ">>> [1/6] Checking prerequisites..." -ForegroundColor Cyan
Assert-Command "docker"
Assert-Command "k3d"
Assert-Command "kubectl"
Invoke-Checked { docker info *> $null } "Docker daemon is not running. Start Docker Desktop and retry"

Write-Host ">>> [2/6] Ensuring k3d cluster '$ClusterName' is running..." -ForegroundColor Cyan
$clusterExists = $false
k3d cluster list $ClusterName *> $null
if ($LASTEXITCODE -eq 0) { $clusterExists = $true }

if ($Reset -and $clusterExists) {
  Write-Host "    Deleting existing cluster '$ClusterName' (-Reset)..."
  Invoke-Checked { k3d cluster delete $ClusterName } "Failed to delete cluster '$ClusterName'"
  $clusterExists = $false
}

if (-not $clusterExists) {
  # Use --no-lb + :direct port mapping to avoid Windows Docker Desktop serverlb TLS timeouts.
  Invoke-Checked {
    k3d cluster create $ClusterName --agents 0 --no-lb --api-port 127.0.0.1:6550 -p "3000:80@server:0:direct"
  } "Failed to create k3d cluster '$ClusterName'"
} else {
  k3d cluster start $ClusterName *> $null
}

Invoke-Checked { kubectl config use-context "k3d-$ClusterName" | Out-Null } "Failed to switch kubectl context"
Invoke-Checked { kubectl get nodes } "Failed to query Kubernetes nodes"

if (-not $SkipBuild) {
  Write-Host ">>> [3/6] Building all 13 Docker images from $RepoRoot..." -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    Invoke-Checked { docker build -f infrastructure/docker/tools/Dockerfile -t logix/tools:dev . } "Failed to build logix/tools:dev"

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
      Write-Host "    Building logix/$($svc.name):dev (port $($svc.port))..."
      Invoke-Checked {
        docker build -f infrastructure/docker/node/Dockerfile `
          --build-arg "SERVICE=$($svc.name)" --build-arg "PORT=$($svc.port)" `
          -t "logix/$($svc.name):dev" .
      } "Failed to build logix/$($svc.name):dev"
    }

    Write-Host "    Building FastAPI AI services..."
    Invoke-Checked {
      docker build -f infrastructure/docker/python/Dockerfile `
        --build-arg SERVICE=agent-service --build-arg PACKAGE=logix_agent --build-arg PORT=8001 `
        -t logix/agent-service:dev .
    } "Failed to build logix/agent-service:dev"

    Invoke-Checked {
      docker build -f infrastructure/docker/python/Dockerfile `
        --build-arg SERVICE=forecast-service --build-arg PACKAGE=logix_forecast --build-arg PORT=8002 `
        -t logix/forecast-service:dev .
    } "Failed to build logix/forecast-service:dev"

    Invoke-Checked {
      docker build -f infrastructure/docker/python/Dockerfile `
        --build-arg SERVICE=route-optimizer-service --build-arg PACKAGE=logix_route_optimizer --build-arg PORT=8003 --build-arg EXTRAS=optimization `
        -t logix/route-optimizer-service:dev .
    } "Failed to build logix/route-optimizer-service:dev"

    Write-Host ">>> [4/6] Importing images into k3d cluster '$ClusterName'..." -ForegroundColor Cyan
    Invoke-Checked {
      k3d image import -c $ClusterName `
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
    } "Failed to import images into k3d"
  } finally {
    Pop-Location
  }
} else {
  Write-Host ">>> [3/6 & 4/6] Skipping image build and import (-SkipBuild)." -ForegroundColor Yellow
}

Write-Host ">>> [5/6] Applying Namespace, Secrets, and Kustomize manifests..." -ForegroundColor Cyan
Invoke-Checked { kubectl apply -f (Join-Path $K8sDir "base\namespace.yaml") } "Failed to apply namespace"

$SecretFile = Join-Path $OverlayDir "secret.local.yaml"
if (-not (Test-Path $SecretFile)) {
  Write-Host "    Creating $SecretFile from secret.example.yaml..."
  Copy-Item (Join-Path $OverlayDir "secret.example.yaml") $SecretFile
}
Invoke-Checked { kubectl apply -f $SecretFile } "Failed to apply local secret"
Invoke-Checked { kubectl apply -k $OverlayDir } "Failed to apply Kustomize overlay"

Write-Host ">>> [6/6] Waiting for stateful infra and init jobs..." -ForegroundColor Cyan
foreach ($pod in @("postgres-0", "redis-0", "kafka-0")) {
  Wait-PodExists $pod
  Invoke-Checked { kubectl -n $Namespace wait --for=condition=ready "pod/$pod" --timeout=180s } "Pod $pod did not become ready"
}

Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-migrate --timeout=240s } "db-migrate job failed"
Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/kafka-init --timeout=240s } "kafka-init job failed"

if ($Seed) {
  Write-Host ">>> Running demo data seed job..." -ForegroundColor Cyan
  kubectl -n $Namespace delete job db-seed --ignore-not-found | Out-Null
  Invoke-Checked { kubectl apply -f (Join-Path $K8sDir "base\jobs\db-seed-job.yaml") } "Failed to create db-seed job"
  Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-seed --timeout=180s } "db-seed job failed"
  kubectl -n $Namespace logs job/db-seed
}

Write-Host "`n>>> Current pod status:" -ForegroundColor Green
kubectl -n $Namespace get pods

Write-Host "`n>>> Waiting for api-gateway readiness & probing http://localhost:3000/health..." -ForegroundColor Green
Invoke-Checked { kubectl -n $Namespace rollout status deployment/api-gateway --timeout=180s } "api-gateway rollout did not complete"
Invoke-RestMethod http://localhost:3000/health

Write-Host "`nDone! Start LogiX-Frontend locally with: cd LogiX-Frontend && pnpm dev" -ForegroundColor Green
