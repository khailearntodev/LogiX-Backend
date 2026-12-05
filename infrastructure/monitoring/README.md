# LogiX System Monitoring & Observability (Prometheus + Grafana)

Giám sát toàn diện theo thời gian thực cho nền tảng LogiX (`NFR-OBS-001`):
- **9/9 NestJS Services (`/metrics`):** RED metrics (RPS, `p50/p95/p99` Latency, `4xx/5xx` Error Rate) tách riêng **`external`** và **`internal`** service-to-service calls, cộng Node.js runtime metrics (Event Loop Lag, Heap, In-Flight).
- **12 Microservices + 3 Infra (Blackbox Exporter):** Kiểm tra sức khỏe `UP/DOWN` cho Gateway, 3 FastAPI AI services (`/health/ready`), PostgreSQL, Redis, Kafka.
- **Kubernetes Workloads (`kube-state-metrics`):** Pod Ready count, HPA `current vs desired` replicas, Container Restarts.

## Sử dụng trên Docker Desktop Kubernetes (`namespace: logix`)

Từ thư mục `LogiX-Backend/`:

```powershell
# Bật cụm Monitoring (Prometheus :9090 + Grafana :3030 + Blackbox + kube-state-metrics)
pnpm k8s:monitoring:on

# Tắt cụm Monitoring khi không cần dùng
pnpm k8s:monitoring:off
```

- **Grafana:** `http://localhost:3030` (tài khoản `admin`, mật khẩu đọc từ `GRAFANA_ADMIN_PASSWORD` trong `secret.local.yaml`; dashboard `LogiX System Observability Overview` tự động nạp sẵn).
- **Prometheus:** `http://localhost:9090` (xem `/targets` để kiểm tra toàn bộ scrape targets).

## Sử dụng trên Docker Compose (`logix-stack`)

```powershell
$env:GRAFANA_ADMIN_PASSWORD = "<your-local-password>"
docker compose -f infrastructure/monitoring/docker-compose.monitoring.yml up -d
```
