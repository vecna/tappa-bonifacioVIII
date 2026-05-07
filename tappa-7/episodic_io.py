"""
file: episodic_io.py
====================

Scopo:
    Operazioni sulla memoria episodica di una singola sessione:
      - status: stato UI-friendly (empty/present/imported/reset + contatori)
      - export: raccoglie i punti Qdrant e costruisce il JSON condivisibile
      - import: sostituisce integralmente i punti della sessione con quelli del file
      - reset:  svuota tutti i punti della sessione
      - purge:  elimina sessione + bootstrap + (tappa 8: riga di log)

Isolamento per sessione:
    CCat filtra automaticamente l'episodica per user_id. Nel nostro
    design user_id == session_id, quindi scrivere/leggere/cancellare
    con metadata={"source": session_id} isola tutto correttamente.

    NOTA: in realtà CCat usa chiavi standard nel payload Qdrant. Qui
    filtriamo col metadata key "source" perché è quello che CCat
    effettivamente scrive negli episodici (vedi agent del Cat v1).

Fase:
    - export/status: qualsiasi (richiesti dalla UI anche in preflight)
    - import:        qualsiasi (sostituisce bootstrap + episodica)
    - reset:         qualsiasi
    - purge:         pagehide o TTL

Invocato da:
    endpoints.py (tappa 7)
    cleanup_task.py (tappa 7 — TTL)

I/O:
    - Qdrant (via cat.memory.vectors.episodic)
    - cat/data/sessions/<sid>.json       (bootstrap)
    - cat/data/sessions/<sid>.meta.json  (stato UI)

Vedi anche:
    TAPPA1 § 3.1, § 5, § 7
    fingerprint.py
    session_store.py
"""

from __future__ import annotations

import json
import os
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from . import session_store
from . import fingerprint


# =============================================================================
# COSTANTI
# =============================================================================

# Formato di export: lo scriviamo dentro ogni file JSON esportato e lo
# verifichiamo agli import. Deve coincidere con docs/openapi.yaml schema
# EpisodicSession.
FORMAT_NAME = "ccat-episodic-session"
FORMAT_VERSION = "1.0.0"

# Path dei file meta (stato UI-friendly)
SESSIONS_DIR = session_store.SESSIONS_DIR


# =============================================================================
# ECCEZIONI
# =============================================================================

class EpisodicError(Exception):
    """Errore generico in operazioni episodiche."""


class EmbedderMismatchError(EpisodicError):
    """Fingerprint dell'embedder del file non combacia con l'istanza."""
    def __init__(self, file_fp: str, instance_fp: str):
        super().__init__("Embedder fingerprint mismatch")
        self.file_fingerprint = file_fp
        self.instance_fingerprint = instance_fp


class BadFormatError(EpisodicError):
    """Payload di import con schema non valido."""


# =============================================================================
# META FILE (stato UI)
# =============================================================================
#
# File separato dal bootstrap. Contiene solo:
#   { "state": "empty"|"present"|"imported"|"reset" }
# Lo stato è un'etichetta mostrata in UI che ricorda l'ULTIMA operazione.
# Non riflette la realtà di Qdrant (che è sempre "empty" o "present"):
# è un residuo semantico pensato per l'utente ("ho appena importato").
# =============================================================================

def _meta_path(session_id: str) -> Path:
    """Path del file meta per la sessione."""
    session_store._validate_session_id(session_id)
    return (SESSIONS_DIR / f"{session_id}.meta.json").resolve()


def _write_meta(session_id: str, state: str) -> None:
    """Scrive lo stato UI nel file meta. Atomico."""
    path = _meta_path(session_id)
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"state": state}, f)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_meta(session_id: str) -> Optional[Dict]:
    """Legge lo stato UI. None se il file non esiste o è corrotto."""
    path = _meta_path(session_id)
    if not path.exists():
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return None


# =============================================================================
# QDRANT HELPERS
# =============================================================================

def _get_episodic(cat_instance):
    """
    Accede alla collection episodica via CCat singleton.

    CCat v1 espone le memorie via:
        CheshireCat().memory.vectors.episodic

    Restituisce un VectorMemoryCollection con metodi:
        - add_point(content, vector, metadata, id) -> PointStruct
        - delete_points_by_metadata_filter(metadata) -> count
        - get_all_points(limit=1000) -> List[Point]  (alcune versioni)
        - client (QdrantClient nativo) per operazioni advance come scroll
    """
    if cat_instance is None:
        from cat.looking_glass.cheshire_cat import CheshireCat
        cat_instance = CheshireCat()
    return cat_instance.memory.vectors.episodic


def _scroll_points_by_source(ep_collection, session_id: str) -> List[Dict]:
    """
    Itera tutti i punti episodici con metadata.source == session_id.

    Usa scroll di Qdrant con filtro. Ritorna dict con:
        {id, content (o text), metadata, vector}

    Motivazione scroll:
        Qdrant non ha un "list all" diretto. scroll paga le informazioni,
        filtrando col Filter/FieldCondition. Per sessioni normali il
        numero di punti è decine/centinaia, una chiamata sola basta.

    Robustezza:
        L'API precisa del client Qdrant dentro CCat varia leggermente
        tra versioni. Cerchiamo il client Qdrant in più posti noti.
    """
    # Trova il client Qdrant
    client = None
    for attr in ("client", "vector_db"):
        c = getattr(ep_collection, attr, None)
        if c is not None:
            client = c
            break
    if client is None:
        # Fallback best-effort: alcune versioni espongono il client tramite
        # cat.memory.vectors.vector_db
        raise EpisodicError(
            "Impossibile accedere al client Qdrant. Versione CCat "
            "incompatibile o API cambiata."
        )

    collection_name = getattr(ep_collection, "collection_name", "episodic")

    # Import locale per non imporre qdrant-client come dipendenza di questo
    # modulo (è già installato in CCat).
    from qdrant_client.http.models import Filter, FieldCondition, MatchValue

    flt = Filter(
        must=[FieldCondition(key="source", match=MatchValue(value=session_id))]
    )

    results: List[Dict] = []
    next_offset = None
    # Limitiamo il loop a un numero ragionevole di iterazioni per evitare
    # ciclo infinito in caso di API malformata.
    for _ in range(100):
        batch, next_offset = client.scroll(
            collection_name=collection_name,
            scroll_filter=flt,
            limit=256,
            offset=next_offset,
            with_payload=True,
            with_vectors=True,
        )
        for p in batch:
            payload = p.payload or {}
            # CCat salva il testo in payload["page_content"] (convenzione LangChain).
            text = payload.get("page_content") or payload.get("text") or ""
            meta = payload.get("metadata", {}) or {}
            # Ripulisci dai campi interni di Cat/LangChain; conservare source
            # e when (timestamp Cat) per informazione.
            keep_meta = {
                k: v for k, v in meta.items()
                if k in ("source", "when", "turn")
            }
            # Vector
            vec = p.vector if isinstance(p.vector, list) else (
                p.vector.get("default") if isinstance(p.vector, dict) else None
            )
            results.append({
                "id": str(p.id),
                "content": text,
                "metadata": keep_meta,
                "vector": vec,
            })
        if next_offset is None:
            break

    return results


# =============================================================================
# API PUBBLICA
# =============================================================================

def status(session_id: str, cat_instance=None) -> Dict:
    """
    Stato sintetico episodica + bootstrap.

    Output conforme a EpisodicStatus (docs/openapi.yaml):
        {session_id, state, item_count, estimated_bytes,
         last_activity_at, bootstrapped}

    Side effects: nessuno (sola lettura).
    """
    session_store._validate_session_id(session_id)

    bootstrap_data = session_store.load(session_id)
    bootstrapped = bootstrap_data is not None

    # Stato UI
    meta = _read_meta(session_id)
    ui_state = (meta or {}).get("state", "empty")

    # Conteggio punti
    try:
        points = _scroll_points_by_source(_get_episodic(cat_instance), session_id)
        item_count = len(points)
        # Stima bytes: JSON.dumps lungo quanto l'export ideale.
        estimated_bytes = len(json.dumps(points, ensure_ascii=False))
    except Exception:
        # Se Qdrant non è raggiungibile o la sessione non ha mai avuto
        # memorie create dal Cat, restituiamo conteggi nulli.
        item_count = 0
        estimated_bytes = 0

    # Normalizziamo lo state visto dall'UI:
    # se Qdrant dice 0 punti e l'ultimo evento UI era "present", torniamo a "empty"
    if item_count == 0 and ui_state == "present":
        ui_state = "empty"

    return {
        "session_id": session_id,
        "state": ui_state,
        "item_count": item_count,
        "estimated_bytes": estimated_bytes,
        "last_activity_at": (bootstrap_data or {}).get("last_activity_at"),
        "bootstrapped": bootstrapped,
    }


def export(session_id: str, cat_instance=None) -> Dict:
    """
    Costruisce il payload completo di export per la sessione.

    Output conforme a EpisodicSession (docs/openapi.yaml).

    Errori:
        session_store.SessionNotFoundError se bootstrap inesistente.
        EpisodicError se lettura Qdrant fallisce.
    """
    session_store._validate_session_id(session_id)

    bootstrap_data = session_store.load(session_id)
    if bootstrap_data is None:
        raise session_store.SessionNotFoundError(
            f"Sessione {session_id} non trovata (mai bootstrappata)"
        )

    emb_info = fingerprint.get_embedder_info(cat_instance)

    raw_points = _scroll_points_by_source(_get_episodic(cat_instance), session_id)

    # Ri-mappiamo i punti secondo lo schema EpisodicItem di openapi.yaml
    episodic_items = []
    for p in raw_points:
        # Il 'role' non è memorizzato esplicitamente da CCat; usiamo
        # il metadata.source=="user"/"assistant" SE presente, altrimenti
        # desumiamo da payload (nel Cat v1 episodica contiene solo user,
        # vedi docs; in alternativa assumiamo 'user').
        # Per essere sul sicuro: guardo se metadata.source contiene
        # session_id (sì, nel Cat user prompts hanno source=user_id),
        # negli altri casi uso 'assistant'.
        role = "user" if p["metadata"].get("source") == session_id else "assistant"

        episodic_items.append({
            "id": p["id"],
            "role": role,
            "text": p["content"],
            "timestamp": _to_iso(p["metadata"].get("when")),
            "metadata": {k: v for k, v in p["metadata"].items() if k != "source"},
            "embedding": p["vector"] or [],
        })

    return {
        "format": FORMAT_NAME,
        "format_version": FORMAT_VERSION,
        "session_id": session_id,
        "topic_slug": bootstrap_data["topic_slug"],
        "variables": bootstrap_data["variables"],
        "compiled_prompt": bootstrap_data["compiled_prompt"],
        "prompt_edited": bootstrap_data["prompt_edited"],
        "created_at": bootstrap_data["created_at"],
        "last_activity_at": bootstrap_data.get("last_activity_at", bootstrap_data["created_at"]),
        "embedder": {
            "provider": emb_info["provider"],
            "model": emb_info["model"],
            "dimensions": emb_info["dimensions"],
            "fingerprint": emb_info["fingerprint"],
        },
        "episodic_items": episodic_items,
    }


def reset(session_id: str, cat_instance=None) -> Dict:
    """
    Svuota la memoria episodica della sessione. Bootstrap intatto.

    Side effects:
        - delete_points_by_metadata_filter su Qdrant
        - scrive meta.state='reset'
    """
    session_store._validate_session_id(session_id)

    ep = _get_episodic(cat_instance)
    try:
        ep.delete_points_by_metadata_filter(metadata={"source": session_id})
    except Exception as e:
        raise EpisodicError(f"errore cancellazione punti: {e}")

    _write_meta(session_id, "reset")
    return {"session_id": session_id, "state": "reset"}


def import_session(session_id: str, payload: Dict, cat_instance=None) -> Dict:
    """
    Sostituisce totalmente la sessione con il contenuto di `payload`.

    Sequenza:
        1. validare formato
        2. verificare fingerprint (rifiuto se mismatch)
        3. cancellare tutti i punti episodici esistenti per la sessione
        4. reinserire i punti del payload
        5. scrivere bootstrap (sovrascrive eventuale file esistente)
        6. meta.state = 'imported'

    Nota su session_id:
        Il session_id del PAYLOAD viene IGNORATO. Prevale quello in
        URL (passato come parametro `session_id`). Questo permette di
        importare nella propria sessione un file esportato da altri.
        (TAPPA1 § 5.4)

    Errori:
        BadFormatError           per schema non valido
        EmbedderMismatchError    per fingerprint non combaciante
        EpisodicError            per problemi Qdrant
    """
    session_store._validate_session_id(session_id)

    _validate_payload(payload)

    # Fingerprint check
    file_fp = payload["embedder"]["fingerprint"]
    inst_info = fingerprint.get_embedder_info(cat_instance)
    if file_fp != inst_info["fingerprint"]:
        raise EmbedderMismatchError(file_fp, inst_info["fingerprint"])

    ep = _get_episodic(cat_instance)

    # Svuota i punti esistenti (no-op se non ce ne sono)
    try:
        ep.delete_points_by_metadata_filter(metadata={"source": session_id})
    except Exception as e:
        raise EpisodicError(f"errore cancellazione punti pre-import: {e}")

    # Reinserisci i punti
    for item in payload["episodic_items"]:
        try:
            # id: Qdrant richiede UUID-like. Se il file non ha un id
            # compatibile, ne generiamo uno fresh.
            raw_id = str(item.get("id") or "")
            try:
                point_id = str(uuid.UUID(raw_id))
            except ValueError:
                point_id = str(uuid.uuid4())

            # metadata: conserva quello del file, ma FORZA source=session_id
            # (altrimenti importare file altrui non sarebbe isolato per utente).
            md = dict(item.get("metadata") or {})
            md["source"] = session_id
            if "when" not in md:
                md["when"] = item.get("timestamp")

            ep.add_point(
                content=item["text"],
                vector=item["embedding"],
                metadata=md,
                id=point_id,
            )
        except Exception as e:
            # Se un singolo punto fallisce, l'import è compromesso:
            # potremmo avere già cancellato tutto e inserito solo N/M.
            # Meglio fallire chiaro che lasciare stato inconsistente.
            raise EpisodicError(f"errore inserimento punto {item.get('id')}: {e}")

    # Sovrascrivi bootstrap con i metadati del payload
    bootstrap_path = session_store._session_path(session_id)
    now = _now_iso()
    bootstrap_data = {
        "session_id": session_id,
        "topic_slug": payload["topic_slug"],
        "variables": payload["variables"],
        "compiled_prompt": payload["compiled_prompt"],
        "prompt_edited": payload["prompt_edited"],
        "created_at": payload.get("created_at") or now,
        "last_activity_at": now,
    }
    session_store._atomic_write_json(bootstrap_path, bootstrap_data)

    _write_meta(session_id, "imported")

    return {
        "session_id": session_id,
        "items_imported": len(payload["episodic_items"]),
        "state": "imported",
    }


def purge(session_id: str, cat_instance=None) -> Dict:
    """
    Cleanup totale: cancella bootstrap file, meta file, punti episodica.

    Idempotente: chiamare su sessione inesistente è no-op, ritorna ok.

    Fase:
        pagehide dal browser (fire-and-forget via sendBeacon)
        TTL task periodico (tappa 7)
    """
    session_store._validate_session_id(session_id)

    # Cancella file bootstrap
    bootstrap_path = session_store._session_path(session_id)
    if bootstrap_path.exists():
        try:
            bootstrap_path.unlink()
        except OSError:
            pass

    # Cancella meta
    meta_path = _meta_path(session_id)
    if meta_path.exists():
        try:
            meta_path.unlink()
        except OSError:
            pass

    # Cancella punti Qdrant
    try:
        ep = _get_episodic(cat_instance)
        ep.delete_points_by_metadata_filter(metadata={"source": session_id})
    except Exception:
        # Non escaliamo: il purge è best-effort. Il TTL rilancerà.
        pass

    return {"session_id": session_id, "purged": True}


# =============================================================================
# UTILITY
# =============================================================================

def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _to_iso(val) -> str:
    """Normalizza un timestamp CCat (può essere float unix, str ISO, o None)."""
    if val is None:
        return _now_iso()
    if isinstance(val, (int, float)):
        return datetime.fromtimestamp(float(val), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return str(val)


def _validate_payload(payload: Dict) -> None:
    """
    Valida grezzamente il payload di import contro EpisodicSession.
    Pydantic farebbe di meglio, ma il payload è grosso (embedding)
    e validare con Pydantic ogni import è caro. Facciamo check mirati.

    Errori: BadFormatError con messaggio descrittivo.
    """
    if not isinstance(payload, dict):
        raise BadFormatError("payload deve essere un oggetto JSON")

    if payload.get("format") != FORMAT_NAME:
        raise BadFormatError(f"campo 'format' atteso '{FORMAT_NAME}'")

    if payload.get("format_version") != FORMAT_VERSION:
        raise BadFormatError(
            f"format_version '{payload.get('format_version')}' non supportata; attesa {FORMAT_VERSION}"
        )

    for field in ("topic_slug", "variables", "compiled_prompt", "prompt_edited", "embedder", "episodic_items"):
        if field not in payload:
            raise BadFormatError(f"campo '{field}' mancante")

    emb = payload["embedder"]
    if not isinstance(emb, dict) or "fingerprint" not in emb:
        raise BadFormatError("campo 'embedder.fingerprint' mancante")

    if not isinstance(payload["episodic_items"], list):
        raise BadFormatError("'episodic_items' deve essere array")

    for i, item in enumerate(payload["episodic_items"]):
        if not isinstance(item, dict):
            raise BadFormatError(f"episodic_items[{i}] non è oggetto")
        for f in ("text", "embedding"):
            if f not in item:
                raise BadFormatError(f"episodic_items[{i}] campo '{f}' mancante")
        if not isinstance(item["embedding"], list):
            raise BadFormatError(f"episodic_items[{i}].embedding deve essere array di numeri")
