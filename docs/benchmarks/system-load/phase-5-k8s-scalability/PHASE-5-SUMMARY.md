# Báo Cáo Chi Tiết Phase 5 — Đánh Giá Khả Năng Mở Rộng Ngang Trên Kubernetes (Scale-out 3 Mức · HPA · `R3 Pod Kill`)

- **Ngày thực thi:** 2026-11-29
- **Môi trường:** **Docker Desktop Kubernetes (`v1.35.5`, `desktop-control-plane`)**, namespace `logix` (15 workloads: PostgreSQL 17 `4000m/2Gi`, Apache Kafka 4.1.1 `6 partitions/topic` `2000m/1536Mi`, Redis 7, 9 NestJS services, 3 FastAPI AI services; `metrics-server` kích hoạt đầy đủ; `OUTBOX_INTERVAL_MS=150`, `OUTBOX_BATCH_SIZE=200`)
- **Kịch bản tải chuẩn đối chiếu (Mức 1, 2, 3):** [k6-scaleout-compare.js](../../../../scripts/load-test/k6-scaleout-compare.js) — 6 phút liên tục (`1m → 30 VU`, `1m → 120 VU`, `3m → 200 VU`, `1m → 30 VU`) trên cùng tập 7 service lõi.
- **Kịch bản Chaos `R3`:** [k6-soak-100vu.js](../../../../scripts/load-test/k6-soak-100vu.js) (`100 VU × 3m`) kết hợp bắn chết nóng (`--grace-period=0 --force`) 1 pod `order-service` ngay giữa tải.

---

## 1. Cấu Trúc Thư Mục Bằng Chứng Phase 5

- **`01-level1-single-replica/`** *(Baseline `1 replica` cố định)*:
  - [level1-1rep-dashboard.html](./01-level1-single-replica/level1-1rep-dashboard.html) & [level1-1rep-summary.json](./01-level1-single-replica/level1-1rep-summary.json)
  - [level1-pods-telemetry.csv](./01-level1-single-replica/level1-pods-telemetry.csv) & [level1-pods-status.txt](./01-level1-single-replica/level1-pods-status.txt)
- **`02-level2-manual-scaleout/`** *(Scale ngang cố định: `order-service=3`, `api-gateway/inventory/fulfillment=2`)*:
  - [level2-scaleout-dashboard.html](./02-level2-manual-scaleout/level2-scaleout-dashboard.html) & [level2-scaleout-summary.json](./02-level2-manual-scaleout/level2-scaleout-summary.json)
  - [level2-pods-telemetry.csv](./02-level2-manual-scaleout/level2-pods-telemetry.csv) & [level2-pods-status.txt](./02-level2-manual-scaleout/level2-pods-status.txt)
- **`03-level3-hpa-autoscale/`** *(Dynamic HPA: `order-service 1→4 @ 60% CPU`, `api-gateway/inventory/fulfillment 1→3 @ 65% CPU`)*:
  - [level3-hpa-dashboard.html](./03-level3-hpa-autoscale/level3-hpa-dashboard.html) & [level3-hpa-summary.json](./03-level3-hpa-autoscale/level3-hpa-summary.json)
  - [level3-hpa-timeline.csv](./03-level3-hpa-autoscale/level3-hpa-timeline.csv) & [level3-hpa-final.txt](./03-level3-hpa-autoscale/level3-hpa-final.txt)
- **`04-chaos-r3-podkill/`** *(Kubernetes Pod Kill Chaos `R3` dưới tải 100 VU × 3m)*:
  - [r3-podkill-dashboard.html](./04-chaos-r3-podkill/r3-podkill-dashboard.html) & [r3-podkill-summary.json](./04-chaos-r3-podkill/r3-podkill-summary.json)
  - [r3-podkill-events.txt](./04-chaos-r3-podkill/r3-podkill-events.txt)

---

## 2. Bảng So Sánh 3 Mức Mở Rộng Ngang (Cùng 1 Kịch Bản Tải Đỉnh 200 VU × 6 Phút)

| Chỉ số hiệu năng | Mức 1: `1 replica` cố định | Mức 2: Scale cố định (`order=3, gw/inv/ful=2`) | Mức 3: **Dynamic HPA** (`order 1→4, gw/inv/ful 1→3`) | Mức cải thiện (Mức 3 vs Mức 1) |
| :--- | ---: | ---: | ---: | :--- |
| **Tổng số HTTP requests** | 35,975 | 50,139 | **52,947** | **+47.2%** |
| **Thông lượng TB (RPS)** | 99.70 req/s | 139.13 req/s | **146.92 req/s** | **+47.4%** |
| **Tỷ lệ thành công (`checks`)** | 91.74% *(FAIL `< 99%`)* | 96.92% | **99.65%** *(PASS `≥ 99%`)* | **+7.91 điểm %** |
| **Số lỗi HTTP (`http_req_failed`)** | 2,968 (`8.25%`) | 1,543 (`3.07%`) | **185 (`0.34%`)** | **Giảm 24.3×** |
| **Độ trễ tổng hợp `avg`** | 810.46 ms | 529.58 ms | **486.08 ms** | **Giảm 40.0%** |
| **Độ trễ tổng hợp `p50`** | 169.45 ms | **73.29 ms** | 109.41 ms | **Giảm 35.4%** |
| **Độ trễ tổng hợp `p95`** | 2,430 ms *(FAIL `> 2,000 ms`)* | **1,380 ms** *(PASS)* | **1,400 ms** *(PASS)* | **Giảm 42.4%** |
| `POST /orders` (`p50` / `p95`) | 1,310 ms / 3,190 ms | 609.6 ms / 2,900 ms | **498.7 ms / 2,900 ms** | `p50` giảm **61.9%** |
| `POST /orders/:id/confirm` (`p50` / `p95`) | 643.0 ms / 1,360 ms | **188.2 ms / 993.6 ms** | 277.2 ms / 1,000 ms | `p50` giảm **56.9%** |
| `GET /orders/:id` (`p50` / `p95`) | 717.2 ms / 1,850 ms | **40.4 ms / 706.4 ms** | 46.0 ms / **448.8 ms** | `p95` giảm **75.7%** |
| `GET /shipments` (`p95`) | 890.8 ms | 722.1 ms | **482.3 ms** | Giảm **45.9%** |
| `GET /inventory/balances` (`p95`) | 894.7 ms | 724.5 ms | **285.6 ms** | Giảm **68.1%** |

---

## 3. Diễn Biến Tự Động Mở Rộng (HPA Scaling Timeline — Mức 3)

Từ [level3-hpa-timeline.csv](./03-level3-hpa-autoscale/level3-hpa-timeline.csv) (lấy mẫu mỗi 5 giây trong suốt phiên):

| HPA Resource | Ngưỡng CPU mục tiêu | Chuyển đổi số Pod (`current/desired`) | Thời gian bung tới đỉnh | Đỉnh % CPU ghi nhận |
| :--- | :---: | :--- | :---: | ---: |
| **`order-service-hpa`** | `60%` (`1 → 4`) | `08:30:19 (1/1)` → `08:30:30 (1/3)` → `08:30:46 (3/3)` → `08:31:01 (3/4)` → **`08:31:17 (4/4)`** | **58 giây** | 376% |
| **`api-gateway-hpa`** | `65%` (`1 → 3`) | `08:30:19 (1/1)` → `08:31:01 (1/2)` → `08:31:17 (2/2)` → `08:31:33 (2/3)` → **`08:31:44 (3/3)`** | **85 giây** | 399% |
| **`inventory-service-hpa`** | `65%` (`1 → 3`) | `08:30:19 (1/1)` → `08:30:30 (1/3)` → **`08:30:46 (3/3)`** | **27 giây** | 486% |
| **`fulfillment-service-hpa`** | `65%` (`1 → 3`) | `08:30:19 (1/1)` → `08:30:46 (1/2)` → `08:31:01 (2/3)` → **`08:31:17 (3/3)`** | **58 giây** | 420% |

> [!IMPORTANT]
> **Ý nghĩa kiến trúc của bảng so sánh 3 mức:**
> 1. **Ở Mức 1 (`1 replica`):** Dưới tải 200 VU, `api-gateway` và `order-service` bị quá tải (kèm `1` lần restart `api-gateway`), khiến tỷ lệ lỗi lên tới `8.25%` và `p95 = 2,430 ms` (không đạt SLA `≤ 2,000 ms`).
> 2. **Ở Mức 2 (Scale cố định):** Chỉ cần tăng `order-service` lên `3` và `api-gateway/inventory/fulfillment` lên `2`, thông lượng lập tức tăng **+39.6%**, `p95` rơi sâu xuống **`1,380 ms`** (đạt SLA), tỷ lệ lỗi giảm hơn 62%.
> 3. **Ở Mức 3 (Dynamic HPA):** HPA phản ứng nhanh trong **27–85 giây**, tự bung `order-service` lên `4` pod và 3 service còn lại lên `3` pod — đẩy thông lượng lên cao nhất (**`146.92 RPS`, +47.4%**) và kéo tỷ lệ lỗi từ `8.25%` xuống chỉ còn **`0.34%`** (đạt **`99.65%`**, vượt chuẩn BRD `≥ 99%`).
> 4. **Giới hạn tiệm cận (Amdahl's Law):** Khi ứng dụng đã mở rộng lên 3–4 pod, nút cổ chai tiếp theo dịch chuyển xuống **PostgreSQL đơn-node (`postgres-0`)**, giải thích vì sao tốc độ tăng RPS đạt `+47.4%` chứ không tăng tuyến tính 4× (cơ sở khoa học cho khuyến nghị Read Replica / Connection Pooler PgBouncer ở giai đoạn production).

---

## 4. Kết Quả Kịch Bản Chaos `R3` — Kubernetes Pod Kill Dưới Tải 100 VU (`NFR-REL`)

- **Thiết lập:** `order-service = 2 replicas`, `api-gateway = 2 replicas`; chạy tải liên tục `100 VU × 3 phút`.
- **Hành động gây lỗi:** Tại giây thứ ~65 (`08:38:02.607Z`), bắn chết nóng pod **`order-service-c8d68dbd5-pslvt`** bằng lệnh `kubectl -n logix delete pod ... --grace-period=0 --force`.
- **Kết quả đo từ [r3-podkill-summary.json](./04-chaos-r3-podkill/r3-podkill-summary.json) & [r3-podkill-events.txt](./04-chaos-r3-podkill/r3-podkill-events.txt):**

| Chỉ số `R3` | Kết quả đo thực tế | Đánh giá |
| :--- | ---: | :--- |
| Tổng số HTTP requests trong 3 phút | **21,943** (`121.03 RPS`) | Tải liên tục 100 VU |
| **Tỷ lệ thành công xuyên suốt sự cố Pod Kill** | **99.98%** (`21,939 / 21,943`) | **PASS — Gần như zero-downtime** |
| Số request đang bay (*in-flight*) bị rớt đúng lúc kill | **4** (`0.018%`: `3` `GET /orders`, `1` `POST /orders`) | 6/7 service còn lại & `POST /confirm`: **0 lỗi** |
| Độ trễ tổng hợp `p50` / **`p95`** | **54.70 ms** / **344.65 ms** | **PASS (`5.8×` nhanh hơn SLA `2,000 ms`)** |
| Phản ứng của Kubernetes ReplicaSet | Pod thay thế `order-service-c8d68dbd5-pdg86` được tạo ngay trong **`< 1 giây`** | Pod sống sót `order-service-c8d68dbd5-vwszl` gánh trọn 100% tải |

- **Ghi nhận kỹ thuật thực tế ở `R3`:** Dưới tải nặng 100 VU trên cùng máy host, pod thay thế `pdg86` khởi động chậm hơn ngưỡng `startupProbe` (`12 × 5s = 60s`) ở lần đầu nên kubelet tự restart lần 1 (trong lúc đó pod `vwszl` vẫn gánh toàn bộ lưu lượng ở `p95 = 344 ms` với `99.98%` thành công). Khuyến nghị nâng `startupProbe.failureThreshold` từ `12` lên `20` (`100s`) cho các service nặng như `order-service` để tránh restart thừa khi khởi động lạnh giữa tải cao.
