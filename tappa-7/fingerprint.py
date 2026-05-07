"""
file: fingerprint.py
====================

Scopo:
    Calcola un fingerprint deterministico dell'embedder corrente
    dell'istanza CCat. Il fingerprint accompagna ogni export di
    sessione e viene confrontato all'import per rifiutare file
    generati con un embedder diverso (gli embedding sarebbero
    incompatibili nello spazio vettoriale).

Formula (TAPPA1 § 7.2):
    sha256(provider + ":" + model + ":" + str(dimensions))

Fase:
    Calcolato lazy al primo utilizzo e cachato per tutta la durata
    del processo. Invalidato solo a restart del container (normale
    quando si cambia LLM/embedder).

Invocato da:
    episodic_io.py (export e import)

I/O:
    Legge cat.embedder attraverso la singleton CheshireCat. Calcolo
    puro da lì in poi.

Vedi anche:
    TAPPA1 § 7.2        (regola del fingerprint)
    episodic_io.py      (uso)
"""

from __future__ import annotations

import hashlib
from typing import Optional


# -----------------------------------------------------------------------------
# CACHE DI MODULO
# -----------------------------------------------------------------------------
# Il fingerprint dipende dalla configurazione dell'embedder, che non cambia
# durante la vita del processo Python del Cat. Calcolo una volta e cache.
# -----------------------------------------------------------------------------
_cached_fingerprint: Optional[dict] = None


def _extract_embedder_info(cat_instance) -> dict:
    """
    Estrae provider, model, dimensions dall'istanza CheshireCat.

    Input:   cat_instance: CheshireCat singleton (da looking_glass)
    Output:  dict {"provider", "model", "dimensions"}
    Errori:  nessuno — se i campi mancano, usa fallback "unknown"

    Nota sulla robustezza:
        L'API interna del Cat può cambiare tra release. Proviamo
        diversi attributi noti prima di arrendersi a "unknown".
        La funzione vuole essere BEST-EFFORT: meglio un fingerprint
        approssimato che un crash totale dell'endpoint status.
    """
    embedder = getattr(cat_instance, "embedder", None)
    if embedder is None:
        return {"provider": "unknown", "model": "unknown", "dimensions": 0}

    # Provider: classe dell'embedder (es. "OllamaEmbeddings", "OpenAIEmbeddings")
    provider = type(embedder).__name__

    # Model: l'attributo cambia a seconda del provider langchain.
    # Coprire i casi più comuni senza dipendenze hard sulle classi.
    model = (
        getattr(embedder, "model", None)
        or getattr(embedder, "model_name", None)
        or "unknown"
    )

    # Dimensions: calcoliamo embeddando una stringa breve, è l'unico
    # modo affidabile. Cat embedder implementa LangChain Embeddings
    # interface che ha embed_query(text) -> List[float].
    dimensions = 0
    try:
        vec = embedder.embed_query("ping")
        dimensions = len(vec)
    except Exception:
        # Fallback: lasciamo 0, il fingerprint risulterà diverso da
        # qualsiasi altro — quindi ogni import sarà rifiutato finché
        # non si riesce a calcolare le dimensioni.
        pass

    return {
        "provider": provider,
        "model": str(model),
        "dimensions": int(dimensions),
    }


def get_embedder_info(cat_instance=None) -> dict:
    """
    Restituisce info embedder + fingerprint calcolato.

    Fase:  chiamato da episodic_io (export e import).

    Input:
        cat_instance: opzionale. Se None, la funzione importa la
                      singleton CheshireCat e la usa. Passarlo
                      permette override per i test.

    Output:
        dict con:
          - provider (str)
          - model (str)
          - dimensions (int)
          - fingerprint (str)   formato "sha256:<64 hex chars>"

    Cache:
        Il risultato è memorizzato nel modulo. Restart container → ricalcolo.
        Se serve invalidazione manuale (es. cambio embedder senza restart),
        chiamare clear_cache().
    """
    global _cached_fingerprint
    if _cached_fingerprint is not None:
        return _cached_fingerprint

    if cat_instance is None:
        # Import lazy per evitare import circolari e per permettere
        # i test senza CCat installato.
        from cat.looking_glass.cheshire_cat import CheshireCat
        cat_instance = CheshireCat()

    info = _extract_embedder_info(cat_instance)
    payload = f"{info['provider']}:{info['model']}:{info['dimensions']}"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    info["fingerprint"] = f"sha256:{digest}"

    _cached_fingerprint = info
    return info


def clear_cache() -> None:
    """
    Invalida la cache del fingerprint. Da chiamare dopo cambio embedder
    senza restart (scenario raro ma documentato).
    """
    global _cached_fingerprint
    _cached_fingerprint = None
