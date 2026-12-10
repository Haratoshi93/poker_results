"""ポーカー成績管理 Cloud Run / ローカル両対応サーバー (server.py)

既存HTML/CSS/JS画面の配信と、パスワード認証付きのラウンド追加・削除、
および Google Cloud Storage (GCS) への CSV 自動保存を提供します。
"""

from __future__ import annotations

import csv
import hmac
import io
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import List, Optional
import urllib.error
import urllib.parse
import urllib.request

from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
STATIC_DIR = BASE_DIR / "static"
LOCAL_CSV_PATH = BASE_DIR / "data" / "results.csv"

CSV_HEADER = ["Date", "Round", "TotalGameChips", "Player", "FinalChips"]
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
GCS_USER_AGENT = "gcs-skills/1.0 (skill:google-cloud-storage-basics)"


class GCSCsvStore:
    """GCS バケット上の CSV ファイルを読み書きする軽量ストア（ローカル両対応）。"""

    METADATA_TOKEN_URL = (
        "http://metadata.google.internal/computeMetadata/v1/"
        "instance/service-accounts/default/token"
    )

    def __init__(
        self,
        local_path: Path,
        bucket: str = "",
        object_name: str = "poker_results/results.csv",
    ) -> None:
        self.local_path = Path(local_path)
        self.bucket = str(bucket or "").strip()
        self.object_name = str(object_name or "poker_results/results.csv").strip().lstrip("/")
        self._lock = threading.RLock()
        self._cached_token = ""
        self._token_expiry_ts = 0.0
        self._bootstrapped = False

    @property
    def gcs_enabled(self) -> bool:
        return bool(self.bucket and self.object_name)

    def _get_access_token(self) -> Optional[str]:
        if not self.gcs_enabled:
            return None
        now_ts = time.time()
        if self._cached_token and now_ts < (self._token_expiry_ts - 60):
            return self._cached_token
        req = urllib.request.Request(
            self.METADATA_TOKEN_URL,
            headers={"Metadata-Flavor": "Google"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                tok = str(data.get("access_token") or "")
                exp = float(data.get("expires_in") or 3600)
                if tok:
                    self._cached_token = tok
                    self._token_expiry_ts = now_ts + exp
                    return tok
        except Exception:
            return None
        return None

    def _download_from_gcs(self) -> Optional[str]:
        if not self.gcs_enabled:
            return None
        token = self._get_access_token()
        if not token:
            return None
        encoded_obj = urllib.parse.quote(self.object_name, safe="")
        url = f"https://storage.googleapis.com/storage/v1/b/{self.bucket}/o/{encoded_obj}?alt=media"
        req = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "User-Agent": GCS_USER_AGENT,
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=15.0) as resp:
                return resp.read().decode("utf-8-sig")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        except Exception:
            return None

    def _upload_to_gcs(self, csv_text: str) -> bool:
        if not self.gcs_enabled:
            return False
        token = self._get_access_token()
        if not token:
            raise RuntimeError("GCS アクセストークンの取得に失敗しました。")
        encoded_obj = urllib.parse.quote(self.object_name, safe="")
        url = (
            f"https://storage.googleapis.com/upload/storage/v1/b/{self.bucket}/o"
            f"?uploadType=media&name={encoded_obj}"
        )
        req = urllib.request.Request(
            url,
            data=csv_text.encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "text/csv; charset=utf-8",
                "User-Agent": GCS_USER_AGENT,
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            if not (200 <= resp.status < 300):
                raise RuntimeError(f"GCS へのアップロードに失敗しました (HTTP {resp.status})")
        return True

    def _write_local_atomic(self, csv_text: str) -> None:
        self.local_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.local_path.with_suffix(".csv.tmp")
        tmp_path.write_text(csv_text, encoding="utf-8", newline="\n")
        os.replace(tmp_path, self.local_path)

    def _ensure_bootstrapped(self) -> None:
        if self._bootstrapped:
            return
        self._bootstrapped = True
        if self.gcs_enabled:
            remote_text = self._download_from_gcs()
            if remote_text is not None and remote_text.strip():
                self._write_local_atomic(self._normalize_newlines(remote_text))
                return
            if self.local_path.exists():
                local_text = self._normalize_newlines(self.local_path.read_text(encoding="utf-8-sig"))
                if local_text.strip():
                    self._upload_to_gcs(local_text)

    @staticmethod
    def _normalize_newlines(text: str) -> str:
        lines = [line.strip() for line in text.replace("\ufeff", "").splitlines() if line.strip()]
        if not lines:
            return ",".join(CSV_HEADER) + "\n"
        return "\n".join(lines) + "\n"

    def read_csv(self) -> str:
        with self._lock:
            self._ensure_bootstrapped()
            if not self.local_path.exists():
                default_csv = ",".join(CSV_HEADER) + "\n"
                self._write_local_atomic(default_csv)
                return default_csv
            return self._normalize_newlines(self.local_path.read_text(encoding="utf-8-sig"))

    def write_csv(self, csv_text: str) -> str:
        normalized = self._normalize_newlines(csv_text)
        with self._lock:
            self._ensure_bootstrapped()
            if self.gcs_enabled:
                self._upload_to_gcs(normalized)
            self._write_local_atomic(normalized)
            return normalized


def create_store() -> GCSCsvStore:
    return GCSCsvStore(
        local_path=LOCAL_CSV_PATH,
        bucket=os.getenv("POKER_GCS_BUCKET", ""),
        object_name=os.getenv("POKER_GCS_OBJECT", "poker_results/results.csv"),
    )


store = create_store()


class RoundEntry(BaseModel):
    player: str = Field(..., min_length=1, max_length=60)
    finalChips: int = Field(..., ge=0)


class CreateRoundRequest(BaseModel):
    date: str
    round: int = Field(..., ge=1)
    totalGameChips: int = Field(..., ge=1)
    entries: List[RoundEntry] = Field(..., min_length=1)


def require_admin_password(x_admin_password: Optional[str]) -> None:
    configured = os.getenv("ADMIN_PASSWORD", "").strip()
    if not configured:
        raise HTTPException(
            status_code=503,
            detail="管理者パスワード（ADMIN_PASSWORD）が設定されていないため操作をロックしています。",
        )
    provided = (x_admin_password or "").strip()
    if not provided or not hmac.compare_digest(provided, configured):
        raise HTTPException(
            status_code=401,
            detail="管理用の合言葉が正しくありません。",
        )


def parse_csv_rows(csv_text: str) -> List[dict]:
    reader = csv.DictReader(io.StringIO(csv_text))
    rows = []
    for row in reader:
        if not row:
            continue
        rows.append(
            {
                "Date": str(row.get("Date", "")).strip(),
                "Round": str(row.get("Round", "")).strip(),
                "TotalGameChips": str(row.get("TotalGameChips", "")).strip(),
                "Player": str(row.get("Player", "")).strip(),
                "FinalChips": str(row.get("FinalChips", "")).strip(),
            }
        )
    return rows


def serialize_csv_rows(rows: List[dict]) -> str:
    lines = [",".join(CSV_HEADER)]
    for r in rows:
        lines.append(
            f"{r['Date']},{r['Round']},{r['TotalGameChips']},{r['Player']},{r['FinalChips']}"
        )
    return "\n".join(lines) + "\n"


app = FastAPI(title="Poker Rating Server")


@app.get("/api/health")
def health_check() -> JSONResponse:
    return JSONResponse({"status": "ok"})


@app.get("/data/results.csv")
@app.get("/api/results.csv")
def get_results_csv() -> Response:
    csv_text = store.read_csv()
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
        },
    )


@app.post("/api/auth/verify")
def verify_auth(x_admin_password: Optional[str] = Header(default=None)) -> JSONResponse:
    require_admin_password(x_admin_password)
    return JSONResponse({"ok": True})


@app.post("/api/rounds")
def create_round(
    payload: CreateRoundRequest,
    x_admin_password: Optional[str] = Header(default=None),
) -> JSONResponse:
    require_admin_password(x_admin_password)

    date_str = payload.date.strip()
    if not DATE_RE.match(date_str):
        raise HTTPException(status_code=400, detail="日付は YYYY-MM-DD 形式で指定してください。")

    seen_players = set()
    cleaned_entries = []
    for entry in payload.entries:
        name = entry.player.strip()
        if not name:
            raise HTTPException(status_code=400, detail="空のプレイヤー名は指定できません。")
        if "," in name or "\r" in name or "\n" in name:
            raise HTTPException(status_code=400, detail="プレイヤー名にカンマ（,）や改行は使えません。")
        if name in seen_players:
            raise HTTPException(status_code=400, detail=f"プレイヤー名「{name}」が重複しています。")
        seen_players.add(name)
        cleaned_entries.append((name, int(entry.finalChips)))

    with store._lock:
        current_csv = store.read_csv()
        rows = parse_csv_rows(current_csv)
        round_str = str(payload.round)
        if any(r["Date"] == date_str and r["Round"] == round_str for r in rows):
            raise HTTPException(
                status_code=409,
                detail=f"{date_str} の Round {payload.round} はすでに記録されています。",
            )

        for player_name, chips in cleaned_entries:
            rows.append(
                {
                    "Date": date_str,
                    "Round": round_str,
                    "TotalGameChips": str(payload.totalGameChips),
                    "Player": player_name,
                    "FinalChips": str(chips),
                }
            )

        updated_csv = store.write_csv(serialize_csv_rows(rows))
    return JSONResponse({"ok": True, "csv": updated_csv})


@app.delete("/api/rounds/{date_str}/{round_num}")
def delete_round(
    date_str: str,
    round_num: int,
    x_admin_password: Optional[str] = Header(default=None),
) -> JSONResponse:
    require_admin_password(x_admin_password)

    target_date = date_str.strip()
    if not DATE_RE.match(target_date) or round_num < 1:
        raise HTTPException(status_code=400, detail="削除対象の日付またはラウンド番号が不正です。")

    with store._lock:
        current_csv = store.read_csv()
        rows = parse_csv_rows(current_csv)
        target_round_str = str(round_num)
        remaining = [
            r
            for r in rows
            if not (r["Date"] == target_date and r["Round"] == target_round_str)
        ]
        if len(remaining) == len(rows):
            raise HTTPException(
                status_code=404,
                detail=f"{target_date} の Round {round_num} は見つかりませんでした。",
            )

        updated_csv = store.write_csv(serialize_csv_rows(remaining))
    return JSONResponse({"ok": True, "csv": updated_csv})


@app.get("/", include_in_schema=False)
@app.get("/index.html", include_in_schema=False)
def serve_index() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")


@app.get("/record", include_in_schema=False)
@app.get("/record.html", include_in_schema=False)
def serve_record() -> FileResponse:
    return FileResponse(WEB_DIR / "record.html")


app.mount("/assets", StaticFiles(directory=str(WEB_DIR / "assets")), name="assets")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
