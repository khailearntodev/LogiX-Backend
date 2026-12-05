# `@logix/logger` — Structured Logging & Prometheus Metrics

Thư viện dùng chung cho toàn bộ **9 ứng dụng NestJS** của nền tảng **LogiX Backend**, đảm nhận 2 trụ cột của **Observability (`NFR-OBS-001`)**:

1. **Structured Logging (`LogixLoggerModule` — Pino):** Ghi log JSON có cấu trúc ở production (pretty-print ở development), tự động gắn `service`, `correlationId`, `tenantId`, tự ẩn (*redact*) dữ liệu nhạy cảm (`authorization`, `cookie`, `password`, `token`, `secret`), và bỏ qua log rác cho `/health`, `/ready`, `/metrics`.
2. **Prometheus RED + Runtime Metrics (`LogixMetricsModule` — `prom-client`):** Mở thống nhất endpoint `GET /metrics` ở tầng Express root (`index 0`) trên cả 9 service NestJS để đo lưu lượng (RPS), tỷ lệ lỗi (`4xx`/`5xx`), độ trễ (`p50`/`p95`/`p99`) tách biệt giữa **External API** và **Internal Service-to-Service API**, kèm Node.js runtime metrics.

---

## 1. Cấu trúc thư mục

```text
libs/logger/
├── package.json
├── tsconfig.json
└── src/
    ├── index.ts                              # Public exports cho các service
    ├── logger.module.ts                      # LogixLoggerModule (Pino structured logging)
    ├── logger.module.spec.ts
    └── metrics/
        ├── route-normalizer.ts               # Chuẩn hóa URL (:id), phân loại external/internal, lọc PII
        ├── route-normalizer.spec.ts
        ├── metrics.service.ts                # Quản lý prom-client Registry, Counter/Histogram/Gauge
        ├── metrics.service.spec.ts
        ├── http-metrics.middleware.ts        # Phục vụ GET /metrics & đo thời gian request (hrtime)
        ├── http-metrics.middleware.spec.ts
        └── metrics.module.ts                 # LogixMetricsModule gắn ở Express root (index 0)
```

---

## 2. Cách tích hợp vào một NestJS Service

Mỗi ứng dụng NestJS chỉ cần import và khai báo trong `AppModule` (không cần sửa `main.ts` hay các controller):

```ts
import { Module } from '@nestjs/common';
import { LogixLoggerModule, LogixMetricsModule } from '@logix/logger';

@Module({
  imports: [
    LogixLoggerModule.forRoot({
      serviceName: 'order-service',
    }),
    LogixMetricsModule.forRoot({
      serviceName: 'order-service',
    }),
  ],
})
export class AppModule {}
```

---

## 3. Biến môi trường (`env`) liên quan

| Biến môi trường | Bắt buộc | Nơi cấu hình | Ý nghĩa |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | Không *(mặc định `development`)* | `ConfigMap` / `.env` | `production` → xuất JSON log (`level: info`); `development` → pretty-print (`level: debug`). |
| `GRAFANA_ADMIN_USER` | Không *(mặc định `admin`)* | `infrastructure/monitoring/` | Tên đăng nhập giao diện Grafana. |
| `GRAFANA_ADMIN_PASSWORD` | **Có** *(khi bật Grafana)* | `infrastructure/k8s/overlays/local/secret.local.yaml` *(git-ignored)* hoặc env shell khi chạy Docker Compose | Mật khẩu đăng nhập Grafana (`http://localhost:3030`). Tuyệt đối không commit giá trị thật vào Git. |

---

## 4. Danh sách Metrics & Quy tắc nhãn (Labels)

### Metrics xuất ra tại `GET /metrics`
- **`logix_http_requests_total`** *(Counter)*: Tổng số HTTP request theo `service`, `traffic_type`, `method`, `route_group`, `status_class`.
- **`logix_http_request_duration_seconds`** *(Histogram)*: Phân bố độ trễ với 11 buckets `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]` giây để tính `p50 / p95 / p99`.
- **`logix_http_in_flight_requests`** *(Gauge)*: Số request đang xử lý đồng thời theo `service`, `traffic_type`.
- **Node.js Runtime (`collectDefaultMetrics`):** `nodejs_eventloop_lag_seconds`, `nodejs_heap_size_used_bytes`, `nodejs_gc_duration_seconds`, `process_cpu_seconds_total`.

### Quy tắc phân loại & bảo mật nhãn
- **`traffic_type`:** Đường dẫn chứa segment `internal` (ví dụ `/internal/reservations`, `/api/v1/internal/orders/:id/authorize-dispatch`) → **`internal`**; còn lại → **`external`**.
- **Chống nổ cardinality & Zero PII:** Mọi UUID, số ID, mã chứng từ (`SO-...`, `SHP-...`, `TRIP-...`) được thay bằng `:id` và cắt tối đa 6 segment. Không bao giờ gắn `tenant_id`, `user_id`, `order_id` hay token vào label Prometheus.
- **Loại trừ nhiễu:** Các đường dẫn `/metrics`, `/health`, `/health/live`, `/health/ready`, `/ready` không được đếm vào RED metrics.

---

## 5. Câu lệnh khởi động & quan sát Metrics

Đứng tại thư mục gốc **`LogiX-Backend/`**:

### A. Trên Docker Desktop Kubernetes (`namespace: logix`)

```powershell
# 1. Đảm bảo toàn bộ 15 pod LogiX đang chạy
pnpm k8s:start

# 2. Bật cụm Monitoring (Prometheus + Grafana + Blackbox Exporter + kube-state-metrics)
pnpm k8s:monitoring:on

# 3. Kiểm tra nhanh trạng thái tất cả pod
pnpm k8s:status

# 4. Tắt cụm Monitoring khi không cần dùng
pnpm k8s:monitoring:off
```

*(Nếu vừa sửa mã nguồn bên trong `libs/logger` và muốn cập nhật lên K8s, chạy `pnpm k8s:reload api-gateway` hoặc `pnpm k8s:reload all`.)*

### B. Trên Docker Compose (`logix-stack`)

```powershell
# Sau khi đã chạy infrastructure/docker/docker-compose.yml:
$env:GRAFANA_ADMIN_PASSWORD = "<mật-khẩu-local-của-bạn>"
docker compose -f infrastructure/monitoring/docker-compose.monitoring.yml up -d

# Dừng cụm Monitoring:
docker compose -f infrastructure/monitoring/docker-compose.monitoring.yml down
```

### C. Đường dẫn quan sát trực tiếp

- **Grafana Dashboard (tự nạp sẵn 22 biểu đồ):** `http://localhost:3030`
  - Tài khoản: `admin` / Mật khẩu: `GRAFANA_ADMIN_PASSWORD` trong `infrastructure/k8s/overlays/local/secret.local.yaml`.
  - Dashboard mặc định: **`LogiX System Observability Overview`** (5 hàng: Service Health 15 thành phần · External RED · Internal Service-to-Service RED · K8s Pods & HPA · Node.js Runtime).
- **Prometheus UI & Targets:** `http://localhost:9090/targets` *(xác nhận `18/18` targets đều `UP`)*.
- **Kiểm tra thô `/metrics` của API Gateway:**
  ```powershell
  curl http://localhost:3000/metrics
  ```

### D. Một số câu truy vấn PromQL hữu ích trên Prometheus (`http://localhost:9090/graph`)

```promql
# Tổng RPS đi qua API Gateway
sum(rate(logix_http_requests_total{service="api-gateway"}[1m]))

# Độ trễ p95 của từng service (External API)
histogram_quantile(0.95, sum by (le, service) (rate(logix_http_request_duration_seconds_bucket{traffic_type="external"}[5m])))

# Toàn bộ cuộc gọi nội bộ giữa các microservice (Internal API)
logix_http_requests_total{traffic_type="internal"}

# Kiểm tra trạng thái UP/DOWN của 3 dịch vụ AI + Gateway và Postgres/Redis/Kafka
probe_success
```

---

## 6. Kiểm thử & Build thư viện `@logix/logger`

```powershell
pnpm --filter @logix/logger lint
pnpm --filter @logix/logger typecheck
pnpm --filter @logix/logger test
pnpm --filter @logix/logger build
```
