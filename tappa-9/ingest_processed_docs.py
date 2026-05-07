#!/usr/bin/env python3
"""
file: scripts/ingest_processed_docs.py
======================================

Scopo:
    Ingerisce i file preprocessati da data/processed/ nella memoria
    dichiarativa del Cat via endpoint POST /rabbithole/ (multipart).

    Mantiene un file di tracking data/processed/.ingested.json che
    mappa <path relativo> -> <hash del file processato + timestamp>,
    cosi' re-lanciare lo script non reinvia gli stessi documenti.

Flusso:
    1. Leggi .ingested.json (se esiste)
    2. Per ogni file in --input-dir (ricorsivo), esclusi .meta.json e
       file nascosti:
         a. Calcola hash del file
         b. Se file gia' ingerito con stesso hash: SKIP
         c. Altrimenti: POST multipart a /rabbithole/
         d. Se successo: aggiorna .ingested.json
    3. Scrivi .ingested.json aggiornato

Endpoint RabbitHole:
    POST /rabbithole/
    Content-Type: multipart/form-data
    Campi form:
      - file: il file vero
      - chunk_size (int, opzionale)
      - chunk_overlap (int, opzionale)

Uso:
    python3 scripts/ingest_processed_docs.py
        [--input-dir DIR]
        [--cat-url URL]
        [--chunk-size N]
        [--chunk-overlap N]
        [--timeout SECONDS]
        [--dry-run]
        [--force]

Default:
    --input-dir   data/processed
    --cat-url     http://localhost:1303
    --chunk-size  400
    --chunk-overlap 100
    --timeout     300   (per PDF grandi)

Dipendenze:
    requests  (pip install requests)

Vedi anche:
    scripts/_common.py
    scripts/preprocess_docs.py
    MAINTENANCE.md § 7
    https://cheshire-cat-ai.github.io/docs/API_Documentation/rabbit_hole/
"""

from __future__ import annotations

import argparse
import mimetypes
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Optional

sys.path.insert(0, str(Path(__file__).parent))
from _common import file_sha256, read_json, write_json, log_info, log_warn, log_err, log_ok


# =============================================================================
# COSTANTI E DEFAULT
# =============================================================================

DEFAULT_INPUT_DIR = "data/processed"
DEFAULT_CAT_URL = "http://localhost:1303"
DEFAULT_CHUNK_SIZE = 400
DEFAULT_CHUNK_OVERLAP = 100
DEFAULT_TIMEOUT = 300  # secondi — l'embedding di PDF grandi puo' richiedere tempo

TRACKING_FILENAME = ".ingested.json"

# MIME types accettati nativamente dal RabbitHole di CCat v1.
# Se il file non matcha, lo script warning e skippa.
# .md e' text/markdown ma alcuni MIME guess lo danno come text/plain;
# accettiamo entrambi.
SUPPORTED_MIMES = {
    "text/plain",
    "text/markdown",
    "application/pdf",
}


# =============================================================================
# GUESS MIME
# =============================================================================

def guess_mime(path: Path) -> str:
    """
    Guess del MIME type del file.

    mimetypes non riconosce sempre .md; aggiungiamo fallback manuale.

    Input:  path
    Output: string MIME, oppure 'application/octet-stream' se sconosciuto
    """
    mime, _ = mimetypes.guess_type(str(path))
    if mime:
        return mime
    ext = path.suffix.lower()
    if ext in (".md", ".markdown"):
        return "text/markdown"
    if ext in (".txt", ".text"):
        return "text/plain"
    return "application/octet-stream"


# =============================================================================
# TRACKING FILE
# =============================================================================

def load_tracking(input_dir: Path) -> Dict[str, Dict]:
    """
    Carica il file di tracking .ingested.json.

    Output:
        dict { relative_path: { "sha256": "...", "ingested_at": "..." } }
        oppure {} se il file non esiste
    """
    path = input_dir / TRACKING_FILENAME
    data = read_json(path)
    if not data:
        return {}
    # format check minimale
    if not isinstance(data, dict) or "items" not in data:
        log_warn(f"tracking file {path} non riconosciuto, ignoro")
        return {}
    return data.get("items", {})


def save_tracking(input_dir: Path, items: Dict[str, Dict]) -> None:
    """Salva il file di tracking."""
    path = input_dir / TRACKING_FILENAME
    write_json(path, {
        "format": "ccat-ingest-tracking",
        "format_version": "1.0.0",
        "updated_at": _now_iso(),
        "items": items,
    })


# =============================================================================
# UPLOAD
# =============================================================================

def upload_one(
    file_path: Path,
    cat_url: str,
    chunk_size: int,
    chunk_overlap: int,
    timeout: int,
) -> bool:
    """
    POST multipart a /rabbithole/ del Cat.

    Input:
        file_path: path assoluto del file da uploadare
        cat_url: base URL del Cat (es. http://localhost:1303)
        chunk_size, chunk_overlap: parametri di splitting del RabbitHole
        timeout: timeout HTTP in secondi

    Output:
        True se upload riuscito (HTTP 200), False altrimenti.

    Errori:
        - requests.ConnectionError: Cat non raggiungibile -> log e False
        - timeout: log e False
        - 4xx/5xx: log e False
    """
    try:
        import requests  # type: ignore
    except ImportError:
        log_err("modulo 'requests' mancante. Installa con: pip install requests")
        return False

    url = cat_url.rstrip("/") + "/rabbithole/"
    mime = guess_mime(file_path)

    # Se il MIME non e' supportato, skip invece di uploadare invano.
    if mime not in SUPPORTED_MIMES:
        log_warn(
            f"SKIP {file_path.name}: MIME '{mime}' non supportato dal "
            f"RabbitHole nativo. Supportati: {sorted(SUPPORTED_MIMES)}"
        )
        return False

    # Apertura del file al momento dell'upload (non prima, per evitare
    # di tenere handle aperti lungo tutto lo script).
    try:
        with open(file_path, "rb") as fh:
            files = {
                "file": (file_path.name, fh, mime),
            }
            data = {
                "chunk_size": str(chunk_size),
                "chunk_overlap": str(chunk_overlap),
            }
            resp = requests.post(url, files=files, data=data, timeout=timeout)
    except requests.exceptions.ConnectionError:
        log_err(f"impossibile connettersi a {url}. Il Cat e' avviato su quell'URL?")
        return False
    except requests.exceptions.Timeout:
        log_err(f"timeout upload {file_path.name} dopo {timeout}s")
        return False
    except Exception as e:
        log_err(f"errore upload {file_path.name}: {e}")
        return False

    if resp.status_code == 200:
        log_ok(f"UPLOADED {file_path.name}")
        return True

    # Errore di protocollo: log dettagliato per debugging.
    body_snippet = ""
    try:
        body_snippet = resp.text[:300]
    except Exception:
        pass
    log_err(f"upload {file_path.name} ha risposto HTTP {resp.status_code}: {body_snippet}")
    return False


# =============================================================================
# MAIN
# =============================================================================

def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def iter_candidate_files(input_dir: Path):
    """
    Genera tutti i file da considerare per ingest: ricorsivo, escluso
    i manifest .meta.json, i file nascosti (prefisso .) e gli stessi
    file di tracking.
    """
    for p in sorted(input_dir.rglob("*")):
        if not p.is_file():
            continue
        name = p.name
        if name.startswith("."):
            continue
        if name.endswith(".meta.json"):
            continue
        if name == TRACKING_FILENAME:
            continue
        yield p


def main() -> int:
    ap = argparse.ArgumentParser(description="Ingest documenti processati nella memoria dichiarativa CCat")
    ap.add_argument("--input-dir", default=DEFAULT_INPUT_DIR, help=f"default: {DEFAULT_INPUT_DIR}")
    ap.add_argument("--cat-url", default=DEFAULT_CAT_URL, help=f"default: {DEFAULT_CAT_URL}")
    ap.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE,
                    help=f"default: {DEFAULT_CHUNK_SIZE}")
    ap.add_argument("--chunk-overlap", type=int, default=DEFAULT_CHUNK_OVERLAP,
                    help=f"default: {DEFAULT_CHUNK_OVERLAP}")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT,
                    help=f"timeout HTTP per upload in secondi, default: {DEFAULT_TIMEOUT}")
    ap.add_argument("--dry-run", action="store_true", help="mostra cosa farebbe, senza uploadare")
    ap.add_argument("--force", action="store_true", help="re-upload anche file con hash invariato")
    args = ap.parse_args()

    input_dir = Path(args.input_dir).resolve()
    if not input_dir.exists() or not input_dir.is_dir():
        log_err(f"input-dir non esiste o non e' directory: {input_dir}")
        return 2

    tracking = load_tracking(input_dir)
    log_info(f"tracking: {len(tracking)} ingestioni precedenti registrate")

    counters = {"uploaded": 0, "skipped": 0, "error": 0}
    to_track: Dict[str, Dict] = dict(tracking)  # copia per aggiornamenti

    for src in iter_candidate_files(input_dir):
        relative = str(src.relative_to(input_dir))

        try:
            current_hash = file_sha256(src)
        except OSError as e:
            log_err(f"errore lettura {relative}: {e}")
            counters["error"] += 1
            continue

        prev = tracking.get(relative)
        if prev and prev.get("sha256") == current_hash and not args.force:
            log_info(f"SKIP {relative} (gia' ingerito, hash invariato)")
            counters["skipped"] += 1
            continue

        if args.dry_run:
            log_info(f"(DRY) WOULD UPLOAD {relative}")
            counters["uploaded"] += 1
            continue

        ok = upload_one(
            src,
            cat_url=args.cat_url,
            chunk_size=args.chunk_size,
            chunk_overlap=args.chunk_overlap,
            timeout=args.timeout,
        )
        if ok:
            to_track[relative] = {
                "sha256": current_hash,
                "ingested_at": _now_iso(),
            }
            counters["uploaded"] += 1
        else:
            counters["error"] += 1

    if not args.dry_run:
        try:
            save_tracking(input_dir, to_track)
        except Exception as e:
            log_err(f"errore salvando tracking: {e}")
            # Non e' fatale per l'uscita, ma segnaliamo con warning.
            counters["error"] += 1

    log_ok(
        f"fatto: uploaded={counters['uploaded']}, skipped={counters['skipped']}, "
        f"errors={counters['error']}"
    )
    return 0 if counters["error"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
