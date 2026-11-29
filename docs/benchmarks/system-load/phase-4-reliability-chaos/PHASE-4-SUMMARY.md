# Báo Cáo Chi Tiết Phase 4 — Kiểm Thử Độ Tin Cậy & Hỗn Loạn (Chaos Engineering & Reliability `R1 → R7`)

- **Ngày thực thi:** 2026-11-29 (`07:18:31Z` / `14:18:31 +07:00`)
- **Môi trường:** `logix-stack` (Docker Compose full 15 container: PostgreSQL 17 `max_connections=300`, Apache Kafka 4.1.1 `6 partitions/topic`, Redis 7, API Gateway, 8 NestJS services, 3 FastAPI AI services; `OUTBOX_INTERVAL_MS=150`, `OUTBOX_BATCH_SIZE=200`, `KAFKA_PRODUCER_SEND_TIMEOUT_MS=3000`)
- **Công cụ thực thi:** [reliability-chaos-suite.mjs](../../../../scripts/load-test/reliability-chaos-suite.mjs)
- **Kết quả tổng hợp:** **PASS 6/6 kịch bản Docker Compose (`100%`)** *(kịch bản `R3 — Kubernetes Pod Kill` được thực thi ở Phase 5 trên cụm K8s `≥ 2 replicas`)*

---

## 1. Cấu Trúc Thư Mục Bằng Chứng Phase 4

- [PHASE-4-SUMMARY.md](./PHASE-4-SUMMARY.md) — Báo cáo tổng hợp chi tiết từng kịch bản `R1 → R7`
- [reliability-chaos-results.json](./reliability-chaos-results.json) — Dữ liệu JSON gốc toàn bộ 6 kịch bản
- [phase4-container-health.txt](./phase4-container-health.txt) — Trạng thái hồi phục `healthy` & `OOMKilled=false` của toàn bộ 15 container sau chaos

---

## 2. Bảng Tổng Hợp Kết Quả (`R1 → R7`)

| Mã | Kịch bản kiểm thử | Chuẩn đối chiếu | Kết quả | Bằng chứng định lượng thực tế |
| :--- | :--- | :--- | :---: | :--- |
| **`R1`** | High-Concurrency Idempotency (`50×`), Payload Conflict (`409`) & `20×` Race (`Cancel` vs `Confirm`) | `NFR-DATA` / Idempotency | **PASS** | `50` req đồng thời cùng `Idempotency-Key` → đúng **`1`** đơn; đổi payload → **`409 Conflict`**; `20` cuộc đua `Cancel/Confirm` → **`0`** ca cả hai cùng thắng |
| **`R2`** | Extended Kafka Broker Outage (`60s` pause) dưới tải ghi liên tục & Tự phục hồi Outbox | `NFR-REL` / Outbox Pattern | **PASS** | **`692`** đơn xác nhận thành công trong lúc Kafka đóng băng; **`0`** lỗi `5xx`; **`0`** lỗi `Prisma P2028`; **`1,384`** sự kiện lưu an toàn tại Outbox; tự xả sạch về **`0`** chỉ trong **`4,399 ms`** (`4.4s`) sau khi `unpause` |
| **`R3`** | Kubernetes Pod Kill Chaos giữa tải 100 VU (`≥ 2 replicas`) | `NFR-REL` / HA | *Phase 5 (K8s)* | Thực thi trên cụm Kubernetes ở Phase 5 |
| **`R4`** | AI Services Complete Blackout Fallback (tắt cả 3 service AI đồng thời) | `BR-AI-006` | **PASS** | `POST /orders = 201`, `POST /orders/:id/confirm = 200`, `GET /audit-logs = 200`; `/api/v1/forecast/health = 502` (suy giảm minh bạch, không kéo sập nghiệp vụ lõi) |
| **`R5`** | 4-Tenant Isolation Under Concurrent Load (`204` cross-tenant probes) | `NFR-SEC-001` | **PASS** | **`204 / 204`** lượt truy cập chéo tenant bị chặn (`403/404`); **`0`** ca rò rỉ dữ liệu (`leakedCount = 0`) |
| **`R6`** | Out-of-Order & Duplicate Event Storm (`500` sự kiện trùng `eventId`, đảo ngược `version 500 → 1`) | `NFR-DATA` / Event Idempotency | **PASS** | Bơm thẳng **`500`** bản tin trùng lặp + đảo thứ tự vào Kafka → `audit.audit_logs` chỉ ghi duy nhất **`1`** bản ghi |
| **`R7`** | Transaction Atomicity Rollback, All-or-Nothing Stock Rollback & Optimistic Lock (`409`) | `NFR-DATA` / ACID | **PASS** | Multi-SKU thiếu 1 món → `PENDING_STOCK`, **`noPartialReservation = true`**; địa chỉ `BILLING` → **`422`**, **`0`** đơn mồ côi; `2× PATCH` đồng thời cùng `version` → **`[200, 409]`** |

---

## 3. Phân Tích Ý Nghĩa Kỹ Thuật Nổi Bật Cho Báo Cáo

1. **Chứng minh trực tiếp hiệu quả bản vá Phase 1 trong kịch bản `R2` (Kafka Outage 60 giây):**
   - Trong suốt 60 giây Kafka bị đóng băng hoàn toàn (`docker pause`), hệ thống vẫn xử lý mượt **692 đơn hàng** với **`0` lỗi `5xx`** và **`0` lỗi `Prisma P2028`** (khác biệt hoàn toàn so với lỗi treo interactive transaction 10s trước khi sửa `KafkaProducerService` timeout `3,000 ms` và cơ chế `break` trong `OutboxRelay`).
   - Ngay khi Kafka sống lại (`docker unpause`), toàn bộ **1,384 sự kiện** đang xếp hàng trong `orders.outbox_events` được xả sạch về `0` chỉ sau **4.4 giây** (`4,399 ms`) nhờ cấu hình `OUTBOX_INTERVAL_MS=150` và `OUTBOX_BATCH_SIZE=200`.
2. **Chứng minh tính toàn vẹn giao dịch & chống race condition (`R1`, `R6`, `R7`):**
   - Chống tạo đơn trùng ở mức độ tranh chấp cao (`50` request đồng thời → đúng `1` đơn), phát hiện xung đột payload (`409`), chặn hoàn toàn lỗi race giữa `Cancel` và `Confirm` (`0/20`).
   - Chống giữ kho một phần (*All-or-Nothing Stock Rollback*) và khóa lạc quan (*Optimistic Locking* `[200, 409]`) hoạt động chính xác 100%.
   - Consumer `audit-service` chống bão sự kiện trùng lặp và đảo thứ tự (`500 → 1` bản ghi duy nhất).
3. **Chứng minh kiến trúc tách biệt AI (`R4`) và cách ly đa thuê bao (`R5`):**
   - Tắt hoàn toàn cả 3 FastAPI AI services (`agent`, `forecast`, `route-optimizer`) không ảnh hưởng đến luồng Order / Inventory / Fulfillment / Audit (`201/200`), đồng thời trả mã `502` rõ ràng cho endpoint AI bị mất kết nối (`BR-AI-006`).
   - `204/204` lượt truy cập chéo giữa 4 tenant bị chặn tuyệt đối (`0%` rò rỉ).
4. **Sức khỏe hạ tầng hậu Chaos ([phase4-container-health.txt](./phase4-container-health.txt)):**
   - Sau toàn bộ quá trình `pause` Kafka và `stop/start` 3 service AI, **15/15 container** tự động hồi phục về trạng thái **`Up (healthy)`**, `OOMKilled = false`, `RestartCount = 0`.
