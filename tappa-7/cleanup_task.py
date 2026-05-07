"""
file: cleanup_task.py
=====================

Scopo:
    Task periodico in background che purga le sessioni inattive da
    più di PLUGIN_SESSION_TTL_HOURS. Compensa il caso in cui il browser
    non sia riuscito a mandare il sendBeacon di purge (crash, perdita
    rete, chiusura forzata).

Fase:
    Avviato al caricamento del plugin (hook @plugin activated in hooks.py),
    fermato al deactivated. Gira in un thread demone.

Invocato da:
    hooks.py (lifecycle @plugin)

Configurazione:
    Via env vars lette dal compose:
    - PLUGIN_SESSION_TTL_HOURS      (default 24)
    - PLUGIN_CLEANUP_INTERVAL_MIN   (default 30)

Sicurezza di concorrenza:
    Il task legge e cancella file di sessione mentre altri thread (hook
    agent_prompt_prefix, endpoint HTTP) potrebbero leggerli/scriverli.
    Usiamo os.unlink che è atomico; letture su file cancellato producono
    FileNotFoundError gestito dal session_store (ritorna None).

Vedi anche:
    TAPPA1 § 3.1 punto (b)
    episodic_io.purge
"""

from __future__ import annotations

import os
import sys
import threading
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path

from . import session_store
from . import episodic_io


# -----------------------------------------------------------------------------
# STATO INTERNO (singleton)
# -----------------------------------------------------------------------------

_thread: threading.Thread = None
_stop_event = threading.Event()


def _get_config() -> tuple[int, int]:
    """
    Legge TTL e intervallo dall'ambiente. Fallback ai default.
    Output: (ttl_hours, interval_minutes)
    """
    try:
        ttl = int(os.environ.get("PLUGIN_SESSION_TTL_HOURS", "24"))
    except ValueError:
        ttl = 24
    try:
        interval = int(os.environ.get("PLUGIN_CLEANUP_INTERVAL_MIN", "30"))
    except ValueError:
        interval = 30
    # Paletti di sicurezza: TTL almeno 1h, intervallo almeno 5min
    return max(ttl, 1), max(interval, 5)


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(s: str) -> datetime:
    """
    Parsing robusto di un timestamp ISO 8601 del formato che noi scriviamo
    (`YYYY-MM-DDTHH:MM:SSZ`). Ritorna aware UTC.
    """
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    return datetime.fromisoformat(s)


def _find_expired(ttl_hours: int) -> list[str]:
    """
    Scansiona SESSIONS_DIR e ritorna gli id di sessione con
    last_activity_at più vecchio del TTL.

    Robustezza:
        - file mal formati/illegibili vengono ignorati silenziosamente
        - file .meta.json vengono saltati (non sono bootstrap)
        - file che non matchano pattern nome vengono saltati
    """
    expired = []
    cutoff = _now_utc() - timedelta(hours=ttl_hours)

    try:
        entries = list(session_store.SESSIONS_DIR.iterdir())
    except FileNotFoundError:
        return expired

    for path in entries:
        # Solo file s-<id>.json, niente .meta.json
        if not path.is_file():
            continue
        if not path.name.endswith(".json") or path.name.endswith(".meta.json"):
            continue
        if not path.name.startswith("s-"):
            continue
        session_id = path.stem  # "s-abc.json" → "s-abc"

        try:
            data = session_store.load(session_id)
        except session_store.InvalidSessionIdError:
            continue
        if data is None:
            continue

        last = data.get("last_activity_at") or data.get("created_at")
        if not last:
            continue

        try:
            last_dt = _parse_iso(last)
        except (ValueError, TypeError):
            # Timestamp corrotto: meglio mantenerlo che cancellarlo
            # per errore. Logga e salta.
            print(f"[cleanup] timestamp non parsabile per {session_id}: {last}", file=sys.stderr)
            continue

        if last_dt < cutoff:
            expired.append(session_id)

    return expired


def _run_loop(cat_instance=None) -> None:
    """
    Loop principale del task. Dorme `interval` minuti tra un ciclo e
    l'altro. Si interrompe quando _stop_event è set.

    Usa _stop_event.wait(timeout) invece di time.sleep per poter
    terminare pulitamente al deactivated del plugin.
    """
    ttl_hours, interval_min = _get_config()
    print(f"[cleanup] task avviato: TTL={ttl_hours}h, intervallo={interval_min}min",
          file=sys.stderr)

    # Primo ciclo dopo 1 minuto dal boot, per dare tempo al Cat di partire.
    first_delay_s = 60
    if _stop_event.wait(first_delay_s):
        return

    while not _stop_event.is_set():
        try:
            expired = _find_expired(ttl_hours)
            if expired:
                print(f"[cleanup] purge di {len(expired)} sessioni scadute", file=sys.stderr)
                for sid in expired:
                    try:
                        episodic_io.purge(sid, cat_instance=cat_instance)
                    except Exception as e:
                        print(f"[cleanup] errore purge {sid}: {e}", file=sys.stderr)
        except Exception as e:
            print(f"[cleanup] errore nel ciclo: {e}", file=sys.stderr)

        # Attesa interrompibile
        if _stop_event.wait(interval_min * 60):
            break

    print("[cleanup] task terminato", file=sys.stderr)


def start() -> None:
    """Avvia il task se non già in corsa. Idempotente."""
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    _stop_event.clear()
    _thread = threading.Thread(target=_run_loop, name="session-cleanup", daemon=True)
    _thread.start()


def stop() -> None:
    """Ferma il task. Best-effort: non aspetta il join (daemon)."""
    _stop_event.set()
