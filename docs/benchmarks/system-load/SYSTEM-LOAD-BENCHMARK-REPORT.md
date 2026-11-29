# Báo Cáo Khoa Học Kiểm Thử Hiệu Năng Hệ Thống, Độ Trễ Sự Kiện, Độ Tin Cậy & Khả Năng Mở Rộng Nền Tảng LogiX (Issue #69)

- **Hệ thống được kiểm thử (*System Under Test — SUT*):** Nền tảng quản trị Logistics B2B đa thuê bao **LogiX Backend** (kiến trúc Microservices hướng sự kiện: `API Gateway` + 8 NestJS Core Services + 3 FastAPI AI/Quantitative Services + Apache Kafka 4.1.1 + PostgreSQL 17 + Redis 7).
- **Ngày thực thi & chốt số liệu:** `2026-11-29`
- **Tổng lưu lượng HTTP thực thi qua các bài kiểm thử chính thức:** **323,322 HTTP requests** (chưa tính các lượt chạy thăm dò và bộ Chaos `R1–R7`) + **50,433 mẫu đo độ trễ sự kiện** trên cả 3 nhánh Consumer.
- **Tài liệu đối chiếu yêu cầu gốc (BRD & Kiến trúc):** `NFR-PER-001`, `NFR-PER-002`, `NFR-REL`, `NFR-SEC-001`, `NFR-DATA`, `BR-AI-006`.

---

## 1. Tóm Tắt Điều Hành (Executive Summary) & Ma Trận Tuân Thủ BRD

Nghiên cứu thực nghiệm này đánh giá toàn diện nền tảng **LogiX Backend** theo 4 trục định lượng: **(1) Hiệu năng đa chế độ (*Soak · Spike · Open-Model Stress*)**, **(2) Độ trễ xử lý sự kiện bất đồng bộ qua Transactional Outbox & Kafka trên 3 nhánh Consumer**, **(3) Độ tin cậy & khả năng chịu lỗi (*Chaos Engineering `R1 → R7`*)**, và **(4) Khả năng mở rộng ngang trên Kubernetes (*1 Replica → Scale cố định → Dynamic HPA*)**.

| Mã yêu cầu (BRD) | Tiêu chí chấp nhận | Kết quả thực nghiệm | Trạng thái | Nguồn bằng chứng gốc |
| :--- | :--- | :--- | :---: | :--- |
| **`NFR-PER-001`** *(Hiệu năng ổn định)* | `p95 ≤ 2,000 ms`, tỷ lệ thành công `≥ 99%` ở tải 100 VU kéo dài | `p95 = 335.49 ms` (`6.0×` tốt hơn SLA), thành công **`99.99%`** (`70,274 / 70,279`), drift sau 10 phút `+2.58%` | **PASS** | [soak-100vu-10m-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-summary.json) · [HTML](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-dashboard.html) |
| **`NFR-PER-002`** *(Độ trễ sự kiện 3 nhánh)* | `p95 ≤ 3,000 ms`, Kafka Consumer Lag xả về `0` | Fulfillment `p95 = 2,066 ms` (`8,951` mẫu), Audit `p95 = 1,575 ms` (`40,159` mẫu), Notification `p95 = 2,749 ms` (`1,323` mẫu); `Lag cuối = 0` | **PASS** *(kèm ghi chú contract)* | [soak-event-latency-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-event-latency-summary.json) · [Lag CSV](./phase-3-load-performance/01-soak-100vu-10m/soak-kafka-consumer-lag.csv) |
| **`NFR-PER-SPIKE`** *(Chịu tải đột biến)* | Tăng sốc `12.5×` (`20 → 250 VU`), không crash/OOM | **`100.00%`** thành công (`33,023 / 33,023`), `0` lỗi `5xx`, `0 / 15` container `OOMKilled` | **PASS** | [spike-250vu-summary.json](./phase-3-load-performance/02-spike-250vu/spike-250vu-summary.json) · [Health](./phase-3-load-performance/02-spike-250vu/spike-container-health.txt) |
| **`NFR-PER-STRESS`** *(Điểm gãy & Cách ly)* | Định lượng trần công suất 1 replica & Bulkhead Isolation | Knee Point `~143 RPS`, Trần bền vững `~159 iter/s`, Hard Saturation `~197 RPS` (`23,856 dropped`); 6/7 service giữ `p95 ≤ 209 ms` | **ĐẠT MỤC TIÊU ĐO** | [stress-300vu-summary.json](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-300vu-summary.json) · [Stats CSV](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-docker-stats.csv) |
| **`NFR-REL` (`R2`, `R3`)** *(Chịu lỗi hạ tầng)* | Không mất đơn khi Kafka sập 60s; zero-downtime khi Pod chết | `R2`: `692` đơn `0` lỗi `5xx`/`P2028`, xả sạch `1,384` event trong `4.4s`. `R3`: **`99.98%`** thành công (`21,939 / 21,943`) khi force-kill pod `order-service` | **PASS** | [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) · [r3-podkill-summary.json](./phase-5-k8s-scalability/04-chaos-r3-podkill/r3-podkill-summary.json) |
| **`BR-AI-006` (`R4`)** *(Tách biệt dịch vụ AI)* | Tắt cả 3 service AI không ảnh hưởng nghiệp vụ lõi | Core `POST /orders = 201`, `confirm = 200`, `audit = 200`; `/forecast/health = 502` (suy giảm minh bạch) | **PASS** | [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) |
| **`NFR-SEC-001` (`R5`)** *(Cách ly đa thuê bao)* | `0%` rò rỉ dữ liệu chéo giữa các tenant | **`204 / 204`** lượt truy cập chéo bị chặn (`403/404`), `leakedCount = 0` | **PASS** | [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) |
| **`NFR-DATA` (`R1`, `R6`, `R7`)** *(Toàn vẹn dữ liệu)* | Chống trùng lặp, chống giữ kho 1 phần, khóa lạc quan | `R1` (`50× → 1` đơn, `409`, `0/20` race); `R6` (`500` event trùng/đảo thứ tự → `1` bản ghi); `R7` (`noPartialReservation=true`, `[200, 409]`) | **PASS** | [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) |
| **`NFR-SCA`** *(Mở rộng ngang K8s)* | Scale-out & HPA cải thiện RPS, giảm lỗi & đạt SLA ở 200 VU | Mức 1 (`99.7 RPS / 8.25% err / p95 2.43s` FAIL) → Mức 3 HPA (`146.92 RPS / 0.34% err / p95 1.40s` **PASS**, `+47.4%` RPS, lỗi giảm `24.3×`) | **PASS** | [PHASE-5-SUMMARY.md](./phase-5-k8s-scalability/PHASE-5-SUMMARY.md) · [HPA CSV](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-timeline.csv) |

---

## 2. Môi Trường Thực Nghiệm, Thiết Kế Tải & Phương Pháp Luận

### 2.1 Cấu hình phần cứng và phần mềm
Nguồn cấu hình tự động thu thập: [environment.json](./environment.json).

- **Máy chủ thực nghiệm:** Intel Core i7-12700H (`14` nhân vật lý / `20` luồng logic), `31.7 GB RAM`, Windows 11 (`win32 10.0.26300`) + WSL2 (`cgroup v2`).
- **Môi trường Phase 3 & Phase 4:** Docker Compose `logix-stack` (15 container: PostgreSQL 17 `max_connections=300`, Apache Kafka 4.1.1 KRaft `7 topics × 6 partitions`, Redis 7, `api-gateway`, 8 NestJS services, 3 FastAPI AI services).
- **Môi trường Phase 5:** Docker Desktop Kubernetes `v1.35.5` (`desktop-control-plane`), namespace `logix`, đã cài `metrics-server`, `api-gateway` mở qua `LoadBalancer` (`localhost:3000`), `postgres-0` (`4000m CPU / 2Gi RAM`), `kafka-0` (`2000m CPU / 1536Mi RAM`).
- **Công cụ bắn tải & đo đạc:** `Grafana k6` (`grafana/k6:latest`, xuất trực tiếp HTML Web Dashboard + JSON summary) kết hợp 4 collector viết bằng Node.js ([collect-event-latency.mjs](../../../scripts/load-test/collect-event-latency.mjs), [collect-kafka-lag.mjs](../../../scripts/load-test/collect-kafka-lag.mjs), [collect-k8s-hpa.mjs](../../../scripts/load-test/collect-k8s-hpa.mjs), [reliability-chaos-suite.mjs](../../../scripts/load-test/reliability-chaos-suite.mjs)).

### 2.2 Bộ dữ liệu kiểm thử & Phân bổ lưu lượng (Workload Mix)
- **Dữ liệu đa thuê bao cô lập (`qa.load.*`):** 4 Tenant độc lập (`QA_LOAD_A`, `QA_LOAD_B`, `QA_LOAD_C`, `QA_LOAD_D`), 8 kho hàng, 40 SKU sẵn tồn (`5,000,000`/SKU) + 4 SKU tồn kho bằng `0` (kích hoạt sự kiện `OrderPendingStock` và kịch bản All-or-Nothing Rollback), 80 khách hàng (địa chỉ `SHIPPING`) + 4 địa chỉ `BILLING`-only, 4 xe/tài xế/chuyến mẫu ([seed-load-fixtures.mjs](../../../scripts/load-test/seed-load-fixtures.mjs)).
- **Phân bổ nghiệp vụ 7 service lõi ([k6-common.js](../../../scripts/load-test/k6-common.js)):** Hỗn hợp đọc/ghi sát thực tế vận hành B2B gồm `POST /api/v1/orders` (tạo đơn + gọi snapshot Master Data + ghi Outbox), `POST /api/v1/orders/:id/confirm` (giữ tồn kho đồng bộ qua Inventory + ghi Outbox `OrderConfirmed` / ~2% `OrderPendingStock`), `GET /orders`, `GET /orders/:id`, `GET /shipments`, `GET /inventory/balances`, `GET /trips`, `GET /audit-logs`, `GET /notifications`, `GET /products`, `GET /customers`.
- **Phương pháp luận chống sai lệch *Coordinated Omission*:** Các bài Soak/Spike/Scale-out sử dụng mô hình vòng kín (*closed-loop `VUs`*) có `sleep` giả lập người dùng thực; riêng bài **Stress/Breakpoint (Bài 1C)** nâng cấp sang mô hình mở (**Open-Model `ramping-arrival-rate`**) ép tốc độ đến cố định `50 → 350 RPS` (`maxVUs = 500`, không `sleep`) nhằm loại bỏ hiện tượng công cụ tự chậm theo server, qua đó định lượng chính xác điểm bão hòa cứng (*Hard Saturation*).

---

## 3. Bằng Chứng Tối Ưu Kiến Trúc Trước & Sau (Phase 1 & Outbox Tuning)

Trước khi chạy các bài kiểm thử chính thức, quá trình đo sơ bộ đã phát hiện 4 nút cổ chai nghiêm trọng ở mã nguồn và cấu hình hạ tầng. Việc khắc phục có kiểm chứng tạo ra cải thiện định lượng rõ rệt:

| Hạng mục tối ưu | Nguyên nhân gốc trước tối ưu | Giải pháp áp dụng | Kết quả định lượng Trước → Sau | Nguồn bằng chứng |
| :--- | :--- | :--- | :--- | :--- |
| **1. Gateway Keep-Alive & Timeout** | Thiếu HTTP agent dùng lại kết nối + timeout không giới hạn | Dùng chung Keep-Alive agent (`proxy-agent.ts`), `proxyTimeout = 15,000 ms`, `@SkipThrottle` cho `/health` | `POST /orders p95` giảm từ `3,976 ms` → **`492.46 ms`** (**nhanh hơn 8.1×**); `http_req_connecting p95 = 0 ms` | [soak-100vu-10m-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-summary.json) |
| **2. Kafka Producer Budget & Outbox `break`** | `OutboxRelay` dùng `continue` khi broker sập, giữ interactive transaction Prisma vượt `10s` → lỗi `P2028` | `sendWithBudget` giới hạn `3,000 ms`, đổi `continue → break` trong `OutboxRelay.flush()` (cả NestJS & Python `agent-service`) | `R2` (Kafka pause `60s`): **`0` lỗi `P2028`**, **`0` lỗi `5xx`** trên `692` đơn xác nhận liên tục | [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) |
| **3. PostgreSQL Pool & `max_connections`** | Mặc định `max_connections = 100` quá nhỏ cho 11 DB × nhiều replica | Chuẩn hóa `resolvePrismaPgConfig` cho 8 `PrismaService` + nâng Postgres `max_connections = 300` | Không phát sinh lỗi cạn connection pool ở cả Stress `500 VUs` lẫn K8s HPA `4` pod `order-service` | [environment.json](./environment.json) · [level3-hpa-summary.json](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-summary.json) |
| **4. Outbox Polling Throughput** | `OUTBOX_INTERVAL_MS=1000`, `BATCH_SIZE=50` giới hạn trần xả `50 events/s` < tốc độ sinh `~83 events/s` → đuôi nghẽn `~105s` | Tinh chỉnh `OUTBOX_INTERVAL_MS=150`, `OUTBOX_BATCH_SIZE=200` (trần xả `1,333 events/s`) | Fulfillment `p50`: `66,547 ms` → **`498 ms`** (**133.6×**); `p95`: `104,923 ms` → **`2,066 ms`** (**50.8×**); Audit `p95`: `101,375 ms` → **`1,575 ms`** (**64.4×**) | [soak-event-latency-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-event-latency-summary.json) · [PHASE-3-SUMMARY.md](./phase-3-load-performance/PHASE-3-SUMMARY.md) |

---

## 4. Phần A — Kiểm Thử Hiệu Năng Đa Chế Độ & Độ Trễ Sự Kiện 3 Nhánh (Phase 3)

Chi tiết đầy đủ nằm tại [PHASE-3-SUMMARY.md](./phase-3-load-performance/PHASE-3-SUMMARY.md).

### 4.1 Bài 1A — Soak Test (`100 VU × 10 phút` liên tục)
Nguồn: [soak-100vu-10m-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-summary.json) · [soak-100vu-10m-dashboard.html](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-dashboard.html).

- **Tổng quan:** `70,279` HTTP requests (`116.92 RPS`), tỷ lệ thành công **`99.99%`** (`5` lỗi `5xx` thoáng qua = `0.0071%`), độ trễ tổng hợp `avg = 122.46 ms`, `p50 = 105.13 ms`, **`p95 = 335.49 ms`** (`6.0×` thấp hơn ngưỡng `2,000 ms`), `max = 1,610 ms`.
- **Kiểm chứng không rò rỉ tài nguyên (*Zero Latency Drift*):** `p95` cửa sổ 3 phút đầu (`soak_early_window_ms`) là **`328.11 ms`**, cửa sổ 3 phút cuối (`soak_late_window_ms`) là **`336.59 ms`** — độ trôi chỉ **`+2.58%`**, chứng minh hệ thống không rò rỉ bộ nhớ, không tích tụ khóa DB hay suy giảm hiệu năng khi chạy dài hạn.
- **Độ trễ `p95` từng phân hệ (7/7 phân hệ đều `< 500 ms`):** `POST /orders` (`492.46 ms`), `POST /orders/:id/confirm` (`406.46 ms`), `GET /audit-logs` (`355.70 ms`), `GET /orders` (`316.52 ms`), `GET /shipments` (`252.12 ms`), `GET /orders/:id` (`139.60 ms`), `Master Data` (`48.94 ms`), `Inventory` (`43.42 ms`), `Transport` (`33.97 ms`), `Notification` (`28.85 ms`).

### 4.2 Độ trễ xử lý sự kiện bất đồng bộ 3 nhánh (`NFR-PER-002`)
Nguồn: [soak-event-latency-summary.json](./phase-3-load-performance/01-soak-100vu-10m/soak-event-latency-summary.json) · [soak-event-latency-3branches.csv](./phase-3-load-performance/01-soak-100vu-10m/soak-event-latency-3branches.csv) · [soak-kafka-consumer-lag.csv](./phase-3-load-performance/01-soak-100vu-10m/soak-kafka-consumer-lag.csv).

| Nhánh Consumer | Luồng đo | Số mẫu | `min` (ms) | `p50` (ms) | **`p95` (ms)** | `p99` (ms) | `max` (ms) | Max Kafka Lag | Lag cuối phiên |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Fulfillment** | `OrderConfirmed → ShipmentCreated` | **8,951** | 49 | 498 | **2,066** | 3,215 | 5,703 | **45** | **0** |
| **Audit** | `occurred_at → audit.ingested_at` | **40,159** | 9 | 225 | **1,575** | 2,757 | 5,698 | **35** | **0** |
| **Notification** | `OrderPendingStock → inbox.processed_at` | **1,323** | 146 | 569 | **2,749** | 3,645 | 5,595 | **5** | **0** |

Cả **3/3 nhánh** đều đạt chuẩn `p95 ≤ 3,000 ms` và toàn bộ các consumer group đang hoạt động đều có `peakLag ≤ 45`, xả sạch về **`0`** ngay khi dừng tải.

### 4.3 Bài 1B — Spike Test (`20 → 250 → 20 VU` trong 5 phút)
Nguồn: [spike-250vu-summary.json](./phase-3-load-performance/02-spike-250vu/spike-250vu-summary.json) · [spike-250vu-dashboard.html](./phase-3-load-performance/02-spike-250vu/spike-250vu-dashboard.html) · [spike-container-health.txt](./phase-3-load-performance/02-spike-250vu/spike-container-health.txt).

- Tăng sốc `12.5×` lượng người dùng trong 30 giây: **`33,023 / 33,023`** requests thành công (**`100.00%`**, `0` lỗi `5xx`), `109.85 RPS`, `p50 = 61.31 ms`, `p95 = 2,830 ms`, `0 / 15` container `OOMKilled` hoặc restart. 6/7 phân hệ giữ `p95 < 72 ms`; tải ghi tập trung vào `order-service` (`POST /orders p95 = 3,930 ms`).

### 4.4 Bài 1C — Open-Model Stress / Breakpoint (`ramping-arrival-rate` `50 → 350 RPS`, `7m30s`)
Nguồn: [stress-300vu-summary.json](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-300vu-summary.json) · [stress-300vu-dashboard.html](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-300vu-dashboard.html) · [stress-docker-stats.csv](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-docker-stats.csv).

- **Đường cong công suất & Định luật Little (1 replica):**
  - `Stage 1–2 (50 → 100 RPS)`: Tuyến tính (`avgVUs = 2–4`).
  - **Knee Point (`2m52s @ ~143 RPS`):** Số VU đang chờ vượt mốc `50`, bắt đầu hình thành hàng đợi.
  - **Peak Sustainable Capacity (`Stage 4`):** Trần thông lượng đạt **`~159 iter/s`** (`~165 HTTP RPS`).
  - **Hard Saturation / Breaking Point (`3m57s @ ~197 RPS`):** Chạm trần `500 / 500 VUs`. Từ `200 → 350 RPS`, thông lượng đi ngang ở `152–157 iter/s`, phát sinh **`23,856 dropped_iterations`**, `p95` vọt lên **`7,170 ms`**, và xuất hiện **`51` lỗi `5xx` (`0.08%`)** — **100% tập trung tại `order-service`**.
- **Chứng minh Cách ly sự cố (*Bulkhead Isolation*):** Ngay khi `order-service` bão hòa nặng (`POST /orders p95 = 7,800 ms`, `CPU = 130.3%` — bão hòa event-loop Node.js; `postgres` `CPU = 697.5%`; `kafka` `CPU = 288.7%`), cả **6 phân hệ còn lại vẫn giữ `0` lỗi và độ trễ `p95` rất thấp** (`Notification 20.54 ms`, `Transport 24.50 ms`, `Inventory 31.04 ms`, `Master Data 44.23 ms`, `Fulfillment 133.51 ms`, `Audit 209.14 ms`), `15/15` container `OOMKilled = false`.

---

## 5. Phần B — Kiểm Thử Độ Tin Cậy & Kỹ Thuật Hỗn Loạn (Phase 4 & `R3`: `R1 → R7`)

Nguồn: [reliability-chaos-results.json](./phase-4-reliability-chaos/reliability-chaos-results.json) · [PHASE-4-SUMMARY.md](./phase-4-reliability-chaos/PHASE-4-SUMMARY.md) · [phase4-container-health.txt](./phase-4-reliability-chaos/phase4-container-health.txt) · [r3-podkill-summary.json](./phase-5-k8s-scalability/04-chaos-r3-podkill/r3-podkill-summary.json) · [r3-podkill-events.txt](./phase-5-k8s-scalability/04-chaos-r3-podkill/r3-podkill-events.txt).

| Mã | Kịch bản kiểm thử | Kết quả | Bằng chứng định lượng & Ý nghĩa kiến trúc |
| :--- | :--- | :---: | :--- |
| **`R1`** | Idempotency (`50×` đồng thời) · Payload Conflict (`409`) · `20×` Race (`Cancel` vs `Confirm`) | **PASS** | `50` request đồng thời cùng `Idempotency-Key` chỉ tạo đúng **`1`** đơn; đổi body cùng key trả **`409 Conflict`**; `20` cuộc đua `Cancel/Confirm` có **`0`** ca cả hai cùng thành công. |
| **`R2`** | Đóng băng Kafka (`docker pause`) `60s` dưới tải ghi liên tục 10 luồng & Tự hồi phục | **PASS** | **`692`** đơn xác nhận thành công trong lúc Kafka đóng băng; **`0`** lỗi `5xx`; **`0`** lỗi `Prisma P2028`; **`1,384`** sự kiện lưu an toàn tại `orders.outbox_events` và tự xả sạch về **`0`** trong **`4,399 ms`** (`4.4s`) sau khi `unpause`. |
| **`R3`** | Kubernetes Pod Kill (`--grace-period=0 --force` 1 pod `order-service`) giữa tải `100 VU × 3m` | **PASS** | **`21,939 / 21,943`** req thành công (**`99.98%`**), `121.03 RPS`, `p50 = 54.70 ms`, **`p95 = 344.65 ms`**. Chỉ đúng `4` request đang bay (`0.018%`) bị rớt ngay tích tắc kill; ReplicaSet tạo pod mới trong `< 1s`, pod sống sót gánh trọn lưu lượng. |
| **`R4`** | Tắt hoàn toàn cả 3 FastAPI AI services (`agent`, `forecast`, `route-optimizer`) | **PASS** | Nghiệp vụ lõi hoạt động bình thường (`POST /orders = 201`, `confirm = 200`, `audit = 200`); endpoint AI trả `502` minh bạch theo `BR-AI-006`. |
| **`R5`** | Cách ly đa thuê bao đồng thời giữa 4 Tenant (`QA_LOAD_A..D`) | **PASS** | **`204 / 204`** lượt truy cập chéo bị chặn (`403/404`), `leakedCount = 0` (`NFR-SEC-001`). |
| **`R6`** | Bão `500` sự kiện trùng `eventId` & đảo ngược thứ tự `aggregateVersion (500 → 1)` | **PASS** | Bơm trực tiếp 500 bản tin vào topic `logix.order.events.v1` → `audit.audit_logs` chỉ ghi duy nhất **`1`** bản ghi (chống lặp & mất thứ tự ở tầng consumer). |
| **`R7`** | Multi-SKU All-or-Nothing Rollback · Invalid `BILLING` Address · Optimistic Lock (`409`) | **PASS** | Đơn 2 SKU (1 đủ + 1 thiếu) → `PENDING_STOCK`, **`noPartialReservation = true`**; địa chỉ `BILLING` → **`422`**, **`0`** đơn mồ côi; `2× PATCH` đồng thời cùng `version` → **`[200, 409]`**. |

---

## 6. Phần C — Đánh Giá Khả Năng Mở Rộng Ngang Trên Kubernetes (Phase 5)

Nguồn: [PHASE-5-SUMMARY.md](./phase-5-k8s-scalability/PHASE-5-SUMMARY.md) · [L1 JSON](./phase-5-k8s-scalability/01-level1-single-replica/level1-1rep-summary.json) · [L2 JSON](./phase-5-k8s-scalability/02-level2-manual-scaleout/level2-scaleout-summary.json) · [L3 JSON](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-summary.json) · [HPA CSV](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-timeline.csv).

### 6.1 Đối chiếu 3 mức triển khai trên cùng tải đỉnh `200 VU × 6 phút`

| Chỉ số | Mức 1 (`1 replica`) | Mức 2 (`order=3, gw/inv/ful=2`) | Mức 3 (**Dynamic HPA `1→4 / 1→3`**) | Cải thiện (Mức 3 vs Mức 1) |
| :--- | ---: | ---: | ---: | :--- |
| Tổng số HTTP requests | 35,975 | 50,139 | **52,947** | **+47.2%** |
| Thông lượng TB (RPS) | 99.70 req/s | 139.13 req/s | **146.92 req/s** | **+47.4%** |
| Tỷ lệ thành công (`checks`) | 91.74% *(FAIL `< 99%`)* | 96.92% | **99.65%** *(PASS `≥ 99%`)* | **+7.91 điểm %** |
| Số lỗi HTTP (`5xx`/timeout) | 2,968 (`8.25%`) | 1,543 (`3.07%`) | **185 (`0.34%`)** | **Giảm 24.3×** |
| Độ trễ tổng hợp `p50` / **`p95`** | `169.45 ms` / `2,430 ms` *(FAIL)* | `73.29 ms` / **`1,380 ms`** *(PASS)* | `109.41 ms` / **`1,400 ms`** *(PASS)* | **`p95` giảm 42.4%** |
| `GET /orders/:id` (`p95`) | 1,850 ms | 706.4 ms | **448.8 ms** | **Giảm 75.7%** |
| `GET /inventory/balances` (`p95`) | 894.7 ms | 724.5 ms | **285.6 ms** | **Giảm 68.1%** |

### 6.2 Phản ứng tự động của HPA & Phân tích theo Định luật Amdahl
- **Tốc độ phản ứng HPA ([level3-hpa-timeline.csv](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-timeline.csv)):** Ngay khi tải dâng lên `120 → 200 VU`, cả 4 HPA tự động bung từ `1 replica` lên tối đa trong vòng **27–85 giây** (`inventory-service: 1→3` trong `27s`, `order-service: 1→3→4` trong `58s`, `fulfillment-service: 1→2→3` trong `58s`, `api-gateway: 1→2→3` trong `85s`).
- **Hiệu ứng Định luật Amdahl:** Dù tầng ứng dụng *stateless* mở rộng gấp `3–4×`, thông lượng chỉ tăng **`+47.4%`** (không tuyến tính `4×`) do **tầng Database vẫn là 1 instance PostgreSQL vật lý duy nhất (`postgres-0`)** chia sẻ chung cho 11 database logic (kèm chia sẻ CPU vật lý trên 1 node Docker Desktop K8s). Kết quả này khẳng định chính xác ranh giới mở rộng tiếp theo của hệ thống nằm ở tầng lưu trữ.

---

## 7. Các Phát Hiện Lỗi Thực Tế & Bài Học Vận Hành (Scientific Honesty)

Quá trình kiểm thử tải và hỗn loạn đã phát hiện **3 vấn đề kỹ thuật thực tế có giá trị cao** cần xử lý ở vòng hoàn thiện sản phẩm:


1. **Ngưỡng `startupProbe` chặt khi khởi động lạnh dưới tải cao (`R3`):** Trong bài `R3 Pod Kill`, pod thay thế `order-service-c8d68dbd5-pdg86` được tạo sau `< 1s` nhưng do CPU đang bận gánh `100 VU`, thời gian khởi động vượt ngưỡng `startupProbe` (`12 × 5s = 60s`) và bị kubelet restart 1 lần. Khuyến nghị nâng `failureThreshold` lên `20` (`100s`).
2. **Consumer group tồn dư không hoạt động trong Kafka:** File [soak-kafka-consumer-lag.csv](./phase-3-load-performance/01-soak-100vu-10m/soak-kafka-consumer-lag.csv) ghi nhận group cũ `logix-order-service.pending` không còn active consumer nên giữ lag `59,171` (không ảnh hưởng đến luồng thật, nhưng nên dọn sạch consumer group cũ trên production để tránh cảnh báo giám sát giả).

---

## 8. Giới Hạn Thực Nghiệm (Threats to Validity)

Để đảm bảo tính khách quan khoa học khi diễn giải kết quả, cần lưu ý 4 giới hạn môi trường:
1. **Công cụ bắn tải (k6) chạy chung máy chủ vật lý với SUT:** Tranh chấp CPU giữa k6, 15 container/pod và PostgreSQL trên cùng laptop i7-12700H khiến các con số RPS tuyệt đối (`~159 iter/s` 1 replica, `146.92 RPS` HPA 200 VU) mang tính **bảo thủ** so với cụm cloud đa-node có load generator tách riêng.
2. **Độ trễ mạng `localhost` (`WAN RTT ≈ 0 ms`) và HTTP nội bộ:** Bài đo phản ánh chính xác năng lực tầng Gateway/App/DB/Kafka; khi triển khai Internet thật với HTTPS (TLS Termination tại Ingress/CDN), độ trễ đầu cuối phía người dùng sẽ cộng thêm `~20–80 ms` WAN RTT và `~1–3 ms` TLS overhead.
3. **Tách biệt Database ở mức logic, chưa tách vật lý:** 11 database cùng chạy trên 1 instance `postgres-0`, chịu hiệu ứng *Noisy Neighbor* khi ghi nặng đồng thời.
4. **Phạm vi kiểm chứng sâu ở `R2` và `R5`:** `R2` xác nhận xả sạch `1,384` bản ghi tại `orders.outbox_events` sau `4.4s` (phía producer) nhưng chưa đối chiếu ngược số lượng `692` shipment ở downstream; `R5` kiểm tra `204` lượt đọc chéo tenant (`GET /orders/:id`), có thể mở rộng thêm mutation chéo (`POST /confirm`, `POST /cancel`) ở giai đoạn security audit chuyên sâu.

---

## 9. Khuyến Nghị Tối Ưu Cho Triển Khai Production

1. **Tầng Database (ưu tiên số 1 sau khi tầng App đã scale ngang tốt):**
   - **Tách vật lý Database-per-Service:** Đưa `logix_order` + `logix_inventory` và `logix_audit` ra các PostgreSQL instance độc lập (không cần sửa code do đã tách logic chuẩn từ đầu).
   - **Connection Pooling (`PgBouncer` — Transaction Pooling)** + **Read Replica** để tách lưu lượng `GET` danh sách/thống kê khỏi Primary.
   - **Partial Index (`WHERE published_at IS NULL`)** trên `orders.outbox_events`, tự động dọn/partition theo tháng cho `audit.audit_logs` và `outbox_events`, kết hợp **Redis Look-Aside Cache** cho Master Data (`Customer`, `Product`, `Warehouse`).
2. **Tầng Kubernetes & Độ sẵn sàng:**
   - Áp dụng **HPA** ([hpa-scaleout.yaml](../../../infrastructure/k8s/overlays/local/hpa-scaleout.yaml)) kèm **PodDisruptionBudget (`minAvailable: 1`)** và nâng `startupProbe.failureThreshold: 20` cho các service nặng.
   - Bổ sung giám sát tự động **Prometheus + Grafana** theo dõi `http_req_duration p95`, `orders.outbox_events` pending count và Kafka Consumer Lag.

---

## 10. Phụ Lục: Danh Mục Bằng Chứng & Khả Năng Tái Lập

Toàn bộ quy trình có thể tái lập 100% bằng bộ 11 script trong `scripts/load-test/`:
- **Môi trường chuẩn:** [environment.json](./environment.json)
- **Phase 3 (Load Performance):** [PHASE-3-SUMMARY.md](./phase-3-load-performance/PHASE-3-SUMMARY.md) · [Soak HTML](./phase-3-load-performance/01-soak-100vu-10m/soak-100vu-10m-dashboard.html) · [Spike HTML](./phase-3-load-performance/02-spike-250vu/spike-250vu-dashboard.html) · [Stress HTML](./phase-3-load-performance/03-stress-breakpoint-300vu/stress-300vu-dashboard.html)
- **Phase 4 (Chaos & Reliability):** [PHASE-4-SUMMARY.md](./phase-4-reliability-chaos/PHASE-4-SUMMARY.md) · [JSON](./phase-4-reliability-chaos/reliability-chaos-results.json) · [Health](./phase-4-reliability-chaos/phase4-container-health.txt)
- **Phase 5 (K8s Scalability & `R3`):** [PHASE-5-SUMMARY.md](./phase-5-k8s-scalability/PHASE-5-SUMMARY.md) · [L1 HTML](./phase-5-k8s-scalability/01-level1-single-replica/level1-1rep-dashboard.html) · [L2 HTML](./phase-5-k8s-scalability/02-level2-manual-scaleout/level2-scaleout-dashboard.html) · [L3 HPA HTML](./phase-5-k8s-scalability/03-level3-hpa-autoscale/level3-hpa-dashboard.html) · [R3 Pod Kill HTML](./phase-5-k8s-scalability/04-chaos-r3-podkill/r3-podkill-dashboard.html)
