# LogiX Azure AKS — Operations & Deployment Runbook

Tài liệu hướng dẫn triển khai, vận hành và xử lý sự cố toàn bộ hệ thống **LogiX** trên **Azure Kubernetes Service (AKS)** kết hợp **Azure Database for PostgreSQL Flexible Server** (11 isolated databases), **GitHub Container Registry (GHCR)** và **Custom Domain + HTTPS (Let's Encrypt)**.

> **Phạm vi**: 14 workloads ứng dụng (1 Next.js Frontend + 9 NestJS + 3 FastAPI AI + Redis + Kafka KRaft), cộng thêm stack Monitoring tùy chọn (Prometheus, Grafana, Loki, Promtail, Blackbox Exporter, kube-state-metrics).

## Mục Lục

1. [Kiến Trúc Triển Khai & Luồng Request](#1-kiến-trúc-triển-khai--luồng-request)
2. [Thông Số Hạ Tầng, Ngân Sách Kết Nối & Giới Hạn Scale](#2-thông-số-hạ-tầng-ngân-sách-kết-nối--giới-hạn-scale)
3. [Phân Quyền & Onboarding Cho Thành Viên (Teammate Quickstart)](#3-phân-quyền--onboarding-cho-thành-viên-teammate-quickstart)
4. [Yêu Cầu Tiên Quyết (Azure Portal & Windows CLI)](#4-yêu-cầu-tiên-quyết-azure-portal--windows-cli)
5. [Quy Trình Triển Khai Từ Đầu (5 Bước Chuẩn)](#5-quy-trình-triển-khai-từ-đầu-5-bước-chuẩn)
6. [Checklist Xác Minh Sau Triển Khai](#6-checklist-xác-minh-sau-triển-khai)
7. [Vận Hành Hằng Ngày & FinOps](#7-vận-hành-hằng-ngày--finops)
8. [Xử Lý Sự Cố Thường Gặp (Troubleshooting Playbook)](#8-xử-lý-sự-cố-thường-gặp-troubleshooting-playbook)
9. [Dọn Sạch Tài Nguyên (Teardown)](#9-dọn-sạch-tài-nguyên-teardown)

---

## 1. Kiến Trúc Triển Khai & Luồng Request

```mermaid
flowchart TB
    User["End Users / Clients"] -->|"HTTPS 443 (Custom Domain)"| PIP["Azure Public IP + Standard LB"]

    subgraph VNet["Azure Virtual Network (southeastasia)"]
        subgraph AKS["AKS Free Tier | 1x Standard_B4ms (4 vCPU, 16 GiB RAM)"]
            ING["ingress-nginx + cert-manager (Let's Encrypt TLS)"]
            FE["logix-frontend :3009 (Recreate + Disk 1Gi)"]
            GW["api-gateway :3000 (trust proxy + CORS + WS/SSE)"]
            NODE["8 NestJS Services (identity, order, master-data,\ninventory, fulfillment, transport, notification, audit)"]
            PY["3 FastAPI AI Services\n(agent, forecast, route-optimizer)"]
            INFRA["Redis (2Gi Disk) + Kafka KRaft (8Gi Disk)"]
            MON["Monitoring Stack (ClusterIP - Optional)\nPrometheus + Grafana + Loki + Promtail + Blackbox + KSM"]

            ING -->|"/api/v1 & /ws/notifications"| GW
            ING -->|"/"| FE
            FE -->|"ClusterIP: /api/v1/agent"| GW
            GW --> NODE
            GW --> PY
            NODE --> INFRA
            PY --> INFRA
            MON -.->|"scrape /metrics & probe"| GW
            MON -.->|"probe /api/health"| FE
        end

        PG[("Azure PostgreSQL Flexible Server\nPG17 B_Standard_B1ms (32 GiB SSD)\n11 DBs | TLS :5432 | max_connections=100")]
    end

    NODE -->|"TLS :5432 (DB_POOL_MAX=3)"| PG
    PY -->|"TLS :5432 (pool=2+1)"| PG
    GHCR["GitHub Container Registry (ghcr.io)\nPublic Images"] -.->|"docker pull"| AKS
```

### Cấu trúc thư mục liên quan

| Đường dẫn | Vai trò |
| :--- | :--- |
| [`infrastructure/terraform/`](../terraform/) | Minimal Terraform IaC quản lý 3 tài nguyên Azure nền (RG, AKS, PostgreSQL). |
| [`infrastructure/k8s/base/`](base/) | Manifest K8s dùng chung cho cả Local (`k3d`) và AKS (gồm `frontend/`). |
| [`infrastructure/k8s/overlays/aks/`](overlays/aks/) | Production overlay cho AKS (GHCR, SSL, pool limits, Ingress TLS, security hardening, `db-init`, `hpa`). |
| [`infrastructure/k8s/overlays/aks-monitoring/`](overlays/aks-monitoring/) | Overlay Monitoring cho AKS (`ClusterIP` nội bộ, Loki `managed-csi` 4Gi, probe `logix-frontend`). |
| [`infrastructure/k8s/scripts/aks.ps1`](scripts/aks.ps1) | Script điều khiển thống nhất (`provision`, `bootstrap`, `deploy`, `stop`, `start`, `status`). |

---

## 2. Thông Số Hạ Tầng, Ngân Sách Kết Nối & Giới Hạn Scale

| Thành phần | Cấu hình AKS | Ghi chú vận hành |
| :--- | :--- | :--- |
| **AKS Control Plane** | Free Tier (`sku_tier = "Free"`) | \$0/tháng — tối ưu chi phí cho staging/small-scale prod (nâng lên Standard Tier khi cần SLA 99.95%). |
| **AKS Worker Node** | `1x Standard_B4ms` (4 vCPU, 16 GiB RAM) | Đủ headroom cho 16+ container (~5–6 GiB RAM thực dùng) và rolling update. |
| **Azure PostgreSQL** | `B_Standard_B1ms` (1 vCPU, 2 GiB RAM, 32 GiB SSD, PG17) | Burstable entry tier, bật TLS bắt buộc (`sslmode=require`); nâng lên `B_Standard_B2ms` / `GP_Standard_D2ds_v4` khi chịu tải ghi liên tục. |
| **Container Registry** | `ghcr.io` (Public packages) | Miễn phí \$0, không cần `imagePullSecret`. |
| **Storage Class** | `managed-csi` (Azure Disk, `ReadWriteOnce`) | Kafka `8Gi`, Redis `2Gi`, Frontend SQLite `1Gi`, Loki `4Gi`. |
| **Pod Security** | `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `drop: ["ALL"]` | Tắt `automountServiceAccountToken` cho toàn bộ 13 app Deployments. |

### Ngân sách kết nối PostgreSQL (`max_connections = 100`)

| Nhóm service | Cấu hình pool | Trạng thái thường (1 replica) | Khi bật `-Hpa` (max replicas) |
| :--- | :--- | :---: | :---: |
| 8 NestJS services | `DB_POOL_MAX = 3` | `8 × 3 = 24` | `24 + (7 × 3) = 45` |
| 3 FastAPI (SQLAlchemy) | `DB_POOL_SIZE = 2`, `DB_MAX_OVERFLOW = 1` | `3 × 3 = 9` | `9` |
| `agent-service` (checkpointer + store) | `2 + 2` | `4` | `4` |
| **Tổng tối đa** | | **37 / 100 conns** | **58 / 100 conns** |

### Giới hạn scale đã biết (cố ý giữ `replicas: 1`)

- **`logix-frontend`**: CopilotKit lưu thread replay bằng SQLite trên Azure Disk `ReadWriteOnce` (`/app/.data/threads.db`) → bắt buộc `replicas: 1` và `strategy: Recreate` để tránh deadlock mount disk.
- **`notification-service`**: Chưa gắn `@socket.io/redis-adapter` → giữ `replicas: 1` để mọi kết nối WebSocket nhận đủ event.
- **Load test cường độ cao**: Vì `B_Standard_B1ms` chỉ có 1 vCPU, khi cần chạy benchmark/load test kéo dài hãy nâng tạm `postgres_sku_name = "B_Standard_B2ms"` trong `terraform.tfvars` rồi hạ lại sau khi xong.

---

## 3. Phân Quyền & Onboarding Cho Thành Viên (Teammate Quickstart)

### Phân vai rõ ràng

| Vai trò | Việc cần làm |
| :--- | :--- |
| **Infra Owner** *(1 người duy nhất)* | Chạy **Terraform** (tạo RG, AKS, PG), chạy `bootstrap` (Helm ingress + cert-manager), trỏ DNS, giữ bản gốc `secret.azure.yaml` và chia sẻ an toàn ngoài Git (password manager / chat nội bộ mã hóa). |
| **Teammate** *(Dev / QA / Presenter)* | Cài `az` + `kubectl`, đăng nhập Azure Subscription chung, lấy kubeconfig để xem log, kiểm tra trạng thái, tắt/bật cụm, hoặc rollout ảnh mới sau khi GitHub Actions build xong. |

> [!WARNING]
> **Tuyệt đối không chạy `terraform apply` từ máy teammate khác** khi dự án vẫn đang dùng local `terraform.tfstate`. Nếu nhiều người cùng quản lý hạ tầng Azure, hãy bật `backend "azurerm"` trong [`infrastructure/terraform/versions.tf`](../terraform/versions.tf) để dùng chung remote state trên Azure Storage Account.

### Các bước onboarding nhanh cho Teammate (5 phút)

```powershell
# 1. Cài CLI tối thiểu (nếu chưa có)
winget install -e --id Microsoft.AzureCLI
winget install -e --id Kubernetes.kubectl

# 2. Đăng nhập Azure & kiểm tra quyền truy cập subscription
az login
az account show

# 3. Kết nối kubectl vào cụm AKS
az aks get-credentials --resource-group rg-logix-prod --name aks-logix --overwrite-existing

# 4. Kiểm tra trạng thái toàn hệ thống
cd d:\DoAnTN\LogiX-Backend\infrastructure\k8s\scripts
.\aks.ps1 -Action status
```

**Lưu ý bảo mật cho team**:
- Không bao giờ commit `secret.azure.yaml`, `terraform.tfvars`, hoặc `*.tfstate` lên Git (đã có `.gitignore` bảo vệ).
- Khi cần cập nhật **1 service** sau khi merge code lên `main` và GitHub Actions đã push xong ảnh `:latest`:
  ```powershell
  kubectl -n logix rollout restart deployment/<ten-service>
  kubectl -n logix rollout status deployment/<ten-service> --timeout=180s
  ```

---

## 4. Yêu Cầu Tiên Quyết (Azure Portal & Windows CLI)

### 4.1. Checklist trên Azure Portal (làm 1 lần duy nhất)

1. **Subscription & RBAC**: Xác nhận Azure Subscription đang `Active` và tài khoản triển khai có quyền `Owner` (hoặc `Contributor` + `User Access Administrator`).
2. **Budget Alert**: Vào **Cost Management + Billing → Budgets**, thiết lập ngưỡng cảnh báo email theo ngân sách vận hành của team (ví dụ 25%, 50%, 75% hạn mức tháng).
3. **Resource Providers**: Vào **Subscriptions → `<subscription>` → Resource providers**, đảm bảo trạng thái **`Registered`** cho:
   - `Microsoft.ContainerService` *(AKS)*
   - `Microsoft.DBforPostgreSQL` *(PostgreSQL Flexible Server)*
4. **Quota VM**: Vào **Subscriptions → Usage + quotas**, lọc region `southeastasia` + `BS Family vCPUs` → cần ≥ **4 vCPUs** trống cho `Standard_B4ms`. *(Nếu hết quota, đổi region sang `eastasia` hoặc `koreacentral`.)*

### 4.2. Cài đặt CLI trên máy Windows

```powershell
winget install -e --id Microsoft.AzureCLI
winget install -e --id Helm.Helm
winget install -e --id Kubernetes.kubectl
# Cần nếu triển khai theo Phương án B (Terraform IaC — khuyên dùng):
winget install -e --id Hashicorp.Terraform

# Mở terminal mới để nạp PATH, sau đó đăng nhập Azure:
az login
```

---

## 5. Quy Trình Triển Khai Từ Đầu (5 Bước Chuẩn)

### Bước 1 — Build & Push 14 Images lên GHCR

1. **`LogiX-Backend`** (nhánh `main`):
   - Khi push `.github/workflows/build-push-ghcr.yml` (hoặc sửa code app) lên `main`, GitHub Actions tự động build & push **13 ảnh** (`logix-tools` + 9 NestJS + 3 FastAPI) lên `ghcr.io/khailearntodev/logix-*`.
   - Có thể chạy lại từng nhóm qua tab **Actions → Build and Push Backend Images (GHCR) → Run workflow** (`target`: `all | tools | node | python`).
2. **`LogiX-Frontend`**:
   - Merge nhánh tính năng (ví dụ `feat/agent`) vào `main` và push để workflow tự build & push `ghcr.io/yuhel187/logix-frontend:latest` (đã cấu hình same-origin `NEXT_PUBLIC_API_URL=/api/v1`, `NEXT_PUBLIC_WS_URL=`).
3. **Chuyển package sang Public (làm 1 lần duy nhất sau lần push đầu)**:
   - Trên GitHub → vào **Packages** của từng repo → chọn từng image → **Package settings → Change visibility → Public**.
   - Nếu workflow báo lỗi `403 permission denied`: vào **Repo Settings → Actions → General → Workflow permissions** → chọn **Read and write permissions**.

> [!IMPORTANT]
> Docker image chỉ chứa mã nguồn đã build — **tuyệt đối không** nhúng mật khẩu hay API key vào image. Mọi thông tin nhạy cảm đều được cấp lúc runtime qua Kubernetes Secret (`logix-secrets`).

---

### Bước 2 — Khởi tạo hạ tầng Azure & cài Ingress / cert-manager

Chọn **1 trong 2 phương án** bên dưới:

#### Phương án B — Minimal Terraform IaC *(Khuyên dùng)*

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\terraform
Copy-Item terraform.tfvars.example terraform.tfvars
# Mở terraform.tfvars:
# - Đặt postgres_admin_password mạnh
# - Đổi postgres_server_name nếu tên mặc định đã bị người khác dùng trên Azure

terraform init
terraform validate
terraform plan
terraform apply

# Cài ingress-nginx + cert-manager (tự động đọc output từ Terraform state)
cd ..\k8s\scripts
.\aks.ps1 -Action bootstrap
```

#### Phương án A — Không dùng Terraform (chạy thẳng `az CLI`)

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\k8s\scripts
.\aks.ps1 -Action provision -PgAdminPassword "<MatKhauManh>"
```

> Cả 2 phương án đều kết thúc bằng việc in ra **`Ingress Public IP`** (ví dụ `20.24.xx.xx`). Ghi lại IP này cho Bước 3.

---

### Bước 3 — Cấu hình DNS cho Custom Domain

Tại nhà cung cấp tên miền (Cloudflare, Namecheap, PA Việt Nam...):

1. Tạo bản ghi **`A`**:
   - **Host / Name**: subdomain bạn chọn (ví dụ `app` cho `app.logix.vn`, hoặc `@` cho domain gốc).
   - **Value / Points to**: `Ingress Public IP` vừa lấy ở Bước 2.
   - **TTL**: `300` (5 phút) để cập nhật nhanh.
   - *(Nếu dùng Cloudflare: để **DNS only / đám mây xám** khi mới cấp chứng chỉ Let's Encrypt lần đầu.)*
2. Kiểm tra DNS đã phân giải đúng:
   ```powershell
   Resolve-DnsName app.logix.vn -Type A
   ```

---

### Bước 4 — Tạo Kubernetes Secret (`secret.azure.yaml`)

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\k8s\overlays\aks
Copy-Item secret.aks.example.yaml secret.azure.yaml
```

Mở `secret.azure.yaml` và thay **toàn bộ** giá trị `change-me-*`:
- `POSTGRES_USER` & `POSTGRES_PASSWORD`: khớp đúng với `terraform.tfvars` (hoặc mật khẩu bạn truyền cho `provision`).
- `JWT_SECRET`, `INTERNAL_SERVICE_JWT_SECRET`, `TRIP_CANCEL_PREVIEW_SECRET`: sinh ngẫu nhiên 32+ ký tự bằng PowerShell:
  ```powershell
  [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
  ```
- `GEMINI_API_KEY`: API key Gemini hợp lệ (bắt buộc cho `agent-service`).
- `GRAFANA_ADMIN_PASSWORD`: mật khẩu đăng nhập Grafana (tối thiểu 12 ký tự).
- `SMTP_*`, `MAIL_FROM_ADDRESS`, `CLOUDINARY_*`: điền nếu dùng tính năng gửi mail và upload ảnh POD.

> `aks.ps1 -Action deploy` sẽ tự động **chặn deploy** nếu còn sót bất kỳ chuỗi `change-me-` nào trong `secret.azure.yaml`.

---

### Bước 5 — Deploy toàn bộ hệ thống lên AKS

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\k8s\scripts

# (1) Dry-run kiểm tra offline (không chạm vào cluster)
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -DryRun

# (2) Lần đầu cấp TLS nên test bằng Let's Encrypt Staging để tránh dính rate-limit:
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -UseStagingIssuer -Seed -Monitoring

# (3) Khi certificate staging đã Ready=True, deploy chính thức với Let's Encrypt Production:
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -Monitoring
```

**Các cờ tùy chọn của `aks.ps1 -Action deploy`**:

| Cờ | Tác dụng |
| :--- | :--- |
| `-ImageTag <tag>` | Ghim phiên bản ảnh cụ thể (mặc định `latest`, có thể truyền `sha-<7chars>` để rollback). |
| `-Seed` | Chạy Job `db-seed` nạp dữ liệu mẫu sau khi migration hoàn tất. |
| `-Monitoring` | Triển khai stack Prometheus + Grafana + Loki + Promtail (`ClusterIP` nội bộ). |
| `-Hpa` | Bật HorizontalPodAutoscaler cho `api-gateway`, `order`, `inventory`, `fulfillment`. |
| `-UseStagingIssuer` | Dùng `letsencrypt-staging` để test cấu hình DNS/TLS an toàn. |
| `-DryRun` | Chỉ render & kiểm tra placeholder, không áp dụng lên cluster. |

---

## 6. Checklist Xác Minh Sau Triển Khai

| Hạng mục | Cách kiểm tra | Kết quả mong đợi |
| :--- | :--- | :--- |
| **Init Jobs** | `kubectl -n logix get jobs` | `db-init`, `db-migrate`, `kafka-init` đều `COMPLETIONS: 1/1`. |
| **Pods** | `kubectl -n logix get pods` | Toàn bộ 13 app Deployments + `redis-0` + `kafka-0` ở trạng thái `Running` & `Ready`. |
| **TLS Certificate** | `kubectl -n logix get certificate` | `logix-tls-cert` có `READY: True`. |
| **HTTPS Frontend** | Mở `https://<domain>/api/health` | HTTP `200`, `{"status":"ok","service":"logix-frontend"}`, ổ khóa xanh. |
| **Auth & Cookie** | Đăng nhập trên web → nhấn **F5** | Giữ nguyên phiên đăng nhập (`refreshToken` cookie `HttpOnly; Secure`). |
| **Realtime WS** | DevTools → Network → WS | `wss://<domain>/ws/notifications` kết nối `101 Switching Protocols`. |
| **AI Copilot SSE** | Gửi 1 câu hỏi trong Copilot Chat | Stream trả lời mượt qua `/api/copilotkit`; restart `logix-frontend` vẫn còn lịch sử. |
| **Grafana & Loki** | `kubectl -n logix port-forward svc/grafana 3030:3030` | Mở `http://localhost:3030` thấy metrics đủ 9 NestJS + 3 FastAPI + Frontend và log trên Loki. |

---

## 7. Vận Hành Hằng Ngày & FinOps

### Tắt / Bật cụm ngoài giờ (tối ưu chi phí Staging / Non-24/7)

```powershell
cd d:\DoAnTN\LogiX-Backend\infrastructure\k8s\scripts

# Dừng AKS ngoài giờ làm việc (ngừng tính phí compute VM; giữ nguyên disk, Public IP, TLS cert & DB)
.\aks.ps1 -Action stop

# Khởi động lại cụm (~3 phút sẵn sàng, không cần cập nhật DNS)
.\aks.ps1 -Action start

# Kiểm tra trạng thái AKS + PostgreSQL + Pods
.\aks.ps1 -Action status
```

*(Mặc định giữ PostgreSQL `B_Standard_B1ms` chạy để rút ngắn cold-start (~3 phút). Thêm `-IncludePostgres` nếu muốn dừng/bật đồng thời cả DB server.)*

### Ước tính chi phí hạ tầng (Azure Retail tham khảo)

| Tài nguyên | Chạy 24/7 | Vận hành ngoài giờ với `aks.ps1 stop/start` (~3–4h/ngày) |
| :--- | :---: | :---: |
| AKS Control Plane (`--tier free`) | \$0 | **\$0** |
| Worker Node (`Standard_B4ms`) | ~\$120/tháng | **~\$15–22/tháng** |
| Azure PostgreSQL (`B_Standard_B1ms`, 32 GiB) | ~\$12–15/tháng *(hoặc \$0 nếu có free allowance)* | **~\$12–15/tháng** *(hoặc \$0 nếu có free allowance)* |
| GHCR (Public) + Let's Encrypt | \$0 | **\$0** |
| Disk PVCs + 1 Standard Public IP | ~\$5–7/tháng | **~\$5–7/tháng** |
| **Tổng ước tính** | **~\$137–142/tháng** | **~\$20–44/tháng** |

### Thao tác vận hành thường dùng

```powershell
# Xem log trực tiếp 1 service
kubectl -n logix logs -f deployment/api-gateway
kubectl -n logix logs -f deployment/agent-service

# Rollout lại sau khi push code mới (tag :latest)
kubectl -n logix rollout restart deployment/order-service

# Rollback về ảnh theo commit SHA cụ thể
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -ImageTag sha-<7chars>

# Chạy lại seed dữ liệu mẫu thủ công
.\aks.ps1 -Action deploy -Domain app.logix.vn -AcmeEmail you@example.com -Seed

# Truy cập nội bộ Prometheus / Grafana
kubectl -n logix port-forward svc/grafana 3030:3030
kubectl -n logix port-forward svc/prometheus 9090:9090
```

---

## 8. Xử Lý Sự Cố Thường Gặp (Troubleshooting Playbook)

| Triệu chứng | Nguyên nhân phổ biến | Lệnh kiểm tra / Cách khắc phục |
| :--- | :--- | :--- |
| Pod kẹt **`ImagePullBackOff`** | Package trên GHCR vẫn đang ở chế độ **Private** hoặc sai tag. | `kubectl -n logix describe pod <pod>` → vào GitHub Packages đổi Visibility sang **Public**, kiểm tra `-ImageTag`. |
| **`logix-tls-cert`** kẹt `READY: False` | DNS `A` chưa trỏ đúng IP, hoặc bật proxy Cloudflare (mây cam), hoặc dính rate-limit. | `kubectl -n logix describe certificate logix-tls-cert` và `kubectl -n logix get challenges` → tắt proxy Cloudflare, xác nhận `Resolve-DnsName`, test trước với `-UseStagingIssuer`. |
| Job **`db-init` / `db-migrate`** lỗi kết nối | Sai mật khẩu trong `secret.azure.yaml` hoặc thiếu firewall `AllowAzureServices` (`0.0.0.0`). | `kubectl -n logix logs job/db-init` → kiểm tra lại `POSTGRES_PASSWORD` và rule `AllowAzureServices` trên Azure Portal. |
| **`logix-frontend`** kẹt `Multi-Attach error` | Đĩa RWO `managed-csi` bị giữ bởi pod cũ (nếu sửa tay sang `RollingUpdate`). | Đảm bảo giữ nguyên `strategy.type: Recreate` và `replicas: 1` trong [`logix-frontend.yaml`](base/frontend/logix-frontend.yaml). |
| Lỗi **`429 Too Many Requests`** | Thiếu header proxy hoặc `THROTTLE_LIMIT` quá thấp khi test đông người. | Xác nhận `api-gateway` đang chạy `NODE_ENV=production` (đã tự bật `trust proxy = 1`) và kiểm tra `THROTTLE_LIMIT` trong `logix-common-config`. |
| Lỗi **Quota `Standard_B4ms`** lúc tạo AKS | Region `southeastasia` tạm hết quota `BS Family vCPUs`. | Đổi `location = "eastasia"` hoặc `"koreacentral"` trong `terraform.tfvars` (hoặc `-Location eastasia`). |
| Muốn chạy **Load Test nặng** mà DB CPU 100% | `B_Standard_B1ms` chỉ có 1 vCPU. | Nâng tạm `postgres_sku_name = "B_Standard_B2ms"` trong `terraform.tfvars` → `terraform apply` → xong hạ lại `B_Standard_B1ms`. |

---

## 9. Dọn Sạch Tài Nguyên (Teardown)

Dùng khi decommissioning hoặc thu hồi toàn bộ môi trường (ví dụ sau khi kết thúc môi trường staging/ephemeral) để ngừng toàn bộ chi phí hạ tầng, bao gồm Disk PVCs và Public IP.

- **Nếu khởi tạo bằng Phương án B (Terraform)**:
  ```powershell
  cd d:\DoAnTN\LogiX-Backend\infrastructure\terraform
  terraform destroy
  ```
- **Nếu khởi tạo bằng Phương án A (`az CLI`)**:
  ```powershell
  az group delete --name rg-logix-prod --yes --no-wait
  ```
