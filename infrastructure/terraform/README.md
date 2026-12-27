# LogiX Minimal Terraform IaC (Azure Foundation)

Khai báo gọn nhẹ đúng **3 tài nguyên Azure nền** cho LogiX (Resource Group, AKS Free Tier `Standard_B4ms`, và Azure Database for PostgreSQL Flexible Server `Standard_B1ms` PG17 với `max_connections=100`).

Các thành phần Kubernetes, Helm (`ingress-nginx`, `cert-manager`) và tắt/bật FinOps vẫn được quản lý sạch sẽ bởi `../k8s/overlays/aks/` và `../k8s/scripts/aks.ps1` (tránh drift state khi `az aks stop/start`).

## Quickstart

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\terraform
Copy-Item terraform.tfvars.example terraform.tfvars
# Sửa postgres_admin_password & postgres_server_name (unique trên toàn Azure)

terraform init
terraform plan
terraform apply

# Cài ingress-nginx + cert-manager (aks.ps1 tự đọc terraform output)
cd ..\k8s\scripts
.\aks.ps1 -Action bootstrap

# Deploy toàn bộ ứng dụng + seed + monitoring
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -Seed -Monitoring
```

## Tắt/bật hằng ngày (không cần chạy Terraform)

```powershell
..\k8s\scripts\aks.ps1 -Action stop
..\k8s\scripts\aks.ps1 -Action start
```

## Dọn sạch toàn bộ tài nguyên

```powershell
terraform destroy
```
