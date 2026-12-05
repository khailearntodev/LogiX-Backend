# LogiX Backend

> [!NOTE]
> **Ghi chú học thuật:** Dự án này là hệ thống phần mềm được phát triển bởi **sinh viên** nhằm phục vụ cho **Khóa luận tốt nghiệp (Graduation Thesis)**. Hệ thống tập trung nghiên cứu, thiết kế và triển khai thực nghiệm kiến trúc Microservices, Event-Driven (Kafka + Transactional Outbox), Multi-tenant RBAC, Kubernetes Auto-scaling (HPA), Hệ thống giám sát (Prometheus + Grafana) và Agentic AI cho bài toán quản lý vận hành logistics B2B.

**LogiX-Backend** là nền tảng backend dạng monorepo cho hệ thống quản lý logistics B2B đa tenant, hỗ trợ trọn vòng đời vận hành: quản trị tổ chức & phân quyền (IAM), dữ liệu nền (Master Data), đơn hàng (Sales Order), tồn kho (Inventory), hoàn tất đơn (Fulfillment), điều phối vận tải (Transport), thông báo (Notification), nhật ký kiểm toán (Audit Trail), cùng các dịch vụ phân tích định lượng và AI (Demand Forecasting, Route Optimization, AI Planner Agent).

---

## 1. Danh sách Microservices

Hệ thống gồm **12 microservices** độc lập (9 dịch vụ Node.js/NestJS và 3 dịch vụ Python/FastAPI), giao tiếp đồng bộ qua REST nội bộ và bất đồng bộ qua Apache Kafka (kết hợp mẫu Transactional Outbox):

| Service | Tech Stack | Port | Trách nhiệm chính |
|---|---|---:|---|
| `api-gateway` | NestJS / TypeScript | `3000` | Cổng vào duy nhất cho client, xác thực JWT, định tuyến, rate limit, proxy |
| `identity-service` | NestJS / Prisma | `3001` | Tenant, người dùng, vai trò (RBAC), phiên đăng nhập, gửi email SMTP |
| `order-service` | NestJS / Prisma | `3002` | Quản lý đơn hàng (`SalesOrder`, `OrderLine`) và vòng đời trạng thái đơn |
| `master-data-service` | NestJS / Prisma | `3003` | Khách hàng, địa chỉ giao nhận, sản phẩm, kho, phương tiện, tài xế |
| `inventory-service` | NestJS / Prisma | `3004` | Số dư tồn kho, giữ chỗ (`Reservation`), xuất/nhập kho và bất biến tồn kho |
| `fulfillment-service` | NestJS / Prisma | `3005` | Quản lý lô giao hàng (`Shipment`), soạn/đóng gói (Pick & Pack) |
| `transport-service` | NestJS / Prisma | `3006` | Chuyến giao (`DeliveryTrip`), điểm dừng (`TripStop`), điều phối & bàn giao |
| `notification-service` | NestJS / Prisma | `3007` | Gửi và lưu trạng thái thông báo sự kiện / broadcast theo người dùng |
| `audit-service` | NestJS / Prisma | `3008` | Nhật ký kiểm toán bất biến (Immutable Audit Trail) cho toàn hệ thống |
| `agent-service` | Python / FastAPI | `8001` | AI Planner Agent, hội thoại, điều phối tool, tác vụ định kỳ (Scheduler) |
| `forecast-service` | Python / FastAPI | `8002` | Dự báo nhu cầu (Demand Forecasting) theo dữ liệu lịch sử |
| `route-optimizer-service` | Python / FastAPI | `8003` | Tối ưu hóa tuyến đường giao hàng (VRP / OSRM) |

---

## 2. Cấu trúc Monorepo

```text
LogiX-Backend/
├── apps/                             # 12 microservices (NestJS & FastAPI)
│   ├── api-gateway/
│   ├── identity-service/
│   ├── order-service/
│   ├── master-data-service/
│   ├── inventory-service/
│   ├── fulfillment-service/
│   ├── transport-service/
│   ├── notification-service/
│   ├── audit-service/
│   ├── agent-service/
│   ├── forecast-service/
│   └── route-optimizer-service/
│
├── libs/                             # 11 thư viện dùng chung (@logix/*)
│   ├── auth/                         # RBAC permission codes, JWT & internal auth guards
│   ├── cache/                        # Redis cache abstractions
│   ├── common/                       # TenantContext, CorrelationContext, shared types
│   ├── config/                       # Env validation tập trung bằng Zod (fail-fast)
│   ├── contracts/                    # Shared DTOs & cross-service API contracts
│   ├── database/                     # Prisma lifecycle & health check helpers
│   ├── errors/                       # Domain error hierarchy & GlobalExceptionFilter
│   ├── integrations/                 # Internal HTTP clients giữa các service
│   ├── logger/                       # Pino structured logging + Prometheus HTTP metrics
│   ├── messaging/                    # Kafka producer/consumer & Transactional Outbox
│   └── security/                     # Security helpers & signing utilities
│
├── infrastructure/                   # Hạ tầng triển khai & giám sát
│   ├── docker/                       # Docker Compose chạy hạ tầng & full stack
│   ├── k8s/                          # Kubernetes manifests (base, local overlay, HPA, CLI scripts)
│   ├── monitoring/                   # Prometheus, Grafana dashboard, Blackbox, kube-state-metrics
│   └── postgres/                     # Script khởi tạo database/schema ban đầu
│
├── scripts/                          # Tiện ích migrate, seed dữ liệu demo
├── docs/                             # Tài liệu kiến trúc, ADR, patterns, benchmark reports
├── pnpm-workspace.yaml               # Khai báo pnpm workspace (apps/*, libs/*)
├── turbo.json                        # Pipeline build/lint/test/typecheck của Turborepo
└── package.json                      # Các script phát triển & vận hành K8s
```

---

## 3. Công nghệ sử dụng (Tech Stack)

| Thành phần | Công nghệ |
|---|---|
| **Backend Services** | Node.js (NestJS 12, TypeScript) & Python 3.11+ (FastAPI, Pydantic) |
| **Cơ sở dữ liệu** | PostgreSQL 17 (tách schema/database theo từng service; Prisma ORM & SQLAlchemy/Alembic) |
| **Event Streaming** | Apache Kafka (`kafkajs`) + mẫu Transactional Outbox |
| **Cache** | Redis |
| **Logging & Metrics** | Pino (structured JSON logging), `prom-client`, Prometheus, Grafana |
| **Build & Monorepo** | Turborepo + `pnpm` workspaces (`uv` cho Python services) |
| **Kiểm thử & Chất lượng** | Vitest, Pytest, `oxlint`, k6 (load testing) |
| **Triển khai** | Docker Compose & Kubernetes (Docker Desktop K8s + HPA) |

---

## 4. Nguyên tắc kiến trúc cốt lõi

1. **Core logistics độc lập với AI:** Các luồng đơn hàng, tồn kho, hoàn tất đơn, vận tải và kiểm toán vẫn hoạt động bình thường ngay cả khi dịch vụ AI/dự báo/tối ưu hóa không khả dụng.
2. **Sở hữu dữ liệu rõ ràng (Database per Service):** Mỗi service sở hữu dữ liệu và quy tắc nghiệp vụ riêng; không truy vấn chéo database trực tiếp.
3. **Giao tiếp sự kiện tin cậy:** Sử dụng `DomainEventEnvelope` có phiên bản, `correlationId`, `causationId`, `tenantId`, Outbox Relay và consumer đảm bảo idempotency.
4. **Cô lập đa tenant (Multi-tenant Isolation):** Mọi thao tác nghiệp vụ đều gắn ngữ cảnh tenant và kiểm tra phân quyền RBAC phía server (fail-closed).
5. **Xác nhận tường minh cho hành động nhạy cảm:** AI Agent chỉ đóng vai trò phân tích/điều phối; các thao tác thay đổi dữ liệu quan trọng bắt buộc qua bước xem trước (preview) và xác nhận tường minh.

---

## 5. Yêu cầu môi trường

- **Node.js** `>= 20` và **pnpm** `>= 11` (`pnpm@11.6.0`)
- **Python** `>= 3.11` và **uv** (nếu chạy trực tiếp các Python service trên máy)
- **Docker Desktop** (bật **Kubernetes** nếu chạy theo chế độ K8s local)
- **kubectl** (đi kèm Docker Desktop)

---

## 6. Hướng dẫn khởi chạy

> Mọi lệnh bên dưới được chạy từ thư mục gốc của repo `LogiX-Backend/`.

### Cách 1: Chạy toàn bộ hệ thống trên Local Kubernetes (Khuyến nghị)

#### Bước 1 — Tạo file Secret local (git-ignored)
Sao chép file mẫu và điền thông tin bảo mật của bạn (không commit file `secret.local.yaml`):

```powershell
Copy-Item infrastructure/k8s/overlays/local/secret.example.yaml infrastructure/k8s/overlays/local/secret.local.yaml
```

Các khóa quan trọng trong `secret.local.yaml`:
- `POSTGRES_USER`, `POSTGRES_PASSWORD`
- `JWT_SECRET`, `INTERNAL_SERVICE_JWT_SECRET`, `TRIP_CANCEL_PREVIEW_SECRET`
- `GEMINI_API_KEY` *(cho `agent-service`)*
- `GRAFANA_ADMIN_PASSWORD` *(cho Grafana dashboard)*
- `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM_ADDRESS` *(cho tính năng gửi email khôi phục mật khẩu / mời thành viên của `identity-service`)*

#### Bước 2 — Khởi chạy cluster, migrate & seed dữ liệu

```powershell
# Triển khai đầy đủ PostgreSQL, Redis, Kafka và 12 microservices lên namespace `logix`
pnpm k8s:up

# Chạy database migrations cho toàn bộ services
pnpm k8s:migrate

# Nạp dữ liệu demo (tuỳ chọn)
pnpm k8s:seed
```

#### Các lệnh quản lý K8s hằng ngày

| Lệnh | Tác dụng |
|---|---|
| `pnpm k8s:status` | Kiểm tra trạng thái toàn bộ Pod, Service, HPA trong namespace `logix` |
| `pnpm k8s:stop` | Tạm dừng các Deployment/StatefulSet về 0 replica để giải phóng RAM/CPU |
| `pnpm k8s:start` | Khởi động lại toàn bộ hệ thống sau khi `k8s:stop` |
| `pnpm k8s:reload` | Build lại Docker image, nạp vào cluster và rollout restart service sau khi sửa code |
| `pnpm k8s:hpa:on` / `pnpm k8s:hpa:off` | Bật / tắt tự động scale ngang (HPA) cho các service chịu tải chính |
| `pnpm k8s:monitoring:on` / `pnpm k8s:monitoring:off` | Bật / tắt hệ thống giám sát Prometheus + Grafana |

#### Xem log của service trên K8s

```powershell
# Xem 100 dòng log gần nhất của một service
kubectl -n logix logs deployment/identity-service --tail=100

# Theo dõi log realtime
kubectl -n logix logs -f deployment/api-gateway
```

---

### Cách 2: Chạy phát triển trực tiếp trên máy (Local Dev)

1. Cài đặt dependencies:
   ```bash
   pnpm install
   ```
2. Khởi chạy hạ tầng nền (PostgreSQL, Redis, Kafka) bằng Docker Compose:
   ```bash
   docker compose -f infrastructure/docker/docker-compose.yml up -d postgres redis kafka
   ```
3. Tạo file `.env` cho từng service dựa theo `.env.example` trong thư mục `apps/<service>/`.
4. Chạy migration & seed:
   ```bash
   pnpm db:migrate
   pnpm seed:all
   ```
5. Khởi chạy các service:
   ```bash
   # Chạy toàn bộ NestJS services qua Turborepo
   pnpm dev

   # Chạy từng Python service (mỗi lệnh ở một terminal riêng)
   pnpm dev:agent
   pnpm dev:forecast
   pnpm dev:route
   ```

---

## 7. Giám sát hệ thống (Observability) & Scale ngang (HPA)

- **Metrics & Logging (`@logix/logger`):** Tất cả 9 NestJS services đều tích hợp `LogixMetricsModule` để xuất Prometheus metrics tại `GET /metrics` (phân tách lưu lượng `external` qua API Gateway và `internal` giữa các microservice). Xem chi tiết tại [libs/logger/README.md](libs/logger/README.md).
- **Prometheus & Grafana:** Sau khi chạy `pnpm k8s:monitoring:on`, truy cập:
  - **Grafana:** `http://localhost:3030` (dashboard *LogiX System Overview* được cấu hình tự động)
  - **Prometheus:** `http://localhost:9090`
  - Xem hướng dẫn chi tiết tại [infrastructure/monitoring/README.md](infrastructure/monitoring/README.md).
- **Horizontal Pod Autoscaler (HPA):** Cấu hình tại [infrastructure/k8s/overlays/local/hpa-scaleout.yaml](infrastructure/k8s/overlays/local/hpa-scaleout.yaml) hỗ trợ tự động tăng/giảm số lượng Pod theo CPU (`minReplicas: 1`, `maxReplicas: 3–4`) cho `api-gateway`, `order-service`, `inventory-service`, `fulfillment-service`, và có thể quan sát trực tiếp trên Grafana (mục *Kubernetes Workloads, Replicas & HPA Scaling*).

---

## 8. Kiểm thử, Kiểm tra chất lượng & Benchmark

```bash
# Kiểm tra lint toàn monorepo
pnpm lint

# Kiểm tra kiểu TypeScript toàn monorepo
pnpm typecheck

# Chạy toàn bộ unit/integration tests
pnpm test

# Build toàn bộ workspaces
pnpm build
```

Báo cáo kết quả kiểm thử hiệu năng, độ trễ sự kiện, chaos engineering và khả năng mở rộng trên Kubernetes được lưu tại [docs/benchmarks/system-load/SYSTEM-LOAD-BENCHMARK-REPORT.md](docs/benchmarks/system-load/SYSTEM-LOAD-BENCHMARK-REPORT.md).

---

## 9. Tài liệu kiến trúc

- [Architecture Overview](docs/architecture/README.md)
- [Service Boundaries](docs/architecture/service-boundaries.md)
- [Event Architecture](docs/architecture/event-architecture.md)
- [Runtime Architecture](docs/architecture/runtime-architecture.md)
- [Data Ownership](docs/architecture/data-ownership.md)
- [Database Design](docs/architecture/database-design.md)
