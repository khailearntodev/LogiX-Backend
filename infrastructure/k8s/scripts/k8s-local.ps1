<#
.SYNOPSIS
  Short, ergonomic CLI helper for managing LogiX on Docker Desktop Kubernetes.

.EXAMPLES
  pnpm k8s:up
  pnpm k8s:reload order-service
  pnpm k8s:reload identity-service notification-service agent-service
  pnpm k8s:reload all
  pnpm k8s:migrate
  pnpm k8s:stop
  pnpm k8s:start
  pnpm k8s:status
  pnpm k8s:hpa:on
  pnpm k8s:hpa:off
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet("up", "reload", "migrate", "seed", "stop", "start", "status", "hpa-on", "hpa-off", "monitoring-on", "monitoring-off")]
  [string]$Action,

  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]]$Targets = @("all")
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Namespace = "logix"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$K8sDir = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$RepoRoot = (Resolve-Path (Join-Path $K8sDir "..\..")).Path
$OverlayDir = Join-Path $K8sDir "overlays\local"

$NodeServices = @{
  "api-gateway"          = 3000
  "identity-service"     = 3001
  "order-service"        = 3002
  "master-data-service"  = 3003
  "inventory-service"    = 3004
  "fulfillment-service"  = 3005
  "transport-service"    = 3006
  "notification-service" = 3007
  "audit-service"        = 3008
}

$PythonServices = @{
  "agent-service"           = @{ package = "logix_agent";           port = 8001; extras = "" }
  "forecast-service"        = @{ package = "logix_forecast";        port = 8002; extras = "" }
  "route-optimizer-service" = @{ package = "logix_route_optimizer"; port = 8003; extras = "optimization" }
}

function Invoke-Checked([scriptblock]$Cmd, [string]$ErrMsg) {
  & $Cmd
  if ($LASTEXITCODE -ne 0) { throw "$ErrMsg (exit code $LASTEXITCODE)" }
}

function Wait-InfraReady {
  Write-Host ">>> Waiting for postgres-0, redis-0, and kafka-0 pods..." -ForegroundColor Cyan
  foreach ($pod in @("postgres-0", "redis-0", "kafka-0")) {
    Invoke-Checked { kubectl -n $Namespace wait --for=condition=ready "pod/$pod" --timeout=180s } "Timed out waiting for pod/$pod"
  }
  Write-Host ">>> Verifying Kafka broker protocol readiness..." -ForegroundColor Cyan
  $maxAttempts = 20
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    for ($i = 1; $i -le $maxAttempts; $i++) {
      kubectl -n $Namespace exec kafka-0 -c kafka -- /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server localhost:29092 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Write-Host ">>> Kafka broker is accepting client connections." -ForegroundColor Green
        return
      }
      Start-Sleep -Seconds 3
    }
    Write-Warning "Kafka broker probe did not respond within 60s; proceeding anyway."
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Sync-ImageToCluster([string]$ImageTag) {
  # Docker Desktop kind-based K8s caches images inside desktop-control-plane's containerd
  # and hides that control-plane container from `docker ps`, so probe it via `docker inspect`.
  $kindRunning = docker inspect desktop-control-plane --format "{{.State.Running}}" 2>$null
  if ($LASTEXITCODE -eq 0 -and $kindRunning -eq "true") {
    Write-Host ">>> Importing $ImageTag into desktop-control-plane containerd..." -ForegroundColor Cyan
    $tmpTar = Join-Path $env:TEMP ("logix-img-" + [Guid]::NewGuid().ToString("N") + ".tar")
    try {
      Invoke-Checked { docker save -o $tmpTar $ImageTag } "Failed to save $ImageTag"
      cmd /c "docker exec -i desktop-control-plane ctr -n k8s.io images import --platform linux/amd64 - < `"$tmpTar`"" | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Failed to import $ImageTag into desktop-control-plane" }
    } finally {
      Remove-Item $tmpTar -ErrorAction SilentlyContinue
    }
  }
}

function Build-ServiceImage([string]$Name) {
  Push-Location $RepoRoot
  try {
    if ($NodeServices.ContainsKey($Name)) {
      $port = $NodeServices[$Name]
      Write-Host ">>> Building logix/${Name}:dev (Node, port $port)..." -ForegroundColor Cyan
      Invoke-Checked {
        docker build -f infrastructure/docker/node/Dockerfile `
          --build-arg "SERVICE=$Name" --build-arg "PORT=$port" `
          -t "logix/${Name}:dev" .
      } "Failed to build $Name"
    } elseif ($PythonServices.ContainsKey($Name)) {
      $cfg = $PythonServices[$Name]
      Write-Host ">>> Building logix/${Name}:dev (Python, port $($cfg.port))..." -ForegroundColor Cyan
      $argsList = @(
        "build", "-f", "infrastructure/docker/python/Dockerfile",
        "--build-arg", "SERVICE=$Name",
        "--build-arg", "PACKAGE=$($cfg.package)",
        "--build-arg", "PORT=$($cfg.port)"
      )
      if ($cfg.extras) { $argsList += @("--build-arg", "EXTRAS=$($cfg.extras)") }
      $argsList += @("-t", "logix/${Name}:dev", ".")
      Invoke-Checked { & docker @argsList } "Failed to build $Name"
    } else {
      $allNames = ($NodeServices.Keys + $PythonServices.Keys) | Sort-Object
      throw "Unknown service '$Name'. Valid services: $($allNames -join ', '), or 'all'."
    }
    Sync-ImageToCluster "logix/${Name}:dev"
  } finally {
    Pop-Location
  }
}

switch ($Action) {
  "up" {
    Write-Host ">>> Deploying LogiX to Docker Desktop Kubernetes..." -ForegroundColor Cyan
    Invoke-Checked { kubectl apply -f (Join-Path $K8sDir "base\namespace.yaml") } "Failed to apply namespace"
    $secretFile = Join-Path $OverlayDir "secret.local.yaml"
    if (-not (Test-Path $secretFile)) {
      throw "Missing $secretFile. Copy secret.example.yaml -> secret.local.yaml first."
    }
    Invoke-Checked { kubectl apply -f $secretFile } "Failed to apply secret"
    Invoke-Checked { kubectl apply -k $OverlayDir } "Failed to apply Kustomize overlay"

    $patchFile = Join-Path $env:TEMP "logix-gw-lb-patch.json"
    '{"spec":{"type":"LoadBalancer"}}' | Set-Content -Encoding ascii $patchFile
    Invoke-Checked { kubectl -n $Namespace patch svc api-gateway --patch-file $patchFile } "Failed to expose api-gateway LoadBalancer"
    Remove-Item $patchFile -ErrorAction SilentlyContinue

    Wait-InfraReady

    Write-Host ">>> Waiting for all deployments to become available..." -ForegroundColor Cyan
    kubectl -n $Namespace wait --for=condition=available deploy --all --timeout=240s
    kubectl -n $Namespace get pods
  }

  "reload" {
    if ($Targets.Count -eq 0 -or ($Targets -contains "all")) {
      foreach ($name in ($NodeServices.Keys + $PythonServices.Keys)) {
        Build-ServiceImage $name
      }
      Write-Host ">>> Rolling restart all deployments..." -ForegroundColor Cyan
      Invoke-Checked { kubectl -n $Namespace rollout restart deployment } "Failed to restart deployments"
      kubectl -n $Namespace rollout status deployment/api-gateway --timeout=180s
      kubectl -n $Namespace rollout status deployment/order-service --timeout=180s
    } else {
      $uniqueTargets = @($Targets | Select-Object -Unique)
      $allNames = ($NodeServices.Keys + $PythonServices.Keys) | Sort-Object
      foreach ($svc in $uniqueTargets) {
        if (-not $NodeServices.ContainsKey($svc) -and -not $PythonServices.ContainsKey($svc)) {
          throw "Unknown service '$svc'. Valid services: $($allNames -join ', '), or 'all'."
        }
      }
      foreach ($svc in $uniqueTargets) {
        Build-ServiceImage $svc
      }
      foreach ($svc in $uniqueTargets) {
        Write-Host ">>> Rolling restart deployment/$svc..." -ForegroundColor Cyan
        Invoke-Checked { kubectl -n $Namespace rollout restart "deployment/$svc" } "Failed to restart $svc"
      }
      foreach ($svc in $uniqueTargets) {
        Invoke-Checked { kubectl -n $Namespace rollout status "deployment/$svc" --timeout=180s } "Rollout failed for $svc"
      }
    }
    Write-Host ">>> Reload complete!" -ForegroundColor Green
  }

  "migrate" {
    Push-Location $RepoRoot
    try {
      Write-Host ">>> Building logix/tools:dev..." -ForegroundColor Cyan
      Invoke-Checked { docker build -f infrastructure/docker/tools/Dockerfile -t logix/tools:dev . } "Failed to build tools image"
      Sync-ImageToCluster "logix/tools:dev"
    } finally {
      Pop-Location
    }
    Write-Host ">>> Running job/db-migrate..." -ForegroundColor Cyan
    kubectl -n $Namespace delete job db-migrate --ignore-not-found | Out-Null
    Invoke-Checked { kubectl apply -f (Join-Path $K8sDir "base\jobs\db-migrate-job.yaml") } "Failed to create db-migrate job"
    Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-migrate --timeout=240s } "db-migrate job failed"
    Write-Host ">>> Prisma migrations applied cleanly on K8s!" -ForegroundColor Green
  }

  "seed" {
    Write-Host ">>> Seeding demo data into K8s postgres-0 via temporary port-forward (5434 -> 5432)..." -ForegroundColor Cyan
    $pgUserB64 = kubectl -n $Namespace get secret logix-secrets -o jsonpath="{.data.POSTGRES_USER}"
    $pgPassB64 = kubectl -n $Namespace get secret logix-secrets -o jsonpath="{.data.POSTGRES_PASSWORD}"
    $env:PGUSER = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($pgUserB64))
    $env:PGPASSWORD = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($pgPassB64))
    $env:PGHOST = "localhost"
    $env:PGPORT = "5434"
    $env:PGSSLMODE = "disable"

    $pf = Start-Process -FilePath "kubectl" -ArgumentList "-n", $Namespace, "port-forward", "svc/postgres", "5434:5432" -PassThru -WindowStyle Hidden
    Push-Location $RepoRoot
    try {
      Start-Sleep -Seconds 3
      Invoke-Checked { node scripts/seed-demo-all.mjs } "Failed to seed demo data on K8s"
      Write-Host ">>> Demo data seeded cleanly on K8s!" -ForegroundColor Green
    } finally {
      Pop-Location
      if ($pf -and -not $pf.HasExited) { Stop-Process -Id $pf.Id -Force }
    }
  }

  "stop" {
    Write-Host ">>> Scaling down all LogiX workloads (preserving PVC data)..." -ForegroundColor Yellow
    kubectl -n $Namespace delete -f (Join-Path $OverlayDir "hpa-scaleout.yaml") --ignore-not-found | Out-Null
    kubectl -n $Namespace scale deploy --all --replicas=0
    kubectl -n $Namespace scale sts --all --replicas=0
    Write-Host ">>> All LogiX K8s pods stopped." -ForegroundColor Green
  }

  "start" {
    Write-Host ">>> Starting all LogiX K8s workloads (1 replica)..." -ForegroundColor Cyan
    kubectl -n $Namespace scale sts --all --replicas=1
    Wait-InfraReady
    kubectl -n $Namespace scale deploy --all --replicas=1
    Write-Host ">>> Waiting for all deployments to become available..." -ForegroundColor Cyan
    kubectl -n $Namespace wait --for=condition=available deploy --all --timeout=240s
    kubectl -n $Namespace get pods
  }

  "status" {
    Write-Host "=== Pods ($Namespace) ===" -ForegroundColor Cyan
    kubectl -n $Namespace get pods
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    Write-Host "`n=== Resource Usage (kubectl top) ===" -ForegroundColor Cyan
    kubectl top pods -n $Namespace
    Write-Host "`n=== HPA ===" -ForegroundColor Cyan
    kubectl -n $Namespace get hpa
    $ErrorActionPreference = $prevEap
  }

  "hpa-on" {
    Invoke-Checked { kubectl apply -f (Join-Path $OverlayDir "hpa-scaleout.yaml") } "Failed to apply HPA"
    kubectl -n $Namespace get hpa
  }

  "hpa-off" {
    kubectl -n $Namespace delete -f (Join-Path $OverlayDir "hpa-scaleout.yaml") --ignore-not-found
    kubectl -n $Namespace get hpa
  }

  "monitoring-on" {
    $monDir = Join-Path $RepoRoot "infrastructure\monitoring"
    Write-Host ">>> Applying Prometheus + Loki + Promtail + Blackbox + kube-state-metrics + Grafana to namespace $Namespace..." -ForegroundColor Cyan
    $secretFile = Join-Path $OverlayDir "secret.local.yaml"
    if (Test-Path $secretFile) {
      Invoke-Checked { kubectl apply -f $secretFile } "Failed to apply secret.local.yaml"
    }
    Invoke-Checked { kubectl apply -k $monDir } "Failed to deploy monitoring stack"
    kubectl -n $Namespace rollout status deployment/prometheus --timeout=120s
    kubectl -n $Namespace rollout status statefulset/loki --timeout=180s
    Invoke-Checked { kubectl -n $Namespace rollout restart daemonset/promtail } "Failed to restart promtail"
    kubectl -n $Namespace rollout status daemonset/promtail --timeout=120s
    Invoke-Checked { kubectl -n $Namespace rollout restart deployment/grafana } "Failed to restart grafana"
    kubectl -n $Namespace rollout status deployment/grafana --timeout=120s
    kubectl -n $Namespace rollout status deployment/blackbox-exporter --timeout=120s
    kubectl -n $Namespace rollout status deployment/kube-state-metrics --timeout=120s
    Write-Host ">>> Monitoring stack ready! Grafana: http://localhost:3030 | Prometheus: http://localhost:9090" -ForegroundColor Green
  }

  "monitoring-off" {
    $monDir = Join-Path $RepoRoot "infrastructure\monitoring"
    Write-Host ">>> Removing monitoring stack from namespace $Namespace..." -ForegroundColor Yellow
    kubectl delete -k $monDir --ignore-not-found
    Write-Host ">>> Monitoring stack removed." -ForegroundColor Green
  }
}
