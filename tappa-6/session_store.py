"""
file: session_store.py
======================

Scopo:
    Persiste su filesystem i dati di bootstrap delle sessioni in file
    JSON per session_id. Separa la concern "dove stanno i dati" dalla
    concern "come sono strutturati gli endpoint HTTP".

    Perché su file invece che in memoria:
    La working_memory di Cheshire Cat è EFFIMERA tra le richieste — non
    sopravvive a riconnessioni WebSocket né a cicli di vita dello
    StrayCat. Il nostro compiled_prompt deve essere disponibile ad ogni
    turno conversazionale, quindi DEVE essere su disco.
    Vedi TAPPA1 sezione "Nota sulla working memory".

Fase:
    - bootstrap HTTP: scrive il file
    - ogni turno (hook agent_prompt_prefix): legge il file
    - purge / TTL: elimina il file (tappe 7 e 8)

Invocato da:
    endpoints.py     (write al bootstrap, read su status/export)
    hooks.py         (read per iniettare il prompt nella conversazione)

I/O su disco:
    cat/data/sessions/<session_id>.json       - dati principali
    cat/data/sessions/<session_id>.meta.json  - metadati stato UI (tappa 7)

    Entrambi sono gestiti come scrittura atomica: scrivi in .tmp, poi
    os.replace() per rename atomico. Questo evita di vedere file a metà
    se qualcuno legge mentre stiamo scrivendo (es. lettura hook +
    scrittura import concorrente).

Sicurezza:
    - session_id è validato contro un regex stretto PRIMA di qualsiasi
      operazione su filesystem. Previene path traversal (es. "../../etc/passwd").
    - Tutti i path vengono costruiti con os.path.join nella directory
      dedicata; poi verifichiamo che il path risultante sia ancora
      dentro la directory delle sessioni (belt-and-braces).

Vedi anche:
    endpoints.py
    hooks.py
    TAPPA1 § 3.3
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Optional


# =============================================================================
# CONFIGURAZIONE
# =============================================================================

# Directory base per i file di sessione. Dentro il container il mount è:
#     ./cat/data → /app/cat/data
# quindi /app/cat/data/sessions è host:./cat/data/sessions (creato dal compose).
SESSIONS_DIR = Path("/app/cat/data/sessions")

# Regex per validare session_id ricevuti dagli endpoint.
# Corrisponde al pattern documentato in docs/openapi.yaml:
#     ^s-[a-zA-Z0-9-]+$
# - deve iniziare con "s-" per evitare collisioni con "user" di default del Cat
# - solo alfanumerici e trattini dopo il prefisso
# - lunghezza massima 64 per evitare filename patologici
_SESSION_ID_RE = re.compile(r"^s-[a-zA-Z0-9-]+$")
_MAX_SESSION_ID_LEN = 64


# =============================================================================
# ECCEZIONI
# =============================================================================

class SessionStoreError(Exception):
    """Errore generico dello store. I sottotipi specificano la causa."""


class InvalidSessionIdError(SessionStoreError):
    """session_id non valido (mal formato o troppo lungo)."""


class SessionAlreadyBootstrappedError(SessionStoreError):
    """Tentativo di bootstrap di una sessione già esistente."""


class SessionNotFoundError(SessionStoreError):
    """Lookup di una sessione inesistente."""


# =============================================================================
# UTILITÀ INTERNE
# =============================================================================

def _validate_session_id(session_id: str) -> None:
    """
    Controlla che session_id sia ben formato.

    Fase: chiamata da ogni funzione pubblica prima di costruire path.

    Input:  session_id (str)
    Output: None (ritorna normalmente se ok)
    Errori: InvalidSessionIdError se non valido.
    """
    if not isinstance(session_id, str):
        raise InvalidSessionIdError(f"session_id deve essere stringa, ricevuto {type(session_id).__name__}")
    if len(session_id) == 0 or len(session_id) > _MAX_SESSION_ID_LEN:
        raise InvalidSessionIdError(f"session_id deve essere 1..{_MAX_SESSION_ID_LEN} caratteri")
    if not _SESSION_ID_RE.match(session_id):
        raise InvalidSessionIdError(f"session_id malformato: '{session_id}'")


def _session_path(session_id: str) -> Path:
    """
    Costruisce il path del file di sessione e verifica che sia contenuto
    nella directory delle sessioni (anti path-traversal).

    Fase: chiamata dalle funzioni pubbliche dopo _validate_session_id.

    Input:  session_id (già validato)
    Output: Path assoluto
    Errori: InvalidSessionIdError se il path risulterebbe fuori dalla
            directory (difesa in profondità — in teoria il regex già lo
            impedisce).
    """
    path = (SESSIONS_DIR / f"{session_id}.json").resolve()
    base = SESSIONS_DIR.resolve()
    # path.is_relative_to() esiste in Python 3.9+
    try:
        path.relative_to(base)
    except ValueError:
        raise InvalidSessionIdError(f"path traversal rilevato per session_id '{session_id}'")
    return path


def _ensure_dir() -> None:
    """
    Crea SESSIONS_DIR se non esiste.

    Fase: lazy, alla prima scrittura.
    Side effects: mkdir con parents=True, exist_ok=True.
    """
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)


def _atomic_write_json(path: Path, data: Dict) -> None:
    """
    Scrive un JSON in modo atomico (tempfile + os.replace).

    Serve per garantire che un lettore concorrente non veda mai un file
    a metà. Rilevante perché:
    - l'hook agent_prompt_prefix legge il file ad OGNI turno
    - l'import episodica (tappa 7) riscrive il file

    Input:
        path: Path destinazione finale
        data: dict JSON-serializzabile
    Side effects:
        - crea/rimpiazza atomicamente `path`
        - il tempfile è nella stessa directory del target per garantire
          che os.replace sia un rename atomico (same filesystem)
    """
    _ensure_dir()
    # tempfile nella stessa dir del target → rename atomico
    fd, tmp_path = tempfile.mkstemp(
        prefix=path.name + ".",
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        # Se la scrittura fallisce a metà, rimuovi il temp (best effort)
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _now_iso() -> str:
    """Timestamp ISO 8601 UTC con suffisso Z. Coerente con docs/openapi.yaml."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# =============================================================================
# API PUBBLICA
# =============================================================================

def bootstrap(
    session_id: str,
    topic_slug: str,
    variables: Dict[str, str],
    compiled_prompt: str,
    prompt_edited: bool,
) -> Dict:
    """
    Salva il contesto di bootstrap di una nuova sessione.

    Fase:
        Chiamato dall'endpoint POST /bootstrap, prima che il frontend
        apra il WebSocket per la chat.

    Input:
        session_id:       id effimero dal browser (già validato upstream)
        topic_slug:       slug del topic selezionato
        variables:        valori delle variabili del topic
        compiled_prompt:  prompt già compilato dal frontend
        prompt_edited:    True se l'utente ha modificato il prompt

    Output:
        dict con {session_id, bootstrapped_at} — pronto per BootstrapResponse

    Side effects:
        Crea cat/data/sessions/<session_id>.json

    Errori:
        - InvalidSessionIdError se session_id è malformato
        - SessionAlreadyBootstrappedError se il file esiste già
          (bootstrap è "una volta sola" per session_id, vedi TAPPA1 § 5.1)
    """
    _validate_session_id(session_id)
    path = _session_path(session_id)

    if path.exists():
        raise SessionAlreadyBootstrappedError(
            f"La sessione {session_id} è già stata inizializzata."
        )

    now = _now_iso()
    data = {
        "session_id": session_id,
        "topic_slug": topic_slug,
        "variables": variables,
        "compiled_prompt": compiled_prompt,
        "prompt_edited": prompt_edited,
        "created_at": now,
        "last_activity_at": now,
    }
    _atomic_write_json(path, data)

    return {
        "session_id": session_id,
        "bootstrapped_at": now,
    }


def load(session_id: str) -> Optional[Dict]:
    """
    Carica i dati di bootstrap di una sessione.

    Fase:
        - hook agent_prompt_prefix (ogni turno)
        - endpoint status/export (tappa 7)

    Input:
        session_id: id della sessione

    Output:
        dict con i dati, oppure None se il file non esiste.
        Ritornare None invece che lanciare permette al chiamante di
        decidere: nell'hook, se non c'è bootstrap lasciamo il prompt
        di default del Cat (nessun errore utente).

    Errori:
        InvalidSessionIdError se session_id è malformato.

    Tolleranza:
        Se il file esiste ma è corrotto (JSON non valido), logga warning
        su stderr e ritorna None. Una sessione con file corrotto si
        comporta come sessione inesistente — l'utente vede risposte del
        Cat con prompt default ma la chat non si blocca.
    """
    _validate_session_id(session_id)
    path = _session_path(session_id)

    if not path.exists():
        return None

    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        # Non propagare: meglio comportarsi come "no bootstrap" che
        # killare la conversazione dell'utente.
        import sys
        print(f"[session_store] file sessione corrotto {path}: {e}", file=sys.stderr)
        return None


def touch_last_activity(session_id: str) -> None:
    """
    Aggiorna last_activity_at sul file di sessione.

    Fase:
        Ogni turno conversazionale (hook before_cat_reads_message).
        Usato dal task TTL (tappa 7) per decidere cosa purgare.

    Input:
        session_id

    Side effects:
        Modifica atomica del campo last_activity_at. Se il file non
        esiste, no-op silenzioso (non vogliamo spammare errori se il Cat
        gira senza bootstrap, scenario normale in tappa 5).

    Errori:
        InvalidSessionIdError se malformato.
    """
    _validate_session_id(session_id)
    data = load(session_id)
    if data is None:
        return  # no-op per sessioni non bootstrappate

    data["last_activity_at"] = _now_iso()
    _atomic_write_json(_session_path(session_id), data)
