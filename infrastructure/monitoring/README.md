# LogiX System Monitoring & Observability (Prometheus + Loki + Grafana)

Giám sát toàn diện theo thời gian thực cho nền tảng LogiX (`NFR-OBS-001`):
- **9/9 NestJS Services (`/metrics`):** RED metrics (RPS, `p50/p95/p99` Latency, `4xx/5xx` Error Rate) tách riêng **`external`** và **`internal`** service-to-service calls, cộng Node.js runtime metrics (Event Loop Lag, Heap, In-Flight).
- **12 Microservices + 3 Infra (Blackbox Exporter):** Kiểm tra sức khỏe `UP/DOWN` cho Gateway, 3 FastAPI AI services (`/health/ready`), PostgreSQL, Redis, Kafka.
- **Kubernetes Workloads (`kube-state-metrics`):** Pod Ready count, HPA `current vs desired` replicas, Container Restarts.
- **Log tập trung (Loki + Promtail):** Tự động thu thập log từ mọi container/pod `logix` (hỗ trợ cả Kubernetes CRI và Docker Compose), chuẩn hóa nhãn `level` (`trace`/`debug`/`info`/`warn`/`error`/`fatal`) từ JSON Pino (NestJS) lẫn log text (Python/FastAPI), lưu giữ 7 ngày (`168h`).

## Sử dụng trên Docker Desktop Kubernetes (`namespace: logix`)

Từ thư mục `LogiX-Backend/`:

```powershell
# Bật cụm Monitoring (Prometheus :9090 + Loki :3100 + Promtail + Grafana :3030 + Blackbox + kube-state-metrics)
pnpm k8s:monitoring:on

# Tắt cụm Monitoring khi không cần dùng
pnpm k8s:monitoring:off
```

- **Grafana:** `http://localhost:3030` (tài khoản `admin`, mật khẩu đọc từ `GRAFANA_ADMIN_PASSWORD` trong `secret.local.yaml`).
  - Dashboard `LogiX System Observability Overview` (metrics Prometheus, nạp mặc định).
  - Dashboard `LogiX Centralized Logs` (log tập trung Loki, lọc theo `Service`, `Level`, và `Search` cho `correlationId` / `tenantId`).
- **Prometheus:** `http://localhost:9090` (xem `/targets` để kiểm tra toàn bộ scrape targets).
- **Loki:** `http://localhost:3100/ready` (chỉ lắng nghe nội bộ trong cluster K8s hoặc `127.0.0.1:3100` trên Docker Compose).

## Sử dụng trên Docker Compose (`logix-stack`)

```powershell
$env:GRAFANA_ADMIN_PASSWORD = "<your-local-password>"
docker compose -f infrastructure/monitoring/docker-compose.monitoring.yml up -d
```

## Truy vấn LogQL mẫu (Grafana Explore → datasource `Loki`)

```logql
# Tất cả log lỗi / fatal của order-service
{app="order-service", level=~"error|fatal"}

# Lần vết một request theo correlationId xuyên suốt nhiều service
{app=~".+"} | json | correlationId="<uuid>"

# Lọc log theo tenantId
{app=~".+"} | json | tenantId="<tenant-uuid>"

# Xem log của agent-service chứa từ khóa lỗi
{app="agent-service"} |~ "(?i)(error|exception|timeout)"
```
