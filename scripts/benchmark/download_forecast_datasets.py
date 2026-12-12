"""
Download external benchmark datasets for LogiX Demand Forecasting (F1-F4):
  1. M5 Forecasting Accuracy (sales_train_validation.csv, calendar.csv)
     via Nixtla public mirror (no Kaggle key required), with Kaggle fallback.
  2. Store Item Demand Forecasting (train.csv)
     via Kaggle REST API using credentials from scripts/benchmark/.env
     (KAGGLE_USERNAME + KAGGLE_KEY, or KAGGLE_API_TOKEN) or ~/.kaggle/kaggle.json.

After downloading, automatically invokes prepare_forecast_datasets.py
unless --no-prepare is provided.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import httpx

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

BENCHMARK_DIR = Path(__file__).resolve().parent
RAW_DIR = BENCHMARK_DIR / "data" / "raw"
DEFAULT_ENV_FILE = BENCHMARK_DIR / ".env"
PREPARE_SCRIPT = BENCHMARK_DIR / "prepare_forecast_datasets.py"

DEFAULT_M5_MIRROR_URL = (
    "https://github.com/Nixtla/m5-forecasts/raw/main/datasets/m5.zip"
)
KAGGLE_STORE_ITEM_URL = (
    "https://www.kaggle.com/api/v1/competitions/data/download/"
    "demand-forecasting-kernels-only/train.csv"
)
KAGGLE_M5_FILES = {
    "sales_train_validation.csv": (
        "https://www.kaggle.com/api/v1/competitions/data/download/"
        "m5-forecasting-accuracy/sales_train_validation.csv"
    ),
    "calendar.csv": (
        "https://www.kaggle.com/api/v1/competitions/data/download/"
        "m5-forecasting-accuracy/calendar.csv"
    ),
}
ZIP_MAGIC = b"PK\x03\x04"


def parse_dotenv(env_path: Path) -> dict[str, str]:
    """Parse key=value pairs from a .env file without extra dependencies."""
    values: dict[str, str] = {}
    if not env_path.exists():
        return values

    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def load_config(env_path: Path) -> dict[str, str]:
    """Merge .env file, environment variables, and ~/.kaggle/kaggle.json."""
    cfg = parse_dotenv(env_path)
    for k in ("KAGGLE_USERNAME", "KAGGLE_KEY", "KAGGLE_API_TOKEN", "M5_MIRROR_URL"):
        env_val = os.environ.get(k)
        if env_val:
            cfg[k] = env_val.strip()

    if not (cfg.get("KAGGLE_USERNAME") and cfg.get("KAGGLE_KEY")) and not cfg.get(
        "KAGGLE_API_TOKEN"
    ):
        kaggle_json = Path.home() / ".kaggle" / "kaggle.json"
        if kaggle_json.exists():
            try:
                data = json.loads(kaggle_json.read_text(encoding="utf-8"))
                if data.get("username") and data.get("key"):
                    cfg["KAGGLE_USERNAME"] = str(data["username"]).strip()
                    cfg["KAGGLE_KEY"] = str(data["key"]).strip()
            except Exception:
                pass
    return cfg


def build_kaggle_headers(cfg: dict[str, str]) -> dict[str, str] | None:
    """Build Authorization header for Kaggle REST API."""
    username = cfg.get("KAGGLE_USERNAME", "").strip()
    key = cfg.get("KAGGLE_KEY", "").strip()
    token = cfg.get("KAGGLE_API_TOKEN", "").strip()

    if username and key:
        encoded = base64.b64encode(f"{username}:{key}".encode("utf-8")).decode("ascii")
        return {"Authorization": f"Basic {encoded}"}
    if token:
        return {"Authorization": f"Bearer {token}"}
    return None


def _stream_download(
    url: str,
    dest_path: Path,
    headers: dict[str, str] | None = None,
    timeout: float = 300.0,
) -> None:
    """Stream a URL to dest_path with progress feedback."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    with httpx.Client(follow_redirects=True, timeout=timeout) as client:
        with client.stream("GET", url, headers=headers or {}) as resp:
            if resp.status_code >= 400:
                body = resp.read().decode("utf-8", errors="replace")[:300]
                raise httpx.HTTPStatusError(
                    f"HTTP {resp.status_code}: {body}",
                    request=resp.request,
                    response=resp,
                )
            total = int(resp.headers.get("content-length") or 0)
            downloaded = 0
            last_pct = -10
            with dest_path.open("wb") as fh:
                for chunk in resp.iter_bytes(chunk_size=1024 * 256):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    downloaded += len(chunk)
                    if total > 0:
                        pct = int(downloaded * 100 / total)
                        if pct >= last_pct + 20:
                            last_pct = pct
                            mb = downloaded / (1024 * 1024)
                            total_mb = total / (1024 * 1024)
                            print(f"    ... {mb:.1f} / {total_mb:.1f} MB ({pct}%)")


def _extract_target_csv_from_zip(
    zip_path: Path, target_names: set[str], dest_dir: Path
) -> list[Path]:
    """Extract matching CSV basenames from a zip archive into dest_dir."""
    extracted: list[Path] = []
    with zipfile.ZipFile(zip_path, "r") as zf:
        for member in zf.infolist():
            if member.is_dir():
                continue
            base = Path(member.filename).name
            if base in target_names:
                out_path = dest_dir / base
                with zf.open(member, "r") as src, out_path.open("wb") as dst:
                    while True:
                        buf = src.read(1024 * 256)
                        if not buf:
                            break
                        dst.write(buf)
                extracted.append(out_path)
    return extracted


def _save_maybe_zipped_csv(temp_file: Path, dest_csv: Path) -> None:
    """Save temp_file as dest_csv, automatically extracting if temp_file is a ZIP."""
    with temp_file.open("rb") as fh:
        magic = fh.read(4)
    if magic == ZIP_MAGIC:
        extracted = _extract_target_csv_from_zip(
            temp_file, {dest_csv.name}, dest_csv.parent
        )
        if not extracted:
            raise RuntimeError(
                f"Archive did not contain {dest_csv.name} (downloaded to {temp_file})"
            )
    else:
        dest_csv.parent.mkdir(parents=True, exist_ok=True)
        temp_file.replace(dest_csv)


def download_m5(cfg: dict[str, str], force: bool = False) -> bool:
    """Download sales_train_validation.csv and calendar.csv for M5."""
    targets = {"sales_train_validation.csv", "calendar.csv"}
    existing = [RAW_DIR / name for name in targets if (RAW_DIR / name).exists()]
    if len(existing) == len(targets) and not force:
        print("[M5] Da co san sales_train_validation.csv va calendar.csv -> bo qua.")
        return True

    mirror_url = cfg.get("M5_MIRROR_URL", DEFAULT_M5_MIRROR_URL).strip()
    print(f"[M5] Dang tai tu Nixtla public mirror: {mirror_url}")
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_zip = Path(tmpdir) / "m5.zip"
        try:
            _stream_download(mirror_url, tmp_zip, timeout=300.0)
            extracted = _extract_target_csv_from_zip(tmp_zip, targets, RAW_DIR)
            extracted_names = {p.name for p in extracted}
            if targets.issubset(extracted_names):
                print(
                    "[M5] Tai & giai nen thanh cong: "
                    + ", ".join(sorted(extracted_names))
                )
                return True
            print(
                f"[M5] Canh bao: mirror thieu file ({targets - extracted_names}). Thu Kaggle fallback..."
            )
        except Exception as exc:
            print(f"[M5] Tai tu mirror that bai ({exc}). Thu Kaggle fallback...")

    headers = build_kaggle_headers(cfg)
    if not headers:
        print(
            "[M5] Khong the tai qua Kaggle fallback vi chua co KAGGLE_USERNAME/KAGGLE_KEY hoac KAGGLE_API_TOKEN."
        )
        return False

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            for filename, url in KAGGLE_M5_FILES.items():
                dest_csv = RAW_DIR / filename
                if dest_csv.exists() and not force:
                    continue
                print(f"[M5][Kaggle] Dang tai {filename}...")
                tmp_file = Path(tmpdir) / f"{filename}.download"
                _stream_download(url, tmp_file, headers=headers, timeout=300.0)
                _save_maybe_zipped_csv(tmp_file, dest_csv)
        print("[M5] Tai tu Kaggle thanh cong.")
        return True
    except httpx.HTTPStatusError as exc:
        _print_kaggle_http_error("M5", "m5-forecasting-accuracy", exc.response.status_code)
        return False
    except Exception as exc:
        print(f"[M5] Loi khi tai tu Kaggle: {exc}")
        return False


def download_store_item(cfg: dict[str, str], force: bool = False) -> bool:
    """Download Store Item Demand Forecasting train.csv from Kaggle."""
    dest_csv = RAW_DIR / "train.csv"
    if dest_csv.exists() and not force:
        print("[Store Item] Da co san data/raw/train.csv -> bo qua.")
        return True

    headers = build_kaggle_headers(cfg)
    if not headers:
        print(
            "[Store Item] Thieu thong tin dang nhap Kaggle.\n"
            f"  Vui long dien KAGGLE_USERNAME + KAGGLE_KEY (hoac KAGGLE_API_TOKEN) vao:\n"
            f"  {DEFAULT_ENV_FILE}\n"
            "  Sau do chay lai script nay."
        )
        return False

    print("[Store Item] Dang tai train.csv tu Kaggle API...")
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_file = Path(tmpdir) / "train.csv.download"
            _stream_download(
                KAGGLE_STORE_ITEM_URL, tmp_file, headers=headers, timeout=300.0
            )
            _save_maybe_zipped_csv(tmp_file, dest_csv)
        size_mb = dest_csv.stat().st_size / (1024 * 1024)
        print(f"[Store Item] Tai thanh cong data/raw/train.csv ({size_mb:.2f} MB).")
        return True
    except httpx.HTTPStatusError as exc:
        _print_kaggle_http_error(
            "Store Item",
            "demand-forecasting-kernels-only",
            exc.response.status_code,
        )
        return False
    except Exception as exc:
        print(f"[Store Item] Loi khi tai tu Kaggle: {exc}")
        return False


def _print_kaggle_http_error(label: str, competition_slug: str, status_code: int) -> None:
    if status_code == 401:
        print(
            f"[{label}] HTTP 401 Unauthorized - KAGGLE_USERNAME/KAGGLE_KEY hoac KAGGLE_API_TOKEN khong hop le.\n"
            f"  Kiem tra lai file: {DEFAULT_ENV_FILE}\n"
            "  Tao key moi tai: https://www.kaggle.com/settings -> API -> Create New Token"
        )
    elif status_code == 403:
        print(
            f"[{label}] HTTP 403 Forbidden - Tai khoan Kaggle chua nhan tham gia (Accept Rules) cuoc thi.\n"
            f"  Mo trinh duyet vao: https://www.kaggle.com/competitions/{competition_slug}/rules\n"
            "  Bam nut 'I Understand and Accept' roi chay lai script."
        )
    else:
        print(f"[{label}] Kaggle API tra ve loi HTTP {status_code}.")


def run_prepare_script() -> int:
    """Invoke prepare_forecast_datasets.py using the current Python interpreter."""
    print("\n[Prepare] Dang chay prepare_forecast_datasets.py...")
    proc = subprocess.run(
        [sys.executable, str(PREPARE_SCRIPT)],
        cwd=str(BENCHMARK_DIR),
        check=False,
    )
    return proc.returncode


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Download M5 & Store Item datasets and prepare processed benchmark inputs."
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=DEFAULT_ENV_FILE,
        help=f"Path to .env file (default: {DEFAULT_ENV_FILE})",
    )
    parser.add_argument("--skip-m5", action="store_true", help="Skip M5 dataset download")
    parser.add_argument(
        "--skip-store-item",
        action="store_true",
        help="Skip Store Item (Kaggle) dataset download",
    )
    parser.add_argument(
        "--force", action="store_true", help="Re-download even if raw CSVs already exist"
    )
    parser.add_argument(
        "--no-prepare",
        action="store_true",
        help="Skip running prepare_forecast_datasets.py after download",
    )
    args = parser.parse_args()

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    cfg = load_config(args.env_file)

    m5_ok = True if args.skip_m5 else download_m5(cfg, force=args.force)
    si_ok = True if args.skip_store_item else download_store_item(cfg, force=args.force)

    prep_rc = 0
    if not args.no_prepare:
        prep_rc = run_prepare_script()

    if not (m5_ok and si_ok):
        print(
            "\n[Ket qua] Mot phan dataset chua tai duoc (xem huong dan phia tren). "
            "Cac dataset da co van da duoc xu ly trong data/processed/."
        )
        return 1
    if prep_rc != 0:
        return prep_rc
    print("\n[Hoan tat] Tat ca dataset benchmark da san sang!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
