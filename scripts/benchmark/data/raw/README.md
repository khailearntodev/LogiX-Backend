# Dữ liệu Gốc cho Benchmark Demand Forecasting

Thư mục này (`scripts/benchmark/data/raw/`) chứa các file CSV chuẩn tải từ Kaggle phục vụ thực nghiệm `F1–F4` của `forecast-service` (đã được cấu hình `.gitignore` để không đẩy file nặng lên Git).

## 1. Các file cần đặt vào thư mục này

1. **Kaggle Store Item Demand Forecasting** ([Link tải dữ liệu](https://www.kaggle.com/competitions/demand-forecasting-kernels-only/data))
   - Đặt file `train.csv` vào: `scripts/benchmark/data/raw/train.csv`
   - Các cột bắt buộc: `date, store, item, sales`

2. **Kaggle M5 Forecasting - Accuracy (Walmart)** ([Link tải dữ liệu](https://www.kaggle.com/competitions/m5-forecasting-accuracy/data))
   - Đặt 2 file sau vào thư mục này:
     - `scripts/benchmark/data/raw/sales_train_validation.csv`
     - `scripts/benchmark/data/raw/calendar.csv`

## 2. Lệnh chạy tiền xử lý dữ liệu (ETL)

Chạy bằng môi trường `.venv` của `forecast-service` tại thư mục `d:\DoAnTN\LogiX-Backend`:

```powershell
apps\forecast-service\.venv\Scripts\python.exe scripts\benchmark\prepare_forecast_datasets.py
```

Kết quả trích xuất sẽ được lưu vào `scripts/benchmark/data/processed/`:
- `store_item_50.csv` (50 chuỗi × 365 ngày cho `F1` & `F3`)
- `store_item_100.csv` (100 chuỗi × 180 ngày cho `F4` batch 100 chuỗi)
- `m5_ca1_20.csv` (20 chuỗi store `CA_1` × 180 ngày cho `F2`: 10 chuỗi dày `FOODS_3`, 5 chuỗi thưa vừa, 5 chuỗi cực thưa `>= 86%` số 0)
- `edge_cases.json` (10 chuỗi biên tự động sinh cho kiểm thử độ bền)
- `manifest.json` (thống kê & mã băm SHA-256 của từng tập dữ liệu)
