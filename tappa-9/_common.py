"""
file: scripts/_common.py
========================

Scopo:
    Utilità condivise dai due script della pipeline documentale:
      - preprocess_docs.py
      - ingest_processed_docs.py

Fase:
    Importato dagli script al momento dell'esecuzione.

Non e' un modulo destinato ad essere installato come package: vive
accanto agli script ed e' importato via path relativo (stesso
directory). Lo script principale aggiunge la cartella al sys.path.

Vedi anche:
    scripts/preprocess_docs.py
    scripts/ingest_processed_docs.py
    MAINTENANCE.md § 7 (ingestione documenti)
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Dict, Optional


# =============================================================================
# LOGGING MINIMALE
# =============================================================================

# Semplici livelli di log colorati per CLI. Niente dipendenze esterne
# come colorama — usiamo ANSI diretti, funzionano su Linux/macOS/WSL.
# Windows terminal nativo dal 2020 li supporta anche lui.

_COLORS = {
    "info":  "\033[0;36m",  # ciano
    "warn":  "\033[0;33m",  # giallo
    "err":   "\033[0;31m",  # rosso
    "ok":    "\033[0;32m",  # verde
    "reset": "\033[0m",
}

# Disabilita colori se stdout non e' un TTY (pipe, redirect) o su richiesta.
_USE_COLOR = sys.stdout.isatty() and os.environ.get("NO_COLOR") is None


def _tag(level: str) -> str:
    label = level.upper().ljust(5)
    if not _USE_COLOR:
        return f"[{label}]"
    c = _COLORS.get(level, "")
    return f"{c}[{label}]{_COLORS['reset']}"


def log_info(msg: str) -> None:
    print(f"{_tag('info')} {msg}")


def log_warn(msg: str) -> None:
    print(f"{_tag('warn')} {msg}", file=sys.stderr)


def log_err(msg: str) -> None:
    print(f"{_tag('err')} {msg}", file=sys.stderr)


def log_ok(msg: str) -> None:
    print(f"{_tag('ok')} {msg}")


# =============================================================================
# HASH FILE
# =============================================================================

def file_sha256(path: Path) -> str:
    """
    Calcola SHA-256 di un file leggendolo in blocchi.

    Input:  path (Path o str)
    Output: stringa esadecimale di 64 caratteri
    Usato per:
      - meta file dei documenti preprocessati
      - tracciamento delle ingestioni (idempotenza)

    Implementazione:
        Blocchi da 64 KB per non caricare in memoria file grandi.
    """
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(64 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# =============================================================================
# JSON I/O SEMPLICE
# =============================================================================

def read_json(path: Path) -> Optional[Dict]:
    """
    Legge un file JSON. Ritorna None se il file non esiste; lancia
    JSONDecodeError se esiste ma e' corrotto (vogliamo saperlo).
    """
    if not path.exists():
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, data: Dict) -> None:
    """
    Scrive un file JSON in modo atomico (tempfile + os.replace).
    Usato dal manifest del preprocess e dal tracking dell'ingest.
    """
    import tempfile

    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
