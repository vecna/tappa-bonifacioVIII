"""
file: logs.py
=============

Scopo:
    Gestisce i log applicativi del plugin in formato JSONL append-only
    con rotazione giornaliera. Responsabilità:
      - scrittura thread-safe di un record per evento significativo
      - generazione di log_id univoci nel giorno (YYYY-MM-DD-NNNN)
      - lettura filtrata per lista e dettaglio

Fase:
    - write_event: chiamato da endpoints.py (bootstrap, purge) e da
      hooks.py (turno conversazionale)
    - list_logs / get_log: chiamati dagli endpoint /public/api/logs

I/O su disco:
    /app/cat/data/logs/YYYY-MM-DD.jsonl (= host ./cat/data/logs/)
    - append-only: ogni record una riga di JSON
    - un file per giorno UTC, rotazione al primo write del giorno dopo
    - mai modifichiamo righe esistenti

Thread safety:
    FastAPI serve le richieste HTTP in thread pool. Due richieste
    simultanee (es. due bootstrap concorrenti) potrebbero:
      - produrre log_id duplicati
      - interleavare byte della stessa riga

    Mitigazione:
      - _write_lock su tutto il ciclo "determina log_id → scrivi riga"
      - open+write+close del file per ogni record: niente buffer lasciati
        aperti (no rischio di perdere una riga a metà se il processo
        muore)
      - il lock è module-scope, quindi globale al processo Cat. Basta
        perché nel nostro deploy c'è un solo processo Cat.

Privacy:
    I log su disco contengono ANCHE session_id e compiled_prompt.
    Gli endpoint di lettura (list_logs, get_log) filtrano questi
    campi secondo la policy TAPPA1 § 6.6:
      - lista:    solo log_id, timestamp, topic_slug, variables
      - dettaglio: + compiled_prompt, prompt_edited (mai session_id)
      - mai risposte del bot o testi di chat (non sono nei log)

Vedi anche:
    TAPPA1 § 6.6        (policy privacy pagina log)
    TAPPA1 § 8          (formato JSONL)
    docs/openapi.yaml   (LogListItem, LogDetail)
"""

from __future__ import annotations

import json
import os
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional


# =============================================================================
# CONFIGURAZIONE
# =============================================================================

LOGS_DIR = Path("/app/cat/data/logs")

# Lock globale per scrittura. Acquisito attorno alla sequenza
# "determina counter → apri file → scrivi → chiudi" così due thread
# non possono riassegnarsi lo stesso log_id.
_write_lock = threading.Lock()

# Cache: counter massimo conosciuto per data (UTC). Popolato alla prima
# scrittura del giorno leggendo il file esistente, poi incrementato in
# memoria. Resetta ad ogni nuovo giorno.
# Struttura: {"YYYY-MM-DD": int}
_counter_cache: Dict[str, int] = {}


# =============================================================================
# UTILITÀ
# =============================================================================

def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _date_str(dt: Optional[datetime] = None) -> str:
    """Stringa YYYY-MM-DD UTC."""
    return (dt or _now_utc()).strftime("%Y-%m-%d")


def _timestamp_iso(dt: Optional[datetime] = None) -> str:
    """Timestamp ISO 8601 UTC con suffisso Z."""
    return (dt or _now_utc()).strftime("%Y-%m-%dT%H:%M:%SZ")


def _log_file_path(date_str: str) -> Path:
    """Path del file JSONL di un dato giorno."""
    return LOGS_DIR / f"{date_str}.jsonl"


def _ensure_logs_dir() -> None:
    """Crea LOGS_DIR se non esiste. Idempotente."""
    LOGS_DIR.mkdir(parents=True, exist_ok=True)


def _read_existing_max_counter(date_str: str) -> int:
    """
    Scansiona il file del giorno e ritorna il counter massimo già scritto.

    Chiamato UNA VOLTA per giorno, alla prima scrittura, per rispettare
    i log pre-esistenti (caso: restart del container a mezzo giorno).

    Input:  date_str "YYYY-MM-DD"
    Output: int (0 se file assente o vuoto)

    Robustezza:
        Legge riga per riga, ignora righe non-JSON. Estrae il counter
        dalla fine del log_id. Se il file è corrotto in punti random,
        facciamo comunque un tentativo onesto.
    """
    path = _log_file_path(date_str)
    if not path.exists():
        return 0

    max_n = 0
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                log_id = rec.get("log_id")
                if not isinstance(log_id, str):
                    continue
                # Formato atteso: "YYYY-MM-DD-NNNN"
                parts = log_id.rsplit("-", 1)
                if len(parts) != 2:
                    continue
                try:
                    n = int(parts[1])
                except ValueError:
                    continue
                if n > max_n:
                    max_n = n
    except OSError as e:
        print(f"[logs] errore lettura {path}: {e}", file=sys.stderr)

    return max_n


def _next_log_id(date_str: str) -> str:
    """
    Genera il prossimo log_id del giorno, gestendo cache e cold-start.

    DEVE essere chiamato dentro _write_lock.

    Input:  date_str (il giorno del record — tipicamente oggi UTC)
    Output: string "YYYY-MM-DD-NNNN"
    """
    if date_str not in _counter_cache:
        _counter_cache[date_str] = _read_existing_max_counter(date_str)
    _counter_cache[date_str] += 1
    # Pulizia cache: ragionevolmente teniamo solo gli ultimi 3 giorni
    # per evitare che cresca senza controllo (uptime molto lungo).
    if len(_counter_cache) > 5:
        for old_date in sorted(_counter_cache.keys())[:-3]:
            del _counter_cache[old_date]
    return f"{date_str}-{_counter_cache[date_str]:04d}"


# =============================================================================
# SCRITTURA
# =============================================================================

def write_event(
    event: str,
    session_id: str,
    topic_slug: str,
    variables: Dict[str, str],
    compiled_prompt: str,
    prompt_edited: bool,
) -> Optional[str]:
    """
    Scrive un record di log JSONL.

    Input:
        event:            "bootstrap" | "turn" | "session_purged"
        session_id:       id di sessione
        topic_slug:       slug del topic della sessione
        variables:        dict variabili
        compiled_prompt:  prompt compilato (per bootstrap, può essere
                          la versione corrente letta dal session_store
                          per eventi successivi)
        prompt_edited:    bool

    Output:
        log_id generato (stringa) oppure None se la scrittura è fallita
        (loggiamo su stderr ma non rilanciamo: il log è side-info,
        non vogliamo bloccare la conversazione per un errore filesystem)

    Side effects:
        append di una riga al file del giorno corrente
    """
    now = _now_utc()
    date_str = _date_str(now)
    path = _log_file_path(date_str)

    try:
        with _write_lock:
            _ensure_logs_dir()
            log_id = _next_log_id(date_str)

            record = {
                "log_id": log_id,
                "timestamp": _timestamp_iso(now),
                "session_id": session_id,
                "topic_slug": topic_slug,
                "variables": variables or {},
                "compiled_prompt": compiled_prompt or "",
                "prompt_edited": bool(prompt_edited),
                "event": event,
            }

            # Apertura in "a" (append) + encoding utf-8. json.dumps con
            # ensure_ascii=False per avere caratteri unicode reali nel
            # file (più leggibile a occhio se qualcuno lo apre a mano).
            # newline finale esplicita: "\n" è safe anche su Windows
            # perché apriamo in text mode con encoding esplicito.
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
                f.flush()  # best-effort: riduce finestra di perdita in caso di crash

            return log_id
    except Exception as e:
        print(f"[logs] scrittura log fallita: {e}", file=sys.stderr)
        return None


# =============================================================================
# LETTURA
# =============================================================================

def list_logs(
    date: Optional[str] = None,
    topic: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
) -> Dict:
    """
    Restituisce una lista di log con PRIVACY FILTER applicato.

    Policy (TAPPA1 § 6.6):
    - espone solo: log_id, timestamp, topic_slug, variables
    - NON espone: session_id, compiled_prompt, prompt_edited, event

    Input:
        date:   "YYYY-MM-DD" oppure None. Se None, scansiona i file
                dal più recente al più vecchio fino a raccogliere
                `limit + offset` record.
        topic:  filtra per topic_slug esatto
        limit:  1..500
        offset: 0..inf

    Output:
        { "total": N, "items": [LogListItem...] }
        `total` è il conteggio POST-filtro pre-paginazione.

    Performance:
        Scan lineare dei file. Accettabile per volumi bassi (decine
        di sessioni/giorno). Se un giorno superiamo le ~10k righe/file,
        rivedere (vedi TAPPA1 § 8.4).
    """
    # Clamp dei parametri per evitare abusi.
    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))

    if not LOGS_DIR.exists():
        return {"total": 0, "items": []}

    # Seleziona i file da scansionare.
    if date:
        files = [_log_file_path(date)]
    else:
        # Tutti i file del pattern, ordinati dal più recente.
        # glob dà stringhe tipo "2026-04-18.jsonl", il sort lex corrisponde
        # all'ordine cronologico grazie al formato YYYY-MM-DD.
        files = sorted(LOGS_DIR.glob("20??-??-??.jsonl"), reverse=True)

    matched: List[Dict] = []
    for path in files:
        if not path.exists():
            continue
        try:
            # Leggiamo le righe in memoria per poi invertirle (più
            # recenti prima). Per un singolo file < 10k righe è veloce.
            with open(path, "r", encoding="utf-8") as f:
                lines = f.readlines()
        except OSError as e:
            print(f"[logs] errore lettura {path}: {e}", file=sys.stderr)
            continue

        # Più recenti in alto: leggiamo le righe al contrario del file
        # (dato che il file è append-only, la riga più recente è l'ultima).
        for line in reversed(lines):
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue

            # Filtro topic, se specificato.
            if topic and rec.get("topic_slug") != topic:
                continue

            # PRIVACY FILTER: costruisci l'item pubblico esplicitamente,
            # non rimuovere campi. Cosi' se in futuro aggiungiamo campi
            # "sensibili" non rischiano di finire pubblici per dimenticanza.
            matched.append({
                "log_id": rec.get("log_id", ""),
                "timestamp": rec.get("timestamp", ""),
                "topic_slug": rec.get("topic_slug", ""),
                "variables": rec.get("variables", {}),
            })

    total = len(matched)
    page = matched[offset : offset + limit]
    return {"total": total, "items": page}


def get_log(log_id: str) -> Optional[Dict]:
    """
    Cerca un log per log_id, restituendo i campi pubblici del dettaglio.

    Policy dettaglio (TAPPA1 § 6.6):
    - espone: log_id, timestamp, topic_slug, variables,
              compiled_prompt, prompt_edited
    - NON espone: session_id, event

    Input:
        log_id: "YYYY-MM-DD-NNNN"
    Output:
        dict col dettaglio, oppure None se non trovato
    """
    # Estrai la data dal prefisso per aprire solo il file giusto.
    # Evita scan di tutti i log se il log_id è ben formato.
    if not isinstance(log_id, str) or len(log_id) < 10:
        return None
    date_str = log_id[:10]
    # Validazione rozza formato (evita path traversal via log_id malizioso)
    try:
        datetime.strptime(date_str, "%Y-%m-%d")
    except ValueError:
        return None

    path = _log_file_path(date_str)
    if not path.exists():
        return None

    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if rec.get("log_id") != log_id:
                    continue

                # PRIVACY FILTER: costruisci il dettaglio esplicitamente.
                return {
                    "log_id": rec.get("log_id", ""),
                    "timestamp": rec.get("timestamp", ""),
                    "topic_slug": rec.get("topic_slug", ""),
                    "variables": rec.get("variables", {}),
                    "compiled_prompt": rec.get("compiled_prompt", ""),
                    "prompt_edited": bool(rec.get("prompt_edited", False)),
                }
    except OSError as e:
        print(f"[logs] errore lettura {path}: {e}", file=sys.stderr)

    return None
