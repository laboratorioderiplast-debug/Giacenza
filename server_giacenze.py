from __future__ import annotations

import csv
import logging
import os
import json
import re
import shutil
import subprocess
import tempfile
import threading
import unicodedata
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from io import BytesIO, StringIO
from pathlib import Path
from typing import Any

import pyodbc
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from dotenv import dotenv_values
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse


BASE_DIR = Path(__file__).resolve().parent
ENV_DIR = BASE_DIR / "env"
PORT = 8765
LOGGER = logging.getLogger("giacenze.arca")
INITIAL_SNAPSHOT = BASE_DIR / "2026.11.23-Giacenza Magazzino MP - Deriplast Group S.r.l.xlsx"
INVENTORY_EXPORT_DIR = Path(r"\\svrgestionale\condivisa\SGQAS\12_MATERIA PRIMA\_GIACENZA MATERIA PRIMA")
SILO_SCREENSHOT_DIR = Path(r"\\10.0.2.59\Dati impianto\Giacenze sili")
SILO_SCREENSHOT_PATTERN = re.compile(r"^giacenzesili_(\d{8})_(\d{6})(\d{0,3})\.bmp$", re.IGNORECASE)
DEFAULT_SACK_KG = Decimal("25")
STATE_DIR = BASE_DIR / "data"
SNAPSHOT_STATE = STATE_DIR / "giacenza_base.json"
SNAPSHOT_ARCHIVE = STATE_DIR / "storico"
INVENTORIES_STATE = STATE_DIR / "inventari.json"
STATE_LOCK = threading.RLock()
# Correzione una tantum concordata: questi scarichi SC erano stati imputati a H19,
# ma per questa giacenza appartengono a H17. La scrittura su Arca resta in sola lettura.
SC_RECLASSIFICATIONS_BY_DOT = {
    258881: ("H19", "H17"),
    258882: ("H19", "H17"),
    258883: ("H19", "H17"),
    258968: ("H19", "H17"),
}

STATIC_FILES = {
    "index.html",
    "app.js",
    "styles.css",
    "scan.css",
    "manifest.json",
    "icon.svg",
    "sw.js",
    "vendor/tesseract/tesseract.min.js",
    "vendor/tesseract/worker.min.js",
    "vendor/tesseract/tesseract-core-lstm.js",
    "vendor/tesseract/tesseract-core-lstm.wasm",
    "vendor/tessdata/ita.traineddata",
}

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
    ".traineddata": "application/octet-stream",
}

app = FastAPI(title="Giacenze Magazzino", docs_url=None, redoc_url=None)


def _normalise(value: Any) -> str:
    value = unicodedata.normalize("NFKD", str(value or "")).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "", value.lower())


def _number(value: Any) -> Decimal:
    if value is None or str(value).strip() == "":
        return Decimal("0")
    if isinstance(value, (int, float, Decimal)):
        return Decimal(str(value))
    raw = str(value).strip().replace(" ", "")
    if "," in raw and "." in raw:
        raw = raw.replace(".", "").replace(",", ".")
    else:
        raw = raw.replace(",", ".")
    try:
        return Decimal(raw)
    except InvalidOperation:
        return Decimal("0")


def _date_time(value_date: Any, value_time: Any) -> datetime:
    if isinstance(value_date, datetime):
        day = value_date.date()
    elif isinstance(value_date, date):
        day = value_date
    else:
        day = datetime.fromisoformat(str(value_date)).date()

    if isinstance(value_time, datetime):
        clock = value_time.time()
    elif isinstance(value_time, time):
        clock = value_time
    elif value_time:
        clock = datetime.strptime(str(value_time), "%H:%M:%S" if str(value_time).count(":") == 2 else "%H:%M").time()
    else:
        clock = time.min
    return datetime.combine(day, clock.replace(tzinfo=None))


def _parse_snapshot(payload: bytes, source_name: str) -> dict[str, Any]:
    try:
        workbook = load_workbook(BytesIO(payload), read_only=True, data_only=True)
    except Exception as exc:
        raise ValueError("Il file non è un Excel leggibile.") from exc

    try:
        candidates: list[tuple[datetime, Any, int, dict[str, int]]] = []
        for sheet in workbook.worksheets:
            header_row = None
            columns: dict[str, int] = {}
            as_of = None
            for row_number in range(1, min(sheet.max_row, 12) + 1):
                values = [sheet.cell(row_number, col).value for col in range(1, sheet.max_column + 1)]
                for col_number, value in enumerate(values, 1):
                    if _normalise(value) == "aggiornatoal":
                        as_of = _date_time(sheet.cell(row_number, 3).value, sheet.cell(row_number, 5).value)
                normalized = {_normalise(value): col_number for col_number, value in enumerate(values, 1) if value is not None}
                code_col = next((col for label, col in normalized.items() if "codicearca" in label), None)
                desc_col = next((col for label, col in normalized.items() if "materiale" in label and "nomecommerciale" in label), None)
                ground_col = next((col for label, col in normalized.items() if "aterra" in label and "kg" in label), None)
                silo_col = next((col for label, col in normalized.items() if "insilos" in label and "kg" in label), None)
                if code_col and desc_col and ground_col and silo_col:
                    header_row = row_number
                    columns = {"code": code_col, "description": desc_col, "ground": ground_col, "silo": silo_col}
                    columns["silos"] = next((col for label, col in normalized.items() if "nrsilos" in label), 8)
                    columns["pallet_start"] = next((col for label, col in normalized.items() if label == "pallet"), 12)
                    columns["pallet_total"] = next((col for label, col in normalized.items() if "pkg" in label and "totali" in label), 25)
                    columns["sack_start"] = next((col for label, col in normalized.items() if label == "sacchi"), 26)
                    columns["sack_total"] = next((col for label, col in normalized.items() if "skg" in label and "totali" in label), 33)
                    break
            if as_of and header_row:
                candidates.append((as_of, sheet, header_row, columns))

        if not candidates:
            raise ValueError("Non trovo un foglio con data 'Aggiornato al' e colonne della giacenza.")

        as_of, sheet, header_row, columns = max(candidates, key=lambda item: item[0])
        rows: list[dict[str, Any]] = []
        for row_number in range(header_row + 1, sheet.max_row + 1):
            code_value = sheet.cell(row_number, columns["code"]).value
            desc_value = sheet.cell(row_number, columns["description"]).value
            code = str(code_value or "").strip()
            description = str(desc_value or "").strip()
            if not code or not description or _normalise(code).startswith("totale"):
                continue

            ground = _number(sheet.cell(row_number, columns["ground"]).value)
            silo = _number(sheet.cell(row_number, columns["silo"]).value)
            pallet_count = sum((_number(sheet.cell(row_number, col).value) for col in range(columns["pallet_start"], columns["pallet_total"])), Decimal("0"))
            sack_count = sum((_number(sheet.cell(row_number, col).value) for col in range(columns["sack_start"], columns["sack_total"])), Decimal("0"))
            pallet_kg = _number(sheet.cell(row_number, columns["pallet_total"]).value)
            sack_kg = _number(sheet.cell(row_number, columns["sack_total"]).value)
            rows.append({
                "sourceCode": code,
                "description": description,
                "producer": str(sheet.cell(row_number, 4).value or "").strip(),
                "materialType": str(sheet.cell(row_number, 5).value or "").strip(),
                "groundKg": float(ground),
                "siloKg": float(silo),
                "silos": float(_number(sheet.cell(row_number, columns["silos"]).value)),
                "pallets": float(pallet_count),
                "sacks": float(sack_count),
                "palletKgEach": float(pallet_kg / pallet_count) if pallet_count else None,
                "sackKgEach": float(sack_kg / sack_count) if sack_count else float(DEFAULT_SACK_KG),
                "baselineKg": float(ground + silo),
                "sourceRow": row_number,
            })

        if not rows:
            raise ValueError("Il foglio della giacenza non contiene righe materiale.")
        return {
            "snapshotAt": as_of.isoformat(timespec="minutes"),
            "sourceName": Path(source_name).name,
            "sheetName": sheet.title,
            "items": rows,
        }
    finally:
        workbook.close()


def _save_snapshot(snapshot: dict[str, Any]) -> None:
    with STATE_LOCK:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        if SNAPSHOT_STATE.exists():
            SNAPSHOT_ARCHIVE.mkdir(parents=True, exist_ok=True)
            previous = json.loads(SNAPSHOT_STATE.read_text(encoding="utf-8"))
            old_stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            archive_name = f"giacenza-{old_stamp}-{_normalise(previous.get('snapshotAt'))}.json"
            shutil.copy2(SNAPSHOT_STATE, SNAPSHOT_ARCHIVE / archive_name)

        temp_path = SNAPSHOT_STATE.with_suffix(".tmp")
        temp_path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        temp_path.replace(SNAPSHOT_STATE)


def _load_snapshot() -> dict[str, Any]:
    with STATE_LOCK:
        if SNAPSHOT_STATE.exists():
            return json.loads(SNAPSHOT_STATE.read_text(encoding="utf-8"))
        if not INITIAL_SNAPSHOT.is_file():
            raise RuntimeError(f"File della giacenza iniziale mancante: {INITIAL_SNAPSHOT.name}")
        snapshot = _parse_snapshot(INITIAL_SNAPSHOT.read_bytes(), INITIAL_SNAPSHOT.name)
        _save_snapshot(snapshot)
        return snapshot


def _load_inventory_records() -> list[dict[str, Any]]:
    with STATE_LOCK:
        if not INVENTORIES_STATE.exists():
            return []
        try:
            inventories = json.loads(INVENTORIES_STATE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            LOGGER.error("Lettura inventari condivisi non riuscita: %s", exc, exc_info=True)
            raise RuntimeError("Archivio inventari condivisi non leggibile.") from exc
    if not isinstance(inventories, list):
        raise RuntimeError("Archivio inventari condivisi non valido.")
    return [inventory for inventory in inventories if isinstance(inventory, dict)]


def _inventory_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone().replace(tzinfo=None) if parsed.tzinfo else parsed


def _is_reset_inventory(inventory: dict[str, Any]) -> bool:
    if "resetStock" in inventory:
        return inventory["resetStock"] is True
    return not str(inventory.get("note") or "").startswith("Scansione ")


def _latest_manual_inventory(snapshot_at: datetime) -> tuple[dict[str, Any] | None, datetime | None]:
    candidates = []
    for inventory in _load_inventory_records():
        if not _is_reset_inventory(inventory) or not isinstance(inventory.get("rows"), list):
            continue
        at = _inventory_datetime(inventory.get("at"))
        if at and at >= snapshot_at:
            candidates.append((at, inventory))
    if not candidates:
        return None, None
    inventory_at, inventory = max(candidates, key=lambda item: item[0])
    return inventory, inventory_at


def _source_pallet_kg_each(source: dict[str, Any]) -> Decimal | None:
    value = source.get("palletKgEach")
    if value is not None and _number(value) > 0:
        return _number(value)
    pallets = _number(source.get("pallets"))
    if pallets <= 0:
        return None
    ground = _number(source.get("groundKg"))
    sacks = _number(source.get("sacks"))
    pallet_kg = (ground - sacks * DEFAULT_SACK_KG) / pallets
    return pallet_kg if pallet_kg > 0 else None


def _manual_quantities(
    rows: list[dict[str, Any]],
    fallback_pallet_kg: Decimal | None,
) -> tuple[Decimal, Decimal, Decimal, Decimal, bool]:
    pallets = sacks = silo_kg = total_kg = Decimal("0")
    weight_missing = False
    for row in rows:
        row_pallets = _number(row.get("pallets"))
        row_sacks = _number(row.get("sacks"))
        row_silo_kg = _number(row.get("siloKg"))
        pallets += row_pallets
        sacks += row_sacks
        silo_kg += row_silo_kg
        pallet_weight = _number(row.get("palletKgEach")) if row.get("palletKgEach") is not None else fallback_pallet_kg
        if row_pallets:
            if pallet_weight is None or pallet_weight <= 0:
                weight_missing = True
            else:
                total_kg += row_pallets * pallet_weight
        sack_weight = _number(row.get("sackKgEach")) if row.get("sackKgEach") is not None else DEFAULT_SACK_KG
        total_kg += row_sacks * sack_weight + row_silo_kg
    return pallets, sacks, silo_kg, total_kg, weight_missing


def _read_settings() -> dict[str, str]:
    settings: dict[str, str] = {}
    if not ENV_DIR.is_dir():
        raise RuntimeError("Cartella env mancante.")

    for env_file in sorted(ENV_DIR.glob(".env*")):
        for key, value in dotenv_values(env_file).items():
            if value is not None:
                settings[key] = str(value).strip()

    for key in ("ARCA_DRIVER", "ARCA_SERVER", "ARCA_DATABASE", "ARCA_TRUSTED_CONNECTION"):
        if not settings.get(key):
            raise RuntimeError(f"Configurazione Arca incompleta: manca {key} nei file env.")
    return settings


def _odbc_value(value: str) -> str:
    """Quote an ODBC value so spaces and semicolons are handled safely."""
    return "{" + value.replace("}", "}}") + "}"


def _connection_string(settings: dict[str, str]) -> str:
    driver = settings["ARCA_DRIVER"].strip()
    if driver.startswith("{") and driver.endswith("}"):
        driver = driver[1:-1]

    parts = [
        f"DRIVER={_odbc_value(driver)}",
        f"SERVER={_odbc_value(settings['ARCA_SERVER'])}",
        f"DATABASE={_odbc_value(settings['ARCA_DATABASE'])}",
    ]

    trusted = settings["ARCA_TRUSTED_CONNECTION"].lower() in {"true", "yes", "1"}
    if trusted:
        parts.append("Trusted_Connection=yes")
    else:
        user = settings.get("ARCA_USER", "")
        password = settings.get("ARCA_PASSWORD", "")
        if not user or not password:
            raise RuntimeError("Credenziali Arca mancanti nei file env.")
        parts.extend((f"UID={_odbc_value(user)}", f"PWD={_odbc_value(password)}"))

    # Le richieste sono SELECT. Non aggiungiamo ApplicationIntent: il driver
    # legacy {SQL Server} presente nella configurazione non lo supporta.
    return ";".join(parts) + ";"


def load_arca_articles() -> list[dict[str, Any]]:
    settings = _read_settings()
    connection_string = _connection_string(settings)

    query = """
        SELECT
            a.Cd_AR,
            a.Descrizione,
            ISNULL(a.Cd_ARMarca, '') AS Produttore,
            ISNULL(a.Cd_ARMisura, '') AS Unita
        FROM dbo.AR AS a
        WHERE a.Cd_ARGruppo1 = 'MAT'
        ORDER BY a.Cd_AR
    """

    # readonly=True also requests read-only access at the ODBC level.
    connection = pyodbc.connect(connection_string, timeout=8, readonly=True)
    try:
        connection.timeout = 12
        cursor = connection.cursor()
        cursor.execute(query)
        articles = [
            {
                "code": str(row.Cd_AR or "").strip(),
                "description": str(row.Descrizione or "").strip(),
                "producer": str(row.Produttore or "").strip(),
                "unit": str(row.Unita or "").strip(),
                "family": "MAT",
            }
            for row in cursor.fetchall()
        ]
    finally:
        connection.close()

    if not articles:
        raise RuntimeError("Arca non contiene articoli della famiglia MAT.")
    return articles


def load_purchase_dashboard(year: int) -> dict[str, Any]:
    """Read CF quantities and fill missing prices from linked 007 invoice lines.

    The 007 row points back to its CF line through Id_DORig_Evade, so its unit
    price is assigned to the original receipt month rather than the invoice month.
    """
    settings = _read_settings()
    connection = pyodbc.connect(_connection_string(settings), timeout=8, readonly=True)
    connection.timeout = 30
    try:
        cursor = connection.cursor()
        cursor.execute("""
            SELECT COLUMN_NAME
            FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME='DORig'
        """)
        columns = {str(row.COLUMN_NAME).casefold(): str(row.COLUMN_NAME) for row in cursor.fetchall()}
        price_column = next((columns[name.casefold()] for name in (
            "PrezzoUnitarioV", "PrezzoUnitarioNetto", "PrezzoNetto", "PrezzoAcquisto", "PrezzoAcq",
            "PrezzoUn", "PrezzoUnitario", "PrzUnitario", "PrzAcquisto", "Prezzo"
        ) if name.casefold() in columns), None)
        quantity_column = next((columns[name.casefold()] for name in (
            "Quantita", "Qta", "Quantita1", "QtaDoc"
        ) if name.casefold() in columns), None)
        total_column = next((columns[name.casefold()] for name in (
            "PrezzoTotaleV", "Totale", "ImportoNetto", "TotaleRiga", "Importo", "PrezzoTotale"
        ) if name.casefold() in columns), None)
        if not quantity_column:
            raise RuntimeError("La colonna Quantità delle righe CF non è stata trovata in DORig.")
        quantity_expr = f"dr.[{quantity_column}]"
        price_expr = f"dr.[{price_column}]" if price_column else "CAST(NULL AS DECIMAL(18,6))"
        total_expr = f"dr.[{total_column}]" if total_column else "NULL"
        invoice_price_expr = (
            f"SUM(invLine.[{quantity_column}] * invLine.[{price_column}]) "
            f"/ NULLIF(SUM(invLine.[{quantity_column}]),0)"
            if price_column else "CAST(NULL AS DECIMAL(18,6))"
        )
        invoice_total_expr = f"SUM(invLine.[{total_column}])" if total_column else "NULL"
        chosen_price_expr = f"COALESCE(NULLIF(invoice.PrezzoUnitario,0),NULLIF({price_expr},0))"
        chosen_total_expr = f"COALESCE(NULLIF(invoice.TotaleRiga,0),NULLIF({total_expr},0))"
        year_start = datetime(year, 1, 1)
        next_year = datetime(year + 1, 1, 1)
        cursor.execute(f"""
            SELECT dr.Id_DOTes,dr.Id_DORig,dr.DataDoc,RTRIM(dr.Cd_AR) AS Cd_AR,
                   a.Descrizione,ISNULL(a.Cd_ARMarca,'') AS Produttore,
                   ISNULL(a.Cd_ARMisura,'') AS Unita,
                   {quantity_expr} AS Quantita,{chosen_price_expr} AS PrezzoUnitario,
                   {chosen_total_expr} AS TotaleRiga
            FROM dbo.DORig AS dr
            INNER JOIN dbo.AR AS a ON a.Cd_AR=dr.Cd_AR
            LEFT JOIN (
                SELECT invLine.Id_DORig_Evade AS RigaCF,
                       {invoice_price_expr} AS PrezzoUnitario,
                       {invoice_total_expr} AS TotaleRiga
                FROM dbo.DORig AS invLine
                INNER JOIN dbo.AR AS invArticle ON invArticle.Cd_AR=invLine.Cd_AR
                WHERE RTRIM(invLine.Cd_DO)='007'
                  AND invLine.Esecutivo=1
                  AND invLine.Id_DORig_Evade IS NOT NULL
                  AND invLine.[{price_column or quantity_column}] > 0
                  AND invArticle.Cd_ARGruppo1='MAT'
                GROUP BY invLine.Id_DORig_Evade
            ) AS invoice ON invoice.RigaCF=dr.Id_DORig
            WHERE RTRIM(dr.Cd_DO)='CF'
              AND dr.Esecutivo=1
              AND a.Cd_ARGruppo1='MAT'
              AND dr.DataDoc>=? AND dr.DataDoc<?
            ORDER BY dr.DataDoc,RTRIM(dr.Cd_AR),dr.Id_DOTes,dr.Id_DORig
        """, year_start, next_year)

        purchases = []
        for row in cursor.fetchall():
            if hasattr(row.DataDoc, "isoformat"):
                document_date = row.DataDoc.date().isoformat() if isinstance(row.DataDoc, datetime) else row.DataDoc.isoformat()
            else:
                document_date = str(row.DataDoc or "")[:10]
            purchases.append({
                "documentId": int(row.Id_DOTes or 0),
                "lineId": int(row.Id_DORig or 0),
                "date": document_date,
                "code": str(row.Cd_AR or "").strip(),
                "description": str(row.Descrizione or "").strip(),
                "producer": str(row.Produttore or "").strip(),
                "unit": str(row.Unita or "").strip(),
                "quantity": round(float(row.Quantita or 0), 3),
                "unitPrice": round(float(row.PrezzoUnitario), 4) if row.PrezzoUnitario is not None else None,
                "lineValue": round(float(row.TotaleRiga), 2) if row.TotaleRiga is not None else None,
            })
        return {"year": year, "priceField": f"{price_column} + collegamento 007" if price_column else None, "quantityField": quantity_column,
                "totalField": total_column, "priceAvailable": price_column is not None or total_column is not None,
                "purchases": purchases}
    finally:
        connection.close()


CODE_ALIASES = {
    _normalise("N31/N35"): ["N31", "N35"],
    _normalise("N23/N16"): ["N23", "N16"],
    _normalise("N08/N06"): ["N08", "N06"],
    _normalise("PEADBM (M)"): ["PEADBM-M"],
    _normalise("PEADBM (P70)"): ["PEADBM-P70"],
    _normalise("FA 506"): ["FAB506"],
    _normalise("RADCO"): ["5100M"],
    _normalise("PLASPER"): ["PLASPER WR-11-S"],
    _normalise("PHB-ZN-637-NAT"): ["PBH-ZN-637-NAT"],
}


def _resolve_stock_codes(item: dict[str, Any], article_by_code: dict[str, dict[str, Any]], article_by_desc: dict[str, list[str]]) -> list[str]:
    source_code = str(item.get("sourceCode") or "").strip()
    candidates = CODE_ALIASES.get(_normalise(source_code))
    if candidates is None and "/" in source_code:
        candidates = []
        for token in source_code.split("/"):
            token = token.strip()
            mapped = CODE_ALIASES.get(_normalise(token), [token])
            candidates.extend(mapped)
    if candidates is None and _normalise(source_code) in {_normalise(code) for code in article_by_code}:
        candidates = [source_code]

    result = []
    for code in candidates or []:
        key = _normalise(code)
        actual = next((article_code for article_code in article_by_code if _normalise(article_code) == key), None)
        if actual and actual not in result:
            result.append(actual)

    if not result:
        descriptions = article_by_desc.get(_normalise(item.get("description")), [])
        result = list(dict.fromkeys(descriptions))
    return result


def _load_arca_articles_and_movements(as_of: datetime) -> tuple[list[dict[str, Any]], dict[str, dict[str, Decimal]]]:
    settings = _read_settings()
    connection = pyodbc.connect(_connection_string(settings), timeout=8, readonly=True)
    connection.timeout = 30
    try:
        cursor = connection.cursor()
        cursor.execute("""
            SELECT a.Cd_AR,a.Descrizione,ISNULL(a.Cd_ARMarca,'') AS Produttore,ISNULL(a.Cd_ARMisura,'') AS Unita
            FROM dbo.AR AS a
            WHERE a.Cd_ARGruppo1='MAT'
            ORDER BY a.Cd_AR
        """)
        articles = [
            {"code": str(row.Cd_AR or "").strip(), "description": str(row.Descrizione or "").strip(),
             "producer": str(row.Produttore or "").strip(), "unit": str(row.Unita or "").strip(), "family": "MAT"}
            for row in cursor.fetchall()
        ]
        if not articles:
            raise RuntimeError("Arca non contiene articoli della famiglia MAT.")

        cutoff_day = datetime.combine(as_of.date(), time.min)
        tomorrow = datetime.combine(datetime.now().date() + timedelta(days=1), time.min)
        cursor.execute("""
            SELECT RTRIM(m.Cd_AR) AS Cd_AR,RTRIM(dr.Cd_DO) AS Cd_DO,dr.Id_DOTes,
                   SUM(m.QuantitaSign) AS KgFirmati
            FROM dbo.MGMov AS m
            INNER JOIN dbo.DORig AS dr ON dr.Id_DORig=m.Id_DORig
            INNER JOIN dbo.AR AS a ON a.Cd_AR=m.Cd_AR
            WHERE RTRIM(dr.Cd_DO) IN ('CF','SC')
              AND dr.Esecutivo=1
              AND RTRIM(m.Cd_MG)='CENTR'
              AND a.Cd_ARGruppo1='MAT'
              AND dr.DataDoc < ?
              AND (
                    CONVERT(date,dr.DataDoc) > ?
                    OR (CONVERT(date,dr.DataDoc)=? AND (dr.TimeIns > ? OR dr.TimeUpd > ?))
                  )
            GROUP BY RTRIM(m.Cd_AR),RTRIM(dr.Cd_DO),dr.Id_DOTes
        """, tomorrow, cutoff_day, cutoff_day, as_of, as_of)

        movements: dict[str, dict[str, Decimal]] = {}
        for row in cursor.fetchall():
            code = str(row.Cd_AR or "").strip()
            kind = str(row.Cd_DO or "").strip().upper()
            reclassification = SC_RECLASSIFICATIONS_BY_DOT.get(int(row.Id_DOTes or 0))
            if kind == "SC" and reclassification and code.upper() == reclassification[0]:
                code = reclassification[1]
            by_kind = movements.setdefault(code, {"CF": Decimal("0"), "SC": Decimal("0")})
            by_kind[kind] += Decimal(str(row.KgFirmati or 0))
        return articles, movements
    finally:
        connection.close()


TYPES_PATH = Path(__file__).resolve().parent / "data" / "tipi_materia_prima.json"


def _type_key(code: Any) -> str:
    return re.sub(r"\s+", "", str(code or "").upper())


def _load_type_config() -> dict[str, Any]:
    try:
        config = json.loads(TYPES_PATH.read_text(encoding="utf-8"))
        if isinstance(config.get("gruppi"), list) and isinstance(config.get("codici"), dict):
            return config
    except (OSError, ValueError):
        LOGGER.warning("File tipi materia prima non leggibile: %s", TYPES_PATH)
    return {"gruppi": ["ALTRO"], "codici": {}, "fallbackTipoMateriale": {}}


def _classify_type(config: dict[str, Any], source_code: Any, arca_codes: list[str], material_type: Any = "") -> str:
    codes = config["codici"]
    candidates = [source_code, *arca_codes]
    candidates += [part for part in str(source_code or "").split("/") if part.strip()]
    for candidate in candidates:
        group = codes.get(_type_key(candidate))
        if group:
            return group
    fallback = config.get("fallbackTipoMateriale", {}).get(str(material_type or "").strip())
    return fallback or "ALTRO"



def load_daily_inventory() -> dict[str, Any]:
    snapshot = _load_snapshot()
    type_config = _load_type_config()
    as_of = datetime.fromisoformat(snapshot["snapshotAt"])
    manual_inventory, inventory_at = _latest_manual_inventory(as_of)
    movement_cutoff = max(as_of, inventory_at) if inventory_at else as_of
    articles, movements = _load_arca_articles_and_movements(movement_cutoff)
    article_by_code = {article["code"]: article for article in articles}
    article_by_desc: dict[str, list[str]] = {}
    for article in articles:
        article_by_desc.setdefault(_normalise(article["description"]), []).append(article["code"])

    manual_rows_by_code: dict[str, list[dict[str, Any]]] = {}
    if manual_inventory:
        for row in manual_inventory["rows"]:
            if isinstance(row, dict) and row.get("code"):
                manual_rows_by_code.setdefault(_type_key(row["code"]), []).append(row)

    items = []
    type_by_code: dict[str, str] = {}
    matched_codes: set[str] = set()
    matched_manual_codes: set[str] = set()
    cf_grand = Decimal("0")
    sc_grand = Decimal("0")
    unmapped_rows = []
    estimated_total = Decimal("0")

    for source in snapshot["items"]:
        arca_codes = _resolve_stock_codes(source, article_by_code, article_by_desc)
        matched_codes.update(arca_codes)
        cf_signed = sum((movements.get(code, {}).get("CF", Decimal("0")) for code in arca_codes), Decimal("0"))
        sc_signed = sum((movements.get(code, {}).get("SC", Decimal("0")) for code in arca_codes), Decimal("0"))
        pallet_kg_each = _source_pallet_kg_each(source)
        if manual_inventory:
            source_keys = {_type_key(source["sourceCode"]), *(_type_key(code) for code in arca_codes)}
            source_keys.update(_type_key(code) for code in str(source["sourceCode"]).split("/") if code.strip())
            manual_rows = [row for key in source_keys for row in manual_rows_by_code.get(key, [])]
            matched_manual_codes.update(_type_key(row["code"]) for row in manual_rows)
            pallets, sacks, silo_kg, baseline, weight_missing = _manual_quantities(manual_rows, pallet_kg_each)
            if manual_rows:
                configured_weights = [_number(row["palletKgEach"]) for row in manual_rows if row.get("palletKgEach") is not None and _number(row["palletKgEach"]) > 0]
                if configured_weights:
                    pallet_kg_each = configured_weights[0]
        else:
            pallets = _number(source.get("pallets"))
            sacks = _number(source.get("sacks"))
            baseline = _number(source.get("baselineKg"))
            weight_missing = False
        current = None if weight_missing else baseline + cf_signed + sc_signed
        if arca_codes:
            cf_grand += cf_signed
            sc_grand += sc_signed
            if current is not None:
                estimated_total += current
        else:
            unmapped_rows.append({"code": source["sourceCode"], "description": source["description"]})

        group = _classify_type(type_config, source["sourceCode"], arca_codes, source.get("materialType"))
        for code in [source["sourceCode"], *arca_codes, *str(source["sourceCode"]).split("/")]:
            type_by_code.setdefault(_type_key(code), group)
        items.append({
            **source,
            "group": group,
            "code": source["sourceCode"],
            "arcaCodes": arca_codes,
            "mapped": bool(arca_codes),
            "baselineKg": round(float(baseline), 3),
            "siloKg": round(float(silo_kg if manual_inventory else _number(source.get("siloKg"))), 3),
            "pallets": float(pallets),
            "sacks": float(sacks),
            "palletKgEach": float(pallet_kg_each) if pallet_kg_each is not None else None,
            "weightMissing": weight_missing,
            "manualInventory": bool(manual_inventory),
            "cfKg": round(float(cf_signed), 3),
            "scKg": round(float(abs(sc_signed)), 3),
            "currentKg": round(float(current), 3) if current is not None else None,
        })

    if manual_inventory:
        for key, manual_rows in manual_rows_by_code.items():
            if key in matched_manual_codes:
                continue
            source_code = str(manual_rows[0]["code"]).strip()
            source = {
                "sourceCode": source_code,
                "description": str(manual_rows[0].get("description") or ""),
                "producer": str(manual_rows[0].get("producer") or ""),
                "materialType": "",
            }
            arca_codes = _resolve_stock_codes(source, article_by_code, article_by_desc)
            matched_codes.update(arca_codes)
            cf_signed = sum((movements.get(code, {}).get("CF", Decimal("0")) for code in arca_codes), Decimal("0"))
            sc_signed = sum((movements.get(code, {}).get("SC", Decimal("0")) for code in arca_codes), Decimal("0"))
            pallets, sacks, silo_kg, baseline, weight_missing = _manual_quantities(manual_rows, None)
            configured_weights = [_number(row["palletKgEach"]) for row in manual_rows if row.get("palletKgEach") is not None and _number(row["palletKgEach"]) > 0]
            pallet_kg_each = configured_weights[0] if configured_weights else None
            current = None if weight_missing else baseline + cf_signed + sc_signed
            group = _classify_type(type_config, source_code, arca_codes)
            for code in [source_code, *arca_codes, *source_code.split("/")]:
                type_by_code.setdefault(_type_key(code), group)
            if arca_codes:
                cf_grand += cf_signed
                sc_grand += sc_signed
                if current is not None:
                    estimated_total += current
            else:
                unmapped_rows.append({"code": source_code, "description": source["description"]})
            items.append({
                **source,
                "group": group,
                "code": source_code,
                "arcaCodes": arca_codes,
                "mapped": bool(arca_codes),
                "pallets": float(pallets),
                "sacks": float(sacks),
                "siloKg": float(silo_kg),
                "baselineKg": float(baseline),
                "palletKgEach": float(pallet_kg_each) if pallet_kg_each is not None else None,
                "weightMissing": weight_missing,
                "manualInventory": True,
                "cfKg": round(float(cf_signed), 3),
                "scKg": round(float(abs(sc_signed)), 3),
                "currentKg": round(float(current), 3) if current is not None else None,
            })

    missing_arca = [article for article in articles if article["code"] not in matched_codes]
    if manual_inventory:
        for article in missing_arca:
            code = article["code"]
            cf_signed = movements.get(code, {}).get("CF", Decimal("0"))
            sc_signed = movements.get(code, {}).get("SC", Decimal("0"))
            current = cf_signed + sc_signed
            group = _classify_type(type_config, code, [code])
            type_by_code.setdefault(_type_key(code), group)
            items.append({
                "sourceCode": code,
                "description": article["description"],
                "producer": article["producer"],
                "materialType": "",
                "groundKg": 0.0,
                "siloKg": 0.0,
                "pallets": 0.0,
                "sacks": 0.0,
                "baselineKg": 0.0,
                "palletKgEach": None,
                "sourceRow": None,
                "group": group,
                "code": code,
                "arcaCodes": [code],
                "mapped": True,
                "weightMissing": False,
                "manualInventory": True,
                "cfKg": round(float(cf_signed), 3),
                "scKg": round(float(abs(sc_signed)), 3),
                "currentKg": round(float(current), 3),
            })
            if current is not None:
                estimated_total += current
    for article in articles:
        type_by_code.setdefault(_type_key(article["code"]), _classify_type(type_config, article["code"], []))
    return {
        "groupOrder": type_config["gruppi"],
        "typeByCode": type_by_code,
        "snapshotAt": (inventory_at or as_of).isoformat(timespec="minutes"),
        "inventoryAt": inventory_at.isoformat(timespec="seconds") if inventory_at else None,
        "manualInventoryActive": bool(manual_inventory),
        "manualInventoryId": manual_inventory.get("id") if manual_inventory else None,
        "manualInventoryUpdatedAt": (manual_inventory.get("updatedAt") or manual_inventory.get("at")) if manual_inventory else None,
        "sourceName": snapshot["sourceName"],
        "sheetName": snapshot["sheetName"],
        "updatedAt": datetime.now().isoformat(timespec="minutes"),
        "articles": articles,
        "items": items,
        "articleCount": len(articles),
        "snapshotCount": len(items),
        "unmappedCount": len(unmapped_rows),
        "unmappedRows": unmapped_rows,
        "notInSnapshotCount": len(missing_arca),
        "notInSnapshotCodes": [article["code"] for article in missing_arca],
        "cfKg": round(float(cf_grand), 3),
        "scKg": round(float(abs(sc_grand)), 3),
        "estimatedKg": round(float(estimated_total), 3),
    }


@app.get("/api/giacenza")
def api_giacenza() -> dict[str, Any]:
    try:
        return load_daily_inventory()
    except Exception as exc:
        LOGGER.error("Aggiornamento giacenza non riuscito: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Giacenza non aggiornata; controlla la finestra del server.") from exc


@app.put("/api/categoria")
def api_imposta_categoria(payload: dict[str, Any]) -> dict[str, str]:
    code = str(payload.get("code") or "").strip()
    group = str(payload.get("group") or "").strip()
    if not code or len(code) > 100:
        raise HTTPException(status_code=400, detail="Codice articolo non valido.")
    with STATE_LOCK:
        config = _load_type_config()
        if group not in config["gruppi"]:
            raise HTTPException(status_code=400, detail="Categoria non valida.")
        config["codici"][_type_key(code)] = group
        try:
            TYPES_PATH.parent.mkdir(parents=True, exist_ok=True)
            temp_path = TYPES_PATH.with_suffix(".tmp")
            temp_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
            temp_path.replace(TYPES_PATH)
        except OSError as exc:
            LOGGER.error("Salvataggio categoria articolo non riuscito: %s", exc, exc_info=True)
            raise HTTPException(status_code=500, detail="Impossibile salvare la categoria sul server.") from exc
    return {"code": code, "group": group}


@app.get("/api/inventari")
def api_inventari() -> list[dict[str, Any]]:
    with STATE_LOCK:
        if not INVENTORIES_STATE.exists():
            return []
        try:
            inventories = json.loads(INVENTORIES_STATE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            LOGGER.error("Lettura inventari condivisi non riuscita: %s", exc, exc_info=True)
            raise HTTPException(status_code=500, detail="Archivio inventari condivisi non leggibile.") from exc
    if not isinstance(inventories, list):
        raise HTTPException(status_code=500, detail="Archivio inventari condivisi non valido.")
    return inventories


@app.put("/api/inventari/{inventory_id}")
def api_salva_inventario(inventory_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    if payload.get("id") != inventory_id or not isinstance(payload.get("at"), str):
        raise HTTPException(status_code=400, detail="Dati inventario non validi.")
    if not isinstance(payload.get("rows"), list) or not isinstance(payload.get("note", ""), str):
        raise HTTPException(status_code=400, detail="Dati inventario non validi.")
    try:
        encoded = json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Dati inventario non validi.") from exc

    with STATE_LOCK:
        inventories = api_inventari()
        by_id = {inventory["id"]: inventory for inventory in inventories if isinstance(inventory, dict) and isinstance(inventory.get("id"), str)}
        by_id[inventory_id] = json.loads(encoded)
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        temp_path = INVENTORIES_STATE.with_suffix(".tmp")
        try:
            temp_path.write_text(json.dumps(list(by_id.values()), ensure_ascii=False, indent=2), encoding="utf-8")
            temp_path.replace(INVENTORIES_STATE)
        except OSError as exc:
            LOGGER.error("Salvataggio inventario condiviso non riuscito: %s", exc, exc_info=True)
            raise HTTPException(status_code=500, detail="Impossibile salvare l'inventario sul server.") from exc
    return json.loads(encoded)


def _latest_silo_screenshot() -> tuple[datetime, Path]:
    try:
        candidates = []
        for path in SILO_SCREENSHOT_DIR.glob("giacenzesili_*.bmp"):
            match = SILO_SCREENSHOT_PATTERN.fullmatch(path.name)
            if not match:
                continue
            timestamp = datetime.strptime(
                match.group(1) + match.group(2) + match.group(3).ljust(3, "0"),
                "%Y%m%d%H%M%S%f",
            )
            candidates.append((timestamp, path))
    except OSError as exc:
        LOGGER.error("Cartella screenshot silos non disponibile: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Cartella di rete delle giacenze silos non raggiungibile.") from exc
    if not candidates:
        raise HTTPException(status_code=503, detail="Nessuno screenshot giornaliero delle giacenze silos trovato.")
    return max(candidates, key=lambda item: item[0])


def _tesseract_executable() -> str:
    executable = shutil.which("tesseract")
    if executable:
        return executable
    program_files = [
        os.environ.get("ProgramFiles", r"C:\Program Files"),
        os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
    ]
    for folder in program_files:
        candidate = Path(folder) / "Tesseract-OCR" / "tesseract.exe"
        if candidate.is_file():
            return str(candidate)
    raise HTTPException(status_code=503, detail="Tesseract OCR non disponibile sul PC che esegue il server.")


def _parse_silo_ocr(tsv: str) -> list[dict[str, Any]]:
    rows = list(csv.DictReader(StringIO(tsv), delimiter="\t"))
    page = next((row for row in rows if row.get("level") == "1"), None)
    if not page:
        raise ValueError("OCR senza dimensioni immagine.")
    width, height = int(page["width"]), int(page["height"])
    if width <= 0 or height <= 0:
        raise ValueError("Dimensioni screenshot silos non valide.")

    amount_y = [488, 566, 643, 720, 797]
    code_y = [523, 601, 678, 755, 832]
    scale_x, scale_y = width / 1920, height / 1080
    x_start, column_step = 20 * scale_x, 159 * scale_x
    tolerance_y = 12 * scale_y
    quantities: dict[tuple[int, int], tuple[float, float]] = {}
    codes: dict[tuple[int, int], list[tuple[int, str, float]]] = {}

    for row in rows:
        if row.get("level") != "5" or not row.get("text", "").strip():
            continue
        text = row["text"].strip().upper()
        try:
            left, top = int(row["left"]), int(row["top"])
            word_width = int(row["width"])
            confidence = float(row["conf"])
        except (KeyError, TypeError, ValueError):
            continue
        center_x = left + word_width / 2
        column = int((center_x - x_start) // column_step)
        if not 0 <= column < 12:
            continue
        column_left = x_start + column * column_step
        if center_x < column_left + 30 * scale_x:
            continue

        quantity_match = re.fullmatch(r"(\d+(?:[.,]\d+)?)(?:K)?", text)
        if quantity_match:
            for slot, expected_y in enumerate(amount_y):
                if abs(top - expected_y * scale_y) <= tolerance_y:
                    quantity = float(quantity_match.group(1).replace(",", "."))
                    current = quantities.get((column, slot))
                    if current is None or confidence > current[1]:
                        quantities[(column, slot)] = (quantity, confidence)

        if text != "K":
            for slot, expected_y in enumerate(code_y):
                if abs(top - expected_y * scale_y) <= tolerance_y:
                    codes.setdefault((column, slot), []).append((left, text, confidence))

    readings = []
    for column in range(12):
        for slot in range(5):
            quantity, quantity_confidence = quantities.get((column, slot), (0, 0))
            if quantity <= 0:
                continue
            code_parts = sorted(codes.get((column, slot), []))
            code = re.sub(r"[^A-Z0-9]", "", "".join(part[1] for part in code_parts)) or None
            readings.append({
                "id": f"S{column + 1}-L{5 - slot}",
                "silo": f"S{column + 1}",
                "level": 5 - slot,
                "code": code,
                "quantityKg": quantity,
                "confidence": round(quantity_confidence, 1),
            })
    if not rows:
        raise ValueError("Screenshot silos vuoto o non leggibile.")
    return readings


@app.get("/api/giacenza/silos")
def api_giacenza_silos() -> dict[str, Any]:
    captured_at, screenshot = _latest_silo_screenshot()
    try:
        result = subprocess.run(
            [
                _tesseract_executable(),
                str(screenshot),
                "stdout",
                "-l",
                "eng",
                "--psm",
                "11",
                "-c",
                "tessedit_char_whitelist=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
                "tsv",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        LOGGER.error("OCR screenshot silos scaduto: %s", screenshot.name)
        raise HTTPException(status_code=503, detail="Lettura dello screenshot silos scaduta; riprova.") from exc
    except OSError as exc:
        LOGGER.error("Avvio OCR screenshot silos non riuscito: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Impossibile avviare la lettura OCR dello screenshot silos.") from exc
    if result.returncode:
        LOGGER.error("OCR screenshot silos fallito (%s): %s", result.returncode, result.stderr.strip())
        raise HTTPException(status_code=503, detail="Lettura OCR dello screenshot silos non riuscita.")
    try:
        readings = _parse_silo_ocr(result.stdout)
    except (ValueError, csv.Error) as exc:
        LOGGER.error("Screenshot silos non interpretabile: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Formato dello screenshot silos non riconosciuto.") from exc
    return {
        "sourceName": screenshot.name,
        "capturedAt": captured_at.isoformat(timespec="milliseconds"),
        "readings": readings,
    }


@app.get("/api/dashboard/acquisti")
def api_dashboard_acquisti(year: int | None = None) -> dict[str, Any]:
    selected_year = year or datetime.now().year
    if selected_year < 2000 or selected_year > datetime.now().year + 1:
        raise HTTPException(status_code=400, detail="Anno non valido.")
    try:
        return load_purchase_dashboard(selected_year)
    except Exception as exc:
        LOGGER.error("Dashboard acquisti non disponibile: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Dati acquisti Arca non disponibili; controlla la connessione al server.") from exc


def build_inventory_workbook(payload: dict[str, Any], exported_at: datetime | None = None) -> bytes:
    """Excel dell'inventario diviso per tipo di materia prima: codice, materiale e totale."""
    exported_at = exported_at or datetime.now()
    rows = payload.get("rows") or []
    if not isinstance(rows, list) or len(rows) > 5000:
        raise HTTPException(status_code=400, detail="Righe inventario non valide.")
    order = [str(g) for g in (payload.get("groupOrder") or [])]

    def num(value: Any) -> float | None:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        return number if number == number else None

    wb = Workbook()
    ws = wb.active
    ws.title = "Inventario"
    green = PatternFill("solid", fgColor="1F5D3A")
    band = PatternFill("solid", fgColor="D9E7DE")
    light = PatternFill("solid", fgColor="EEF3EF")
    warn = PatternFill("solid", fgColor="FFF4D6")
    thin = Side(style="thin", color="D5DDD7")
    box = Border(top=thin, bottom=thin, left=thin, right=thin)
    kg_format = "#,##0.0;[Red]-#,##0.0;\"–\""

    ws["A1"] = f"Inventario del {exported_at.strftime('%d/%m/%Y')}"
    ws["A1"].font = Font(bold=True, size=14)

    headers = ["Codice", "Materiale", "Totale"]
    head_row = 3
    for col, title in enumerate(headers, 1):
        cell = ws.cell(head_row, col, title)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = green
        cell.border = box
        cell.alignment = Alignment(horizontal="right" if col == 3 else "left", vertical="center")

    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in rows:
        if isinstance(item, dict):
            grouped.setdefault(str(item.get("group") or "ALTRO"), []).append(item)
    names = [g for g in order if g in grouped] + [g for g in grouped if g not in order]

    row_no = head_row
    subtotal_cells: list[str] = []
    for name in names:
        row_no += 1
        for col in range(1, 4):
            cell = ws.cell(row_no, col, name if col == 1 else None)
            cell.fill = band
            cell.font = Font(bold=True)
            cell.border = box
        first = row_no + 1
        for item in grouped[name]:
            row_no += 1
            mapped = bool(item.get("mapped"))
            arca = item.get("arcaCodes") or []
            arca_code = " / ".join(str(c) for c in arca) if isinstance(arca, list) and arca else str(item.get("code") or "")
            values = [arca_code, str(item.get("description") or ""), num(item.get("currentKg")) if mapped else None]
            for col, value in enumerate(values, 1):
                cell = ws.cell(row_no, col, value)
                cell.border = box
                if col == 3:
                    cell.number_format = kg_format
                    cell.font = Font(bold=True)
                if not mapped:
                    cell.fill = warn
        row_no += 1
        ws.cell(row_no, 1, f"Totale {name}")
        sub = ws.cell(row_no, 3, f"=SUM(C{first}:C{row_no - 1})")
        sub.number_format = "#,##0.0"
        for col in range(1, 4):
            ws.cell(row_no, col).font = Font(bold=True, italic=True)
            ws.cell(row_no, col).fill = light
            ws.cell(row_no, col).border = box
        subtotal_cells.append(f"C{row_no}")

    if subtotal_cells:
        row_no += 2
        ws.cell(row_no, 1, "TOTALE")
        total = ws.cell(row_no, 3, "=" + "+".join(subtotal_cells))
        total.number_format = "#,##0.0"
        for col in range(1, 4):
            ws.cell(row_no, col).font = Font(bold=True, color="FFFFFF")
            ws.cell(row_no, col).fill = green
            ws.cell(row_no, col).border = box

    for col, width in enumerate([22, 44, 16], 1):
        ws.column_dimensions[get_column_letter(col)].width = width
    ws.freeze_panes = ws.cell(head_row + 1, 1)
    ws.page_setup.orientation = "portrait"
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.print_title_rows = f"{head_row}:{head_row}"

    buffer = BytesIO()
    wb.save(buffer)
    return buffer.getvalue()


def save_inventory_workbook(content: bytes, exported_at: datetime) -> str:
    filename = f"{exported_at.strftime('%Y.%m.%d')}-Giacenza Magazzino MP - Deriplast Group S.r.l.xlsx"
    destination = INVENTORY_EXPORT_DIR / filename
    temporary_path: Path | None = None
    try:
        INVENTORY_EXPORT_DIR.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=INVENTORY_EXPORT_DIR,
            prefix=".giacenza-export-",
            suffix=".tmp",
            delete=False,
        ) as temporary_file:
            temporary_path = Path(temporary_file.name)
            temporary_file.write(content)
            temporary_file.flush()
            os.fsync(temporary_file.fileno())
        os.replace(temporary_path, destination)
    except OSError as exc:
        LOGGER.error("Salvataggio Excel nella cartella condivisa non riuscito: %s", exc, exc_info=True)
        raise HTTPException(
            status_code=503,
            detail="Impossibile salvare l'Excel nella cartella condivisa. Verifica l'accesso alla rete e riprova.",
        ) from exc
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                LOGGER.warning("File temporaneo Excel non eliminato: %s", exc, exc_info=True)
    return filename


@app.post("/api/giacenza/export")
def api_giacenza_export(payload: dict[str, Any]) -> dict[str, Any]:
    exported_at = datetime.now()
    content = build_inventory_workbook(payload, exported_at)
    filename = save_inventory_workbook(content, exported_at)
    return {"filename": filename}


@app.post("/api/giacenza/import")
async def import_giacenza(file: UploadFile = File(...)) -> dict[str, Any]:
    filename = Path(file.filename or "giacenza.xlsx").name
    if Path(filename).suffix.lower() not in {".xlsx", ".xlsm"}:
        raise HTTPException(status_code=400, detail="Carica un file Excel .xlsx o .xlsm.")
    payload = await file.read()
    if len(payload) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Il file supera il limite di 20 MB.")
    try:
        snapshot = _parse_snapshot(payload, filename)
        previous = _load_snapshot()
        if datetime.fromisoformat(snapshot["snapshotAt"]) < datetime.fromisoformat(previous["snapshotAt"]):
            raise HTTPException(status_code=409, detail="La giacenza caricata è più vecchia di quella già attiva.")
        _save_snapshot(snapshot)
        return {"snapshotAt": snapshot["snapshotAt"], "sourceName": filename, "itemCount": len(snapshot["items"])}
    except HTTPException:
        raise
    except Exception as exc:
        LOGGER.error("Import giacenza non riuscita: %s", exc, exc_info=True)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        await file.close()


@app.get("/api/articoli")
def api_articoli() -> list[dict[str, Any]]:
    try:
        return load_arca_articles()
    except Exception as exc:
        LOGGER.error("Arca non disponibile: %s", exc, exc_info=True)
        raise HTTPException(status_code=503, detail="Arca non disponibile; controlla la finestra del server.") from exc


@app.get("/{requested_path:path}", include_in_schema=False)
def static_file(requested_path: str) -> FileResponse:
    relative_path = requested_path or "index.html"
    if relative_path not in STATIC_FILES:
        raise HTTPException(status_code=404, detail="File non trovato.")

    file_path = BASE_DIR.joinpath(*relative_path.split("/"))
    if not file_path.is_file():
        raise HTTPException(status_code=404, detail="File non trovato.")

    return FileResponse(
        file_path,
        media_type=MIME_TYPES.get(file_path.suffix.lower()),
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


if __name__ == "__main__":
    import uvicorn

    listen_host = os.environ.get("GIACENZE_HOST", "127.0.0.1")
    uvicorn.run("server_giacenze:app", host=listen_host, port=PORT, log_level="info")
