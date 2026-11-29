# Báo Cáo Chi Tiết Phase 3 — Kiểm Thử Hiệu Năng Đa Chế Độ (Soak · Spike · Open-Model Stress) & Độ Trễ Sự Kiện 3 Nhánh

- **Ngày thực thi:** 2026-11-29 (bản nâng cấp sau tối ưu `OutboxRelay` & chuyển Stress sang mô hình mở `ramping-arrival-rate`)
- **Môi trường:** `logix-stack` (Docker Compose full 15 container: PostgreSQL 17 `max_connections=300`, Apache Kafka 4.1.1 `6 partitions/topic`, Redis 7, API Gateway, 8 NestJS services, 3 FastAPI AI services; cấu hình `OUTBOX_INTERVAL_MS=150`, `OUTBOX_BATCH_SIZE=200`)
- **Phần cứng:** Intel Core i7-12700H (14 cores / 20 logical threads), 31.7 GB RAM, Windows 11 + WSL2 (`cgroup v2`)
- **Công cụ:** `Grafana k6` (`grafana/k6:latest`, xuất tự động HTML Web Dashboard + JSON summary) + Node.js telemetry collectors
- **Cấu hình môi trường gốc:** [environment.json](../environment.json)

---

## 1. Cấu Trúc Thư Mục Bằng Chứng Phase 3

- **`01-soak-100vu-10m/`** *(Soak Test 100 VU × 10 phút trên 7 service lõi + Event Latency 3 nhánh)*:
  - [soak-100vu-10m-dashboard.html](./01-soak-100vu-10m/soak-100vu-10m-dashboard.html) — Báo cáo HTML tương tác đầy đủ biểu đồ từ Grafana k6
  - [soak-100vu-10m-summary.json](./01-soak-100vu-10m/soak-100vu-10m-summary.json) — Dữ liệu tổng hợp JSON gốc
  - [soak-event-latency-3branches.csv](./01-soak-100vu-10m/soak-event-latency-3branches.csv) — 50,433 mẫu độ trễ sự kiện chi tiết trên cả 3 nhánh consumer
  - [soak-event-latency-summary.json](./01-soak-100vu-10m/soak-event-latency-summary.json) — Thống kê `min/p50/p95/p99/max` cho 3 nhánh (`fulfillment`, `audit`, `notification`)
  - [soak-kafka-consumer-lag.csv](./01-soak-100vu-10m/soak-kafka-consumer-lag.csv) — Mẫu Kafka Consumer Lag mỗi 5 giây trong suốt 10.5 phút
- **`02-spike-250vu/`** *(Spike Test 20 → 250 → 20 VU)*:
  - [spike-250vu-dashboard.html](./02-spike-250vu/spike-250vu-dashboard.html) & [spike-250vu-summary.json](./02-spike-250vu/spike-250vu-summary.json)
  - [spike-container-health.txt](./02-spike-250vu/spike-container-health.txt) — Trạng thái `OOMKilled` & `RestartCount` của 15 container sau xung tải
- **`03-stress-breakpoint-300vu/`** *(Open-Model Stress / Breakpoint 50 → 350 RPS)*:
  - [stress-300vu-dashboard.html](./03-stress-breakpoint-300vu/stress-300vu-dashboard.html) & [stress-300vu-summary.json](./03-stress-breakpoint-300vu/stress-300vu-summary.json)
  - [stress-docker-stats.csv](./03-stress-breakpoint-300vu/stress-docker-stats.csv) — Mẫu CPU/RAM của toàn bộ 15 container mỗi 15 giây trong suốt 7m30s

---

## 2. Kết Quả Bài 1A — Soak Test 100 VU × 10 Phút (7 Service Lõi · `NFR-PER-001`)

### 2.1 Tổng quan toàn phiên (600 giây liên tục)

| Chỉ số | Kết quả đo thực tế | Ngưỡng mục tiêu (`BRD`) | Đánh giá |
| :--- | ---: | ---: | :--- |
| Tổng số HTTP requests | **70,279** | — | 10 phút liên tục, 100 VU |
| Thông lượng trung bình (RPS) | **116.92 req/s** | — | Hỗn hợp 7 service (có ~2% đơn thiếu tồn kích hoạt `OrderPendingStock`) |
| Tỷ lệ thành công (`checks`) | **99.99%** (70,274 / 70,279) | ≥ 99% | **PASS** |
| Số lỗi HTTP (`5xx` / failed) | **5** (`0.0071%`) | < 1% | **PASS** (5 lỗi thoáng qua trên 70,279 req) |
| Độ trễ tổng hợp `avg` / `p50` | **122.46 ms** / **105.13 ms** | — | Ổn định |
| Độ trễ tổng hợp **`p95`** | **335.49 ms** | **≤ 2,000 ms** | **PASS (nhanh hơn 6.0× SLA)** |
| Cửa sổ đầu phiên (phút 1–3) `p95` | **328.11 ms** | — | Đường cơ sở đầu phiên |
| Cửa sổ cuối phiên (phút 7–10) `p95` | **336.59 ms** | — | **Độ trôi +2.58% — Không rò rỉ tài nguyên / không suy giảm dài hạn** |

### 2.2 Chi tiết độ trễ theo từng phân hệ & endpoint (7 Service Lõi)

| Phân hệ (Service) | Endpoint | `avg` (ms) | `p50` (ms) | `p90` (ms) | **`p95` (ms)** | `max` (ms) | Đánh giá (`≤ 2,000 ms`) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **Order** | `POST /api/v1/orders` | 193.03 | 146.94 | 383.14 | **492.46** | 1,610.00 | **PASS** *(giảm 8.1× so với 3,976 ms trước tối ưu Phase 1)* |
| **Order** | `POST /api/v1/orders/:id/confirm` | 189.54 | 160.55 | 338.60 | **406.46** | 826.10 | **PASS** |
| **Order** | `GET /api/v1/orders` | 176.41 | 157.68 | 268.15 | **316.52** | 1,280.00 | **PASS** |
| **Order** | `GET /api/v1/orders/:id` | 55.17 | 41.94 | 98.55 | **139.60** | 918.26 | **PASS** |
| **Audit** | `GET /api/v1/audit-logs` | 206.34 | 186.50 | 296.00 | **355.70** | 1,000.00 | **PASS** |
| **Fulfillment** | `GET /api/v1/shipments` | 146.53 | 130.71 | 215.03 | **252.12** | 799.49 | **PASS** |
| **Master Data** | `GET /products` & `GET /customers` | 23.99 | 15.40 | 36.45 | **48.94** | 892.72 | **PASS** |
| **Inventory** | `GET /api/v1/inventory/balances` | 24.14 | 16.94 | 33.41 | **43.42** | 1,160.00 | **PASS** |
| **Transport** | `GET /api/v1/trips` | 18.86 | 14.37 | 25.95 | **33.97** | 955.30 | **PASS** |
| **Notification** | `GET /api/v1/notifications` | 17.52 | 12.11 | 21.58 | **28.85** | 883.15 | **PASS** |

### 2.3 Event Processing Latency 3 nhánh & Kafka Consumer Lag (`NFR-PER-002`)

Sau khi tinh chỉnh `OutboxRelay` (`OUTBOX_INTERVAL_MS: 1000 → 150`, `OUTBOX_BATCH_SIZE: 50 → 200`, nâng trần xả từ `50 events/s` lên `1,333 events/s`), **cả 3 nhánh Consumer đều có mẫu đo thực tế và đạt chuẩn SLA `p95 ≤ 3,000 ms`**:

| Nhánh Consumer | Số mẫu đo | `min` (ms) | `p50` (ms) | **`p95` (ms)** | `p99` (ms) | `max` (ms) | Max Kafka Lag | Lag cuối phiên | Đánh giá (`p95 ≤ 3,000 ms`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Fulfillment** (`OrderConfirmed → Shipment`) | **8,951** | 49 | **498** | **2,066** | 3,215 | 5,703 | **45** | **0** | **PASS** |
| **Audit** (`occurred_at → ingested_at`) | **40,159** | 9 | **225** | **1,575** | 2,757 | 5,698 | **35** | **0** | **PASS** |
| **Notification** (`OrderPendingStock → InboxProcessed`) | **1,323** | 146 | **569** | **2,749** | 3,645 | 5,595 | **5** | **0** | **PASS** *(xem phát hiện contract bên dưới)* |

> [!IMPORTANT]
> **Bằng chứng tối ưu định lượng (Before vs. After Outbox Tuning) & Phát hiện kỹ thuật thực tế:**
> 1. **Hiệu quả tối ưu `OutboxRelay` (`1000ms/50` → `150ms/200`):**
>    - Nhánh **Fulfillment**: `p50` giảm từ `66,547 ms` → **`498 ms`** (**nhanh hơn 133.6×**); `p95` giảm từ `104,923 ms` → **`2,066 ms`** (**nhanh hơn 50.8×**).
>    - Nhánh **Audit**: `p50` giảm từ `1,166 ms` → **`225 ms`** (**nhanh hơn 5.2×**); `p95` giảm từ `101,375 ms` → **`1,575 ms`** (**nhanh hơn 64.4×**).
> 2. **Kafka Consumer Lag bằng 0:** Toàn bộ các consumer group đang hoạt động (`fulfillment`, `audit`, `inventory`, `notification`, `transport`) có `peakLag ≤ 45` và xả sạch về **`0`** ngay khi dừng tải. *(Ghi chú: group `logix-order-service.pending` là consumer group cũ chưa đăng ký active member nên không tiêu thụ, không ảnh hưởng luồng xử lý thực tế).*
> 3. **Phát hiện lỗi hợp đồng sự kiện (*Cross-service Event Contract Mismatch*) ở nhánh Notification:** Khi bơm ~2% đơn thiếu tồn (`OrderPendingStock`), `notification-service` đã nhận và xử lý đủ **1,323 sự kiện** vào bảng `notification.inbox_events` với `p95 = 2,749 ms`, nhưng ghi nhận `outcome = 'REJECTED_INVALID'` do sai khác schema payload giữa `order-service` và trình validate `event-builders.ts` của `notification-service`. Đây là phát hiện có giá trị kiểm thử cao để khắc phục ở vòng hoàn thiện tiếp theo.

---

## 3. Kết Quả Bài 1B — Spike Test (20 → 250 → 20 VU trong 5 phút)

| Chỉ số | Kết quả đo thực tế | Đánh giá |
| :--- | ---: | :--- |
| Tổng số HTTP requests | **33,023** (`109.85 req/s`) | Tăng sốc 12.5× trong 30 giây |
| Tỷ lệ thành công (`checks`) | **100.00%** (33,023 / 33,023) | **PASS tuyệt đối** |
| Số lỗi HTTP (`http_req_failed` / `5xx`) | **0** (`0.00%`) | **PASS** |
| Độ trễ tổng hợp `p50` / `p95` / `max` | **61.31 ms** / **2,830 ms** / **5,970 ms** | Chịu tải mượt ở đỉnh 250 VU |
| `OOMKilled` trên toàn bộ 15 container | **`false` (0 / 15 container)** | **PASS — Không crash / không tràn RAM** |

- **Phân tách hiệu năng tại đỉnh 250 VU:** 6/7 phân hệ (`Inventory 35.95ms`, `Transport 28.78ms`, `Notification 25.91ms`, `Master Data 57.55ms`, `Audit 69.00ms`, `Fulfillment 71.44ms`) giữ `p95 < 72 ms`; riêng **`order-service`** (1 replica đơn luồng Node.js) chịu tải ghi nặng có `POST /orders p95 = 3,930 ms`, `POST /confirm p95 = 1,470 ms`.

---

## 4. Kết Quả Bài 1C — Open-Model Stress / Breakpoint Test (`ramping-arrival-rate` 50 → 350 RPS, 7m30s)

Khác với bài closed-loop `ramping-vus` (bị hiện tượng *Coordinated Omission* tự giảm tốc độ gửi khi server chậm), bài Stress nâng cấp dùng mô hình mở **`ramping-arrival-rate`** ép tốc độ đến cố định từ `50` → `350 RPS` (`maxVUs = 500`, không `sleep`) để **ép lộ rõ trần công suất và điểm gãy thực sự của hệ thống 1 replica**.

### 4.1 Tổng quan toàn phiên

| Chỉ số | Kết quả đo thực tế | Nhận xét |
| :--- | ---: | :--- |
| Tổng số HTTP requests hoàn tất | **59,018** (`130.45 req/s` TB cả phiên) | 56,393 iterations hoàn tất |
| **`dropped_iterations`** *(tải vượt trần)* | **23,856** (`52.73 iter/s`) | **Chạm trần `500/500 VUs` — Lộ rõ Hard Saturation** |
| Tỷ lệ thành công (`checks`) | **99.91%** (58,967 / 59,018) | 6/7 service giữ **100.00%** thành công |
| Số lỗi HTTP (`5xx`) | **51** (`0.08%`) | **100% lỗi tập trung ở `order-service`** (`POST /orders`: 24, `GET /orders`: 16, `POST /confirm`: 11) |
| Độ trễ tổng hợp `p50` / **`p95`** / `max` | **112.43 ms** / **7,170 ms** / **9,810 ms** | Độ trễ vọt gấp `21×` so với Soak khi vượt trần công suất |
| `OOMKilled` / `RestartCount` (15 container) | **`false` / `0`** trên 15/15 container | Suy giảm mềm (*graceful degradation*), không crash |

### 4.2 Diễn biến theo từng nấc tải (Chứng minh đường cong công suất & Định luật Little)

| Nấc tải (Stage) | Tốc độ mục tiêu | VU trung bình | Đỉnh VU | Thông lượng thực đạt (`iter/s`) | Trạng thái hệ thống |
| :--- | :--- | ---: | ---: | ---: | :--- |
| Stage 1 (`0–1m`) | `50 RPS` | 2 | 5 | **50.0** | Tuyến tính hoàn toàn |
| Stage 2 (`1–2m`) | `50 → 100 RPS` | 4 | 11 | **75.3** | Tuyến tính hoàn toàn |
| Stage 3 (`2–3m`) | `100 → 150 RPS` | 11 | 53 | **125.2** | **Knee Point bắt đầu tại `2m52s @ ~143 RPS`** (`VU ≥ 50`) |
| Stage 4 (`3–4m`) | `150 → 200 RPS` | 201 | **500** | **159.1** *(Đỉnh trần)* | **Hard Saturation tại `3m57s @ ~197 RPS`** (`VU = 500/500`) |
| Stage 5 (`4–5m`) | `200 → 250 RPS` | 499 | **500** | **156.5** *(Đi ngang)* | Bão hòa cứng — `dropped_iterations` tăng mạnh |
| Stage 6 (`5–6m`) | `250 → 300 RPS` | 499 | **500** | **152.2** *(Đi ngang)* | Bão hòa cứng — `order-service` phát sinh `5xx` |
| Stage 7 (`6–7m`) | `300 → 350 RPS` | 500 | **500** | **154.8** *(Đi ngang)* | Bão hòa cứng — `POST /orders p95 = 7.80s` |
| Stage 8 (`7–7m30s`) | `350 → 0 RPS` | 388 | 500 | **135.2** | Tự hồi phục sạch về `0 VU` |

### 4.3 Chứng minh Cách ly sự cố (*Bulkhead Isolation*) & Tài nguyên nghẽn đầu tiên

- **Độ trễ `p95` ở mức bão hòa:**
  - **`order-service` (Nút cổ chai ứng dụng duy nhất):** `POST /orders = 7,800 ms`, `GET /orders/:id = 5,940 ms`, `POST /confirm = 4,650 ms`, `GET /orders = 4,560 ms`.
  - **6 service còn lại hoàn toàn không bị kéo sập (*Bulkhead Isolation*):** `Notification = 20.54 ms`, `Transport = 24.50 ms`, `Inventory = 31.04 ms`, `Master Data = 44.23 ms`, `Fulfillment = 133.51 ms`, `Audit = 209.14 ms`.
- **Tài nguyên đỉnh từ [stress-docker-stats.csv](./03-stress-breakpoint-300vu/stress-docker-stats.csv):**

| Container | Đỉnh CPU (%) | Đỉnh RAM | Vai trò nghẽn |
| :--- | ---: | ---: | :--- |
| `logix-stack-postgres-1` | **697.5%** (~7.0 cores) | 1.35 GiB (8.71%) | Database chung cho 11 DB (tải ghi cực nặng) |
| `logix-stack-kafka-1` | **288.7%** (~2.9 cores) | 1.44 GiB (9.29%) | Broker xử lý 7 topics × 6 partitions |
| **`logix-stack-order-service-1`** | **130.3%** *(bão hòa event-loop Node.js)* | 443.4 MiB (2.80%) | **Nút cổ chai ứng dụng đầu tiên (ưu tiên Scale-out)** |
| `logix-stack-inventory-service-1` | 79.2% | 282.6 MiB (1.79%) | Giữ tồn kho đồng bộ cho `confirm` |
| `logix-stack-fulfillment-service-1` | 74.3% | 254.3 MiB (1.61%) | Consumer tạo Shipment + API đọc |
| `logix-stack-audit-service-1` | 72.5% | 261.6 MiB (1.65%) | Consumer ghi AuditLog + API đọc |
| `logix-stack-master-data-service-1` | 68.0% | 271.8 MiB (1.72%) | Cấp snapshot cho `create` |
| `logix-stack-api-gateway-1` | 62.8% | 1.84 GiB (11.90%) | Proxy Keep-Alive toàn bộ lưu lượng |

### 4.4 Kết luận định lượng làm cơ sở trực tiếp cho Phase 5 (K8s Scale-out & HPA)

- **Knee Point (điểm bắt đầu nghẽn hàng đợi):** **~143 RPS** (`2m52s`).
- **Peak Sustainable Capacity (trần công suất 1 replica):** **~159 iter/s** (~165 HTTP RPS ở Stage 4); vượt mốc này thông lượng đi ngang ở `152–157 iter/s` bất chấp tải tăng tới `350 RPS`.
- **Hard Saturation / Breaking Point:** **~197 RPS** (`3m57s`, chạm trần `500/500 VUs`, phát sinh `23,856 dropped_iterations`, `POST /orders p95 = 7.80s` và `51` lỗi `5xx`).
- **Kiến nghị kiến trúc cho Phase 5:** Scale ngang (`HPA`) tập trung trước hết vào **`order-service`** (và theo dõi CPU PostgreSQL khi tăng lên 2–4 replicas) để nhân trần chịu tải từ `~159 iter/s` lên gấp `2–3×`.
