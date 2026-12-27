<#
.SYNOPSIS
  Unified lifecycle script for deploying and operating LogiX on Azure AKS.

.DESCRIPTION
  Supports both Option A (no Terraform: `provision` -> `deploy`) and Option B
  (with minimal Terraform: `terraform apply` -> `bootstrap` -> `deploy`).
  Provides fast FinOps power controls (`stop` / `start` / `status`).

.EXAMPLE
  .\aks.ps1 -Action provision -PgAdminPassword "StrongPassword!123"
  .\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail ops@logix.vn -Seed -Monitoring
  .\aks.ps1 -Action stop
  .\aks.ps1 -Action start
  .\aks.ps1 -Action status
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("provision", "bootstrap", "deploy", "stop", "start", "status")]
  [string]$Action,

  [string]$ResourceGroup = "rg-logix-prod",
  [string]$Location = "southeastasia",
  [string]$AksName = "aks-logix",
  [string]$NodeVmSize = "Standard_B4ms",
  [string]$PgServerName = "pg-logix-student",
  [string]$PgAdminUser = "logixadmin",
  [string]$PgAdminPassword = "",

  [string]$Domain = "logix.example.com",
  [string]$AcmeEmail = "admin@example.com",
  [string]$PgHost = "",
  [string]$ImageTag = "latest",

  [switch]$Seed,
  [switch]$Monitoring,
  [switch]$Hpa,
  [switch]$UseStagingIssuer,
  [switch]$IncludePostgres,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Namespace = "logix"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$K8sDir = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$InfraDir = (Resolve-Path (Join-Path $K8sDir "..")).Path
$AksOverlayDir = Join-Path $K8sDir "overlays\aks"
$MonitoringOverlayDir = Join-Path $K8sDir "overlays\aks-monitoring"
$TerraformDir = Join-Path $InfraDir "terraform"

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

function Import-TerraformOutputs([hashtable]$CallerBoundParameters) {
  $stateFile = Join-Path $TerraformDir "terraform.tfstate"
  if (-not (Test-Path $stateFile)) { return }
  if (-not (Get-Command "terraform" -ErrorAction SilentlyContinue)) { return }

  try {
    $raw = terraform "-chdir=$TerraformDir" output -json 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) { return }
    $outputs = $raw | ConvertFrom-Json

    if (-not $CallerBoundParameters.ContainsKey("ResourceGroup") -and $outputs.PSObject.Properties["resource_group_name"]) {
      $script:ResourceGroup = [string]$outputs.resource_group_name.value
    }
    if (-not $CallerBoundParameters.ContainsKey("AksName") -and $outputs.PSObject.Properties["aks_cluster_name"]) {
      $script:AksName = [string]$outputs.aks_cluster_name.value
    }
    if (-not $CallerBoundParameters.ContainsKey("PgServerName") -and $outputs.PSObject.Properties["postgres_server_name"]) {
      $script:PgServerName = [string]$outputs.postgres_server_name.value
    }
    if (-not $CallerBoundParameters.ContainsKey("PgHost") -and $outputs.PSObject.Properties["postgres_fqdn"]) {
      $script:PgHost = [string]$outputs.postgres_fqdn.value
    }
    Write-Host ">>> Loaded Azure coordinates from Terraform state (RG=$script:ResourceGroup, AKS=$script:AksName, PG=$script:PgHost)" -ForegroundColor DarkCyan
  } catch {
    Write-Host ">>> Warning: could not read terraform outputs; using explicit/default parameters." -ForegroundColor Yellow
  }
}

function Get-EffectivePgHost {
  if (-not [string]::IsNullOrWhiteSpace($PgHost)) {
    return $PgHost
  }
  return "$PgServerName.postgres.database.azure.com"
}

function Assert-AzureLogin {
  Assert-Command "az"
  az account show --only-show-errors | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Not logged in to Azure CLI. Run 'az login' and retry."
  }
}

function Assert-AksKubeContext {
  $ctx = (kubectl config current-context 2>$null)
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($ctx)) {
    throw "No active kubectl context. Run 'az aks get-credentials -g $ResourceGroup -n $AksName' first."
  }
  $ctx = $ctx.Trim()
  if ($ctx -match "^(k3d-|docker-desktop|minikube)") {
    throw "Safety guard: active kubectl context '$ctx' looks like a local cluster, not AKS. Aborting."
  }
  Write-Host ">>> Using kubectl context: $ctx" -ForegroundColor DarkCyan
}

function Apply-RenderedYaml([string]$YamlContent, [string]$Label) {
  $tempFile = Join-Path ([System.IO.Path]::GetTempPath()) ("logix-aks-" + [guid]::NewGuid().ToString("N") + ".yaml")
  try {
    [System.IO.File]::WriteAllText($tempFile, $YamlContent, (New-Object System.Text.UTF8Encoding($false)))
    Invoke-Checked { kubectl apply -f $tempFile } "Failed to apply $Label"
  } finally {
    if (Test-Path $tempFile) { Remove-Item -Force $tempFile }
  }
}

function Replace-AksPlaceholders([string]$YamlContent, [string]$ResolvedPgHost) {
  $result = $YamlContent
  $result = $result.Replace("logix.example.com", $Domain)
  $result = $result.Replace("admin@example.com", $AcmeEmail)
  $result = $result.Replace("pg-logix-student.postgres.database.azure.com", $ResolvedPgHost)

  if ($ImageTag -ne "latest") {
    $result = [regex]::Replace($result, "(ghcr\.io/[^\s:`"]+):latest", "`$1:$ImageTag")
  }
  if ($UseStagingIssuer) {
    $result = $result.Replace("cert-manager.io/cluster-issuer: letsencrypt-prod", "cert-manager.io/cluster-issuer: letsencrypt-staging")
    $result = $result.Replace('cert-manager.io/cluster-issuer: "letsencrypt-prod"', 'cert-manager.io/cluster-issuer: "letsencrypt-staging"')
  }
  return $result
}

function Wait-PodExists([string]$PodName) {
  for ($i = 0; $i -lt 30; $i++) {
    kubectl -n $Namespace get pod $PodName *> $null
    if ($LASTEXITCODE -eq 0) { return }
    Start-Sleep -Seconds 2
  }
  throw "Timed out waiting for pod '$PodName' to be created."
}

function Invoke-Bootstrap {
  Assert-AzureLogin
  Assert-Command "kubectl"
  Assert-Command "helm"

  Write-Host ">>> [bootstrap] Fetching AKS kubeconfig ($AksName in $ResourceGroup)..." -ForegroundColor Cyan
  Invoke-Checked {
    az aks get-credentials --resource-group $ResourceGroup --name $AksName --overwrite-existing
  } "Failed to fetch AKS credentials"
  Assert-AksKubeContext

  Write-Host ">>> [bootstrap] Installing/upgrading ingress-nginx via Helm..." -ForegroundColor Cyan
  Invoke-Checked { helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx --force-update } "Failed to add ingress-nginx Helm repo"
  Invoke-Checked { helm repo add jetstack https://charts.jetstack.io --force-update } "Failed to add jetstack Helm repo"
  Invoke-Checked { helm repo update } "Failed to update Helm repos"

  Invoke-Checked {
    helm upgrade --install ingress-nginx ingress-nginx/ingress-nginx `
      --namespace ingress-nginx --create-namespace `
      --set controller.service.annotations."service\.beta\.kubernetes\.io/azure-load-balancer-health-probe-request-path"=/healthz `
      --wait --timeout 5m
  } "Failed to install ingress-nginx"

  Write-Host ">>> [bootstrap] Installing/upgrading cert-manager via Helm..." -ForegroundColor Cyan
  Invoke-Checked {
    helm upgrade --install cert-manager jetstack/cert-manager `
      --namespace cert-manager --create-namespace `
      --set crds.enabled=true `
      --wait --timeout 5m
  } "Failed to install cert-manager"

  Write-Host ">>> [bootstrap] Waiting for ingress-nginx External IP..." -ForegroundColor Cyan
  $externalIp = ""
  for ($i = 0; $i -lt 30; $i++) {
    $externalIp = (kubectl -n ingress-nginx get svc ingress-nginx-controller -o jsonpath="{.status.loadBalancer.ingress[0].ip}" 2>$null)
    if (-not [string]::IsNullOrWhiteSpace($externalIp)) { break }
    Start-Sleep -Seconds 5
  }

  Write-Host ""
  Write-Host "=================================================================" -ForegroundColor Green
  Write-Host "Bootstrap complete!" -ForegroundColor Green
  if (-not [string]::IsNullOrWhiteSpace($externalIp)) {
    Write-Host "Ingress Public IP : $externalIp" -ForegroundColor Cyan
    Write-Host "Next step         : Point DNS A record '$Domain' -> $externalIp" -ForegroundColor Cyan
  } else {
    Write-Host "External IP pending. Check with: kubectl -n ingress-nginx get svc ingress-nginx-controller" -ForegroundColor Yellow
  }
  Write-Host "=================================================================" -ForegroundColor Green
}

function Invoke-Provision {
  Assert-AzureLogin
  Assert-Command "kubectl"
  Assert-Command "helm"

  if ([string]::IsNullOrWhiteSpace($PgAdminPassword)) {
    $secure = Read-Host -Prompt "Enter Azure PostgreSQL admin password for '$PgAdminUser'" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      $PgAdminPassword = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
  if ([string]::IsNullOrWhiteSpace($PgAdminPassword)) {
    throw "PgAdminPassword is required for provisioning."
  }

  Write-Host ">>> [1/4] Creating Resource Group '$ResourceGroup' in '$Location'..." -ForegroundColor Cyan
  Invoke-Checked {
    az group create --name $ResourceGroup --location $Location --only-show-errors | Out-Null
  } "Failed to create resource group"

  Write-Host ">>> [2/4] Creating Azure PostgreSQL Flexible Server '$PgServerName' (B1ms, PG17, 32GiB)..." -ForegroundColor Cyan
  az postgres flexible-server show --resource-group $ResourceGroup --name $PgServerName --only-show-errors *> $null
  if ($LASTEXITCODE -ne 0) {
    Invoke-Checked {
      az postgres flexible-server create `
        --resource-group $ResourceGroup `
        --name $PgServerName `
        --location $Location `
        --admin-user $PgAdminUser `
        --admin-password $PgAdminPassword `
        --sku-name Standard_B1ms `
        --tier Burstable `
        --version 17 `
        --storage-size 32 `
        --public-access 0.0.0.0 `
        --yes
    } "Failed to create Azure PostgreSQL server"
  } else {
    Write-Host "    PostgreSQL server '$PgServerName' already exists; skipping create." -ForegroundColor Yellow
  }

  Write-Host "    Setting max_connections=100 and ensuring AllowAzureServices firewall rule..." -ForegroundColor Cyan
  Invoke-Checked {
    az postgres flexible-server parameter set `
      --resource-group $ResourceGroup `
      --server-name $PgServerName `
      --name max_connections --value 100 | Out-Null
  } "Failed to set max_connections=100"

  az postgres flexible-server firewall-rule create `
    --resource-group $ResourceGroup `
    --name $PgServerName `
    --rule-name AllowAzureServices `
    --start-ip-address 0.0.0.0 `
    --end-ip-address 0.0.0.0 `
    --only-show-errors | Out-Null

  Write-Host ">>> [3/4] Creating AKS Free Tier cluster '$AksName' (1x $NodeVmSize)..." -ForegroundColor Cyan
  az aks show --resource-group $ResourceGroup --name $AksName --only-show-errors *> $null
  if ($LASTEXITCODE -ne 0) {
    Invoke-Checked {
      az aks create `
        --resource-group $ResourceGroup `
        --name $AksName `
        --location $Location `
        --tier free `
        --node-count 1 `
        --node-vm-size $NodeVmSize `
        --enable-managed-identity `
        --generate-ssh-keys
    } "Failed to create AKS cluster"
  } else {
    Write-Host "    AKS cluster '$AksName' already exists; skipping create." -ForegroundColor Yellow
  }

  Write-Host ">>> [4/4] Bootstrapping ingress-nginx and cert-manager..." -ForegroundColor Cyan
  Invoke-Bootstrap
}

function Invoke-Deploy {
  Assert-Command "kubectl"
  $resolvedPgHost = Get-EffectivePgHost

  Write-Host ">>> [deploy] Rendering AKS overlay (Domain=$Domain, PgHost=$resolvedPgHost, Tag=$ImageTag)..." -ForegroundColor Cyan
  $renderedLines = kubectl kustomize $AksOverlayDir
  if ($LASTEXITCODE -ne 0) {
    throw "kubectl kustomize failed for $AksOverlayDir"
  }
  $renderedYaml = Replace-AksPlaceholders ($renderedLines -join "`n") $resolvedPgHost

  if ($DryRun) {
    Write-Host ">>> [DryRun] Rendered AKS manifest bytes: $($renderedYaml.Length)" -ForegroundColor Green
    Write-Host ">>> [DryRun] Checks:" -ForegroundColor Green
    Write-Host "    Contains domain '$Domain' : $($renderedYaml.Contains($Domain))"
    Write-Host "    Contains email '$AcmeEmail' : $($renderedYaml.Contains($AcmeEmail))"
    Write-Host "    Contains PgHost '$resolvedPgHost' : $($renderedYaml.Contains($resolvedPgHost))"
    Write-Host "    Leftover logix.example.com : $($renderedYaml.Contains('logix.example.com'))"
    if ($Monitoring) {
      $monLines = kubectl kustomize $MonitoringOverlayDir
      if ($LASTEXITCODE -ne 0) { throw "kubectl kustomize failed for $MonitoringOverlayDir" }
      $monYaml = Replace-AksPlaceholders ($monLines -join "`n") $resolvedPgHost
      Write-Host "    Monitoring rendered bytes : $($monYaml.Length)"
      Write-Host "    Monitoring has LoadBalancer : $($monYaml.Contains('type: LoadBalancer'))"
    }
    return
  }

  Assert-AksKubeContext

  $secretFile = Join-Path $AksOverlayDir "secret.azure.yaml"
  if (-not (Test-Path $secretFile)) {
    throw "Missing '$secretFile'. Copy secret.aks.example.yaml to secret.azure.yaml and fill real values first."
  }
  $secretContent = Get-Content -Raw $secretFile
  if ($secretContent -match "change-me-") {
    throw "Refusing to deploy: '$secretFile' still contains 'change-me-' placeholder values."
  }

  Write-Host ">>> Applying namespace & secrets..." -ForegroundColor Cyan
  Invoke-Checked { kubectl apply -f (Join-Path $K8sDir "base\namespace.yaml") } "Failed to apply namespace"
  Invoke-Checked { kubectl apply -f $secretFile } "Failed to apply secret.azure.yaml"

  Write-Host ">>> Applying rendered AKS workloads..." -ForegroundColor Cyan
  Apply-RenderedYaml $renderedYaml "overlays/aks"

  Write-Host ">>> Waiting for Redis & Kafka..." -ForegroundColor Cyan
  foreach ($pod in @("redis-0", "kafka-0")) {
    Wait-PodExists $pod
    Invoke-Checked { kubectl -n $Namespace wait --for=condition=ready "pod/$pod" --timeout=240s } "Pod $pod did not become ready"
  }

  Write-Host ">>> Waiting for db-init, db-migrate, and kafka-init jobs..." -ForegroundColor Cyan
  Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-init --timeout=240s } "db-init job failed"
  Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-migrate --timeout=300s } "db-migrate job failed"
  Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/kafka-init --timeout=240s } "kafka-init job failed"

  if ($Seed) {
    Write-Host ">>> Running demo data seed job..." -ForegroundColor Cyan
    kubectl -n $Namespace delete job db-seed --ignore-not-found | Out-Null
    $seedRaw = Get-Content -Raw (Join-Path $AksOverlayDir "db-seed-job-aks.yaml")
    $seedYaml = Replace-AksPlaceholders $seedRaw $resolvedPgHost
    Apply-RenderedYaml $seedYaml "db-seed-job-aks.yaml"
    Invoke-Checked { kubectl -n $Namespace wait --for=condition=complete job/db-seed --timeout=240s } "db-seed job failed"
    kubectl -n $Namespace logs job/db-seed
  }

  if ($Monitoring) {
    Write-Host ">>> Applying AKS monitoring overlay..." -ForegroundColor Cyan
    $monLines = kubectl kustomize $MonitoringOverlayDir
    if ($LASTEXITCODE -ne 0) { throw "kubectl kustomize failed for $MonitoringOverlayDir" }
    $monYaml = Replace-AksPlaceholders ($monLines -join "`n") $resolvedPgHost
    Apply-RenderedYaml $monYaml "overlays/aks-monitoring"
  }

  if ($Hpa) {
    Write-Host ">>> Applying optional HPA manifests..." -ForegroundColor Cyan
    Invoke-Checked { kubectl apply -f (Join-Path $AksOverlayDir "hpa-aks.yaml") } "Failed to apply hpa-aks.yaml"
  }

  Write-Host ">>> Waiting for gateway and frontend rollouts..." -ForegroundColor Cyan
  Invoke-Checked { kubectl -n $Namespace rollout status deployment/api-gateway --timeout=240s } "api-gateway rollout failed"
  Invoke-Checked { kubectl -n $Namespace rollout status deployment/logix-frontend --timeout=240s } "logix-frontend rollout failed"

  Write-Host "`n>>> Pods & TLS certificate status:" -ForegroundColor Green
  kubectl -n $Namespace get pods,ingress,certificate

  Write-Host "`nSmoke test URLs:" -ForegroundColor Cyan
  Write-Host "  Frontend : https://$Domain/"
  Write-Host "  FE Health: https://$Domain/api/health"
  Write-Host "  API      : https://$Domain/api/v1"
  if ($Monitoring) {
    Write-Host "  Grafana  : kubectl -n logix port-forward svc/grafana 3030:3030"
  }
}

function Invoke-Stop {
  Assert-AzureLogin
  Write-Host ">>> Stopping AKS cluster '$AksName' (compute billing stops; disks, Public IP, and TLS cert preserved)..." -ForegroundColor Cyan
  Invoke-Checked {
    az aks stop --resource-group $ResourceGroup --name $AksName
  } "Failed to stop AKS cluster"

  if ($IncludePostgres) {
    Write-Host ">>> Stopping Azure PostgreSQL server '$PgServerName'..." -ForegroundColor Cyan
    Invoke-Checked {
      az postgres flexible-server stop --resource-group $ResourceGroup --name $PgServerName
    } "Failed to stop PostgreSQL server"
  } else {
    Write-Host ">>> Keeping free Burstable B1ms PostgreSQL '$PgServerName' running for faster next start (~3 min)." -ForegroundColor DarkGray
  }
}

function Invoke-Start {
  Assert-AzureLogin
  Assert-Command "kubectl"

  $pgState = (az postgres flexible-server show --resource-group $ResourceGroup --name $PgServerName --query "state" -o tsv 2>$null)
  if ($IncludePostgres -or $pgState -eq "Stopped") {
    Write-Host ">>> Starting Azure PostgreSQL server '$PgServerName'..." -ForegroundColor Cyan
    Invoke-Checked {
      az postgres flexible-server start --resource-group $ResourceGroup --name $PgServerName
    } "Failed to start PostgreSQL server"
  }

  Write-Host ">>> Starting AKS cluster '$AksName'..." -ForegroundColor Cyan
  Invoke-Checked {
    az aks start --resource-group $ResourceGroup --name $AksName
  } "Failed to start AKS cluster"

  Invoke-Checked {
    az aks get-credentials --resource-group $ResourceGroup --name $AksName --overwrite-existing
  } "Failed to refresh AKS credentials"

  Write-Host ">>> Waiting for api-gateway & logix-frontend..." -ForegroundColor Cyan
  kubectl -n $Namespace rollout status deployment/api-gateway --timeout=300s
  kubectl -n $Namespace rollout status deployment/logix-frontend --timeout=300s
  kubectl -n $Namespace get pods,ingress
}

function Invoke-Status {
  Assert-AzureLogin
  $aksState = (az aks show --resource-group $ResourceGroup --name $AksName --query "powerState.code" -o tsv 2>$null)
  $pgState = (az postgres flexible-server show --resource-group $ResourceGroup --name $PgServerName --query "state" -o tsv 2>$null)
  Write-Host "AKS ($AksName)         : $aksState" -ForegroundColor Cyan
  Write-Host "PostgreSQL ($PgServerName): $pgState" -ForegroundColor Cyan

  if ($aksState -eq "Running" -and (Get-Command "kubectl" -ErrorAction SilentlyContinue)) {
    az aks get-credentials --resource-group $ResourceGroup --name $AksName --overwrite-existing --only-show-errors | Out-Null
    kubectl -n $Namespace get pods,ingress,certificate
  }
}

Import-TerraformOutputs $PSBoundParameters

switch ($Action) {
  "provision" { Invoke-Provision }
  "bootstrap" { Invoke-Bootstrap }
  "deploy"    { Invoke-Deploy }
  "stop"      { Invoke-Stop }
  "start"     { Invoke-Start }
  "status"    { Invoke-Status }
}
