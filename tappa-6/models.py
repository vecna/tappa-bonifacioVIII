"""
file: models.py
===============

Scopo:
    Definisce gli schemi Pydantic per request body e response body degli
    endpoint HTTP del plugin. Un posto unico per i contratti dati, così
    la coerenza con docs/openapi.yaml è facile da mantenere.

Fase:
    Importato da endpoints.py al caricamento del plugin. Le validazioni
    sono fatte automaticamente da FastAPI quando riceve la richiesta.

Invocato da:
    endpoints.py (request/response typing)
    session_store.py (validation interna, se serve)

I/O:
    Nessuno. Modelli puri.

Vedi anche:
    docs/openapi.yaml       (fonte di verità del contratto HTTP)
    TAPPA1 § 5              (contratto HTTP in linguaggio naturale)
    endpoints.py            (consumer)
"""

from typing import Dict, Literal, Optional
from pydantic import BaseModel, Field, ConfigDict


# =============================================================================
# BOOTSTRAP
# =============================================================================

class BootstrapRequest(BaseModel):
    """
    Body del POST /public/api/session/{session_id}/bootstrap.

    Corrisponde allo schema `BootstrapRequest` in docs/openapi.yaml.

    Campi:
        topic_slug: slug del topic scelto (es. "supporto-prodotto")
        variables: mappa nome-variabile → valore (sempre stringhe)
        compiled_prompt: prompt compilato dal frontend, non vuoto
        prompt_edited: True se l'utente ha modificato manualmente il prompt
    """
    model_config = ConfigDict(extra="forbid")  # rifiuto campi extra non definiti

    topic_slug: str = Field(..., min_length=1, max_length=64)
    variables: Dict[str, str] = Field(default_factory=dict)
    compiled_prompt: str = Field(..., min_length=1)
    prompt_edited: bool


class BootstrapResponse(BaseModel):
    """
    Risposta 201 del POST /bootstrap.

    Campi:
        session_id: id della sessione registrata
        bootstrapped_at: ISO datetime del bootstrap
    """
    session_id: str
    bootstrapped_at: str


# =============================================================================
# ERRORI
# =============================================================================

class ErrorResponse(BaseModel):
    """
    Formato uniforme per tutti gli errori del plugin.

    Corrisponde a `ErrorResponse` in docs/openapi.yaml.

    Il codice HTTP è trasportato dalla response FastAPI. Qui mettiamo
    solo `error` (slug machine-readable) e `message` (leggibile).
    """
    error: str
    message: str
