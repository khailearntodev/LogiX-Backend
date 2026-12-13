# LogiX AI & Optimization Benchmarks

Thư mục này chứa script và dữ liệu chạy thực nghiệm đánh giá 3 thành phần cốt lõi của LogiX (chạy độc lập bằng `.venv` của từng service, không cần bật K8s/Docker):

| Bộ benchmark | Script chính | Báo cáo & Biểu đồ đầu ra |
|---|---|---|
| **Demand Forecast (`F1–F4`)** | `download_forecast_datasets.py`, `prepare_forecast_datasets.py`, `forecast_benchmark.py` | [FORECAST-BENCHMARK-REPORT.md](../../docs/benchmarks/forecast/FORECAST-BENCHMARK-REPORT.md) |
| **Route Optimization (`R1–R5`)** | `prepare_route_datasets.py`, `route_benchmark.py` | [ROUTE-BENCHMARK-REPORT.md](../../docs/benchmarks/routing/ROUTE-BENCHMARK-REPORT.md) |
| **Agentic AI (`A1–A5`)** | `prepare_agent_scenarios.py`, `agent_benchmark.py` | [AGENT-BENCHMARK-REPORT.md](../../docs/benchmarks/agent/AGENT-BENCHMARK-REPORT.md) |

---

## 1. Yêu cầu môi trường

1. **Python `.venv` từng service** đã cài đủ phụ thuộc (và `matplotlib`, `numpy` để vẽ biểu đồ; luôn chạy qua `apps/<service>/.venv/Scripts/python.exe` thay vì `uv run` để tránh tự động sync xóa mất `matplotlib`/`numpy`):
   - `apps/forecast-service/.venv`
   - `apps/route-optimizer-service/.venv`
   - `apps/agent-service/.venv`
2. **File biến môi trường (không commit vào Git):**
   - `scripts/benchmark/.env`: copy từ `.env.example`, điền `KAGGLE_USERNAME` + `KAGGLE_KEY` (hoặc `KAGGLE_API_TOKEN`) nếu muốn tải tập Kaggle Store Item Demand.
   - `apps/agent-service/.env`: cần có `GEMINI_API_KEY` khi chạy Agent benchmark ở chế độ `--mode live`.

---

## 2. Lệnh chạy nhanh (tại thư mục `LogiX-Backend/`)

### Demand Forecasting (`F1–F4`)
```powershell
pnpm bench:forecast:download   # Tải M5 (GitHub mirror) & Store Item (Kaggle)
pnpm bench:forecast:prepare    # Chuẩn hóa tập CSV/JSON vào data/processed/
pnpm bench:forecast            # Chạy toàn bộ F1-F4 và xuất báo cáo + 4 PNG
# Chạy lẻ từng phần: pnpm bench:forecast:f1 | :f2 | :f3 | :f4
```

### Route Optimization (`R1–R5`)
```powershell
pnpm bench:route:prepare       # Sinh dữ liệu TP.HCM & chuẩn hóa TSPLIB
pnpm bench:route               # Chạy toàn bộ R1-R5 và xuất báo cáo + 4 PNG
# Chạy lẻ từng phần: pnpm bench:route:r1 | :r2 | :r3 | :r4 | :r5
```

### Agentic AI (`A1–A5`, 80 kịch bản)
```powershell
pnpm bench:agent:prepare       # Kiểm tra agent_prompts_80.json & world_catalog.json, xuất MD bảng 80 câu
pnpm bench:agent:dry           # Chạy thử offline (FakeModelGateway, 0 token) để kiểm pipeline
pnpm bench:agent               # Chạy live Gemini trên 80 kịch bản A1-A5 (tự động --resume)
# Chạy kiểm thử bảo mật/lỗi (0 token): pnpm bench:agent:a3 | :a4
```

> Danh sách đầy đủ 80 câu prompt & tiêu chí chấm điểm xem tại [AGENT-BENCHMARK-PROMPTS.md](../../docs/benchmarks/agent/AGENT-BENCHMARK-PROMPTS.md).

---

## 3. Quy ước Git

- **Có commit:** toàn bộ script `.py`, file nguồn `data/agent/agent_prompts_80.json`, `data/agent/world_catalog.json`, tài liệu lý thuyết `LY-THUYET-*.md`, báo cáo `*-REPORT.md` và biểu đồ `charts/*.png`.
- **Đã `.gitignore` (không commit):** `.env`, dữ liệu tải về/sinh tạm (`data/raw/*`, `data/processed/*`, `data/routing/*`, `data/agent/processed/*.json`, `data/agent/checkpoints/*.json`).
