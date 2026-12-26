# Sơ đồ ERD hệ thống LogiX (Database-per-Service)

Toàn bộ 11 sơ đồ được sinh trực tiếp từ lược đồ PostgreSQL thực tế của từng microservice (đã loại bảng migration kỹ thuật).

- `dbml/`: Mã nguồn **DBML chuẩn 100%** (copy-paste trực tiếp vào khung soạn thảo của [dbdiagram.io](https://dbdiagram.io/d) không lỗi cú pháp).
- `png/`: Ảnh PNG độ phân giải cao (2x HiDPI) sẵn sàng chèn vào Word.
- `svg/`: Ảnh vector SVG sắc nét ở mọi mức phóng to.

## Danh mục sơ đồ

| STT | Cơ sở dữ liệu | Vị trí đề xuất | Số bảng | Số FK | File PNG | File DBML |
| :---: | :--- | :--- | :---: | :---: | :--- | :--- |
| 1 | `logix_identity` | Chương 3 (Cốt lõi) | 12 | 19 | `png/01_identity.png` | `dbml/01_identity.dbml` |
| 2 | `logix_master_data` | Chương 3 (Cốt lõi) | 9 | 1 | `png/02_master_data.png` | `dbml/02_master_data.dbml` |
| 3 | `logix_order` | Chương 3 (Cốt lõi) | 8 | 3 | `png/03_order.png` | `dbml/03_order.dbml` |
| 4 | `logix_inventory` | Chương 3 (Cốt lõi) | 8 | 5 | `png/04_inventory.png` | `dbml/04_inventory.dbml` |
| 5 | `logix_fulfillment` | Chương 3 (Cốt lõi) | 9 | 4 | `png/05_fulfillment.png` | `dbml/05_fulfillment.dbml` |
| 6 | `logix_transport` | Chương 3 (Cốt lõi) | 10 | 10 | `png/06_transport.png` | `dbml/06_transport.dbml` |
| 7 | `logix_agent` | Chương 3 (Cốt lõi) | 15 | 8 | `png/07_agent.png` | `dbml/07_agent.dbml` |
| 8 | `logix_forecast` | Chương 3 (Cốt lõi) | 7 | 3 | `png/08_forecast.png` | `dbml/08_forecast.dbml` |
| 9 | `logix_route_optimizer` | Chương 3 (Cốt lõi) | 5 | 3 | `png/09_route_optimizer.png` | `dbml/09_route_optimizer.dbml` |
| 10 | `logix_notification` | Phụ lục (Phụ trợ) | 6 | 3 | `png/10_notification_appendix.png` | `dbml/10_notification_appendix.dbml` |
| 11 | `logix_audit` | Phụ lục (Phụ trợ) | 2 | 0 | `png/11_audit_appendix.png` | `dbml/11_audit_appendix.dbml` |
