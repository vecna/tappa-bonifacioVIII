"""
file: endpoints.py
==================

Scopo:
    Espone gli endpoint HTTP del plugin sotto il prefix
    /public/api/session/{session_id}/. In tappa 6 c'è solo:
        - POST /public/api/session/{session_id}/bootstrap

    Le altre route (status, export, import, reset, purge, logs) arrivano
    alle tappe 7 e 8. I loro placeholder sono documentati in
    docs/openapi.yaml e verranno implementati qui.

Fase:
    - bootstrap: chiamato dal frontend al primo invio utente, PRIMA
      dell'apertura del WebSocket.

Invocato da:
    Browser, via nginx reverse proxy:
    /public/api/... → http://cat:80/public/api/...

I/O:
    legge e scrive cat/data/sessions/<session_id>.json tramite
    session_store.py. Nessuna chiamata esterna (LLM, embedder, ecc.).

Autenticazione:
    In tappa 6 gli endpoint pubblici NON richiedono auth (scenario
    LAN-only, TAPPA1 § 10). Se in futuro si volesse proteggerli, CCat
    permette di usare `stray=check_permissions("CONVERSATION", "WRITE")`
    nella firma della funzione. Qui lo lasciamo fuori.

Validazione:
    Pydantic valida automaticamente il body contro BootstrapRequest.
    Una violazione produce 422 (risposta default di FastAPI), non 400.
    Potremmo mappare a 400 con un exception handler, ma 422 è
    l'indicazione OAS standard per validation error e rende bene il
    significato; docs/openapi.yaml documenta 400 come generico, quindi
    entrambi vanno bene.

Vedi anche:
    docs/openapi.yaml    (contratto HTTP)
    models.py            (schemi Pydantic)
    session_store.py     (persistenza)
"""

from datetime import datetime
from typing import Optional

from fastapi import HTTPException, Request, status
from fastapi.responses import JSONResponse

from cat.mad_hatter.decorators import endpoint

from .models import (
    BootstrapRequest,
    BootstrapResponse,
    EpisodicStatusResponse,
    ResetResponse,
    ImportResponse,
    PurgeResponse,
    LogListResponse,
    LogDetail,
    ErrorResponse,
)
from . import session_store
from . import episodic_io
from . import logs


# Tag usato nella documentazione /docs del Cat core per raggruppare
# questi endpoint sotto una sezione dedicata.
_TAG = "Custom Session Plugin"


# =============================================================================
# POST /public/api/session/{session_id}/bootstrap
# =============================================================================

@endpoint.post(
    path="/bootstrap",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    response_model=BootstrapResponse,
    status_code=status.HTTP_201_CREATED,
    responses={
        400: {"model": ErrorResponse, "description": "session_id malformato"},
        409: {"model": ErrorResponse, "description": "sessione già bootstrappata"},
    },
    summary="Inizializza una sessione con topic, variabili e compiled prompt",
)
def bootstrap_session(session_id: str, body: BootstrapRequest):
    """
    Salva il contesto di bootstrap della sessione in un file JSON.
    Verrà letto dall'hook agent_prompt_prefix ad ogni turno per
    iniettare il prompt corretto nel turno LLM.

    Fase:
        Chiamato UNA SOLA VOLTA per session_id, prima dell'apertura
        del WebSocket.

    Path parameter:
        session_id: id effimero dal browser. FastAPI lo passa come primo
                    argomento. Validato da session_store.bootstrap.

    Body:
        BootstrapRequest (validato da Pydantic).

    Output:
        BootstrapResponse (201 Created).

    Errori HTTP:
        400 - session_id malformato (InvalidSessionIdError)
        409 - sessione già bootstrappata (SessionAlreadyBootstrappedError)
        422 - body non conforme a BootstrapRequest (default FastAPI)

    Side effects:
        Crea cat/data/sessions/<session_id>.json
    """
    try:
        result = session_store.bootstrap(
            session_id=session_id,
            topic_slug=body.topic_slug,
            variables=body.variables,
            compiled_prompt=body.compiled_prompt,
            prompt_edited=body.prompt_edited,
        )
    except session_store.InvalidSessionIdError as e:
        # Il formato sbagliato è un errore del client (browser compromesso
        # o modifica manuale URL). 400 è la codifica appropriata.
        raise HTTPException(
            status_code=400,
            detail={"error": "bad_session_id", "message": str(e)},
        )
    except session_store.SessionAlreadyBootstrappedError as e:
        # In uso normale non dovrebbe capitare: il frontend genera un
        # session_id fresco per pagina. Se capita comunque (es. reload
        # con qualche condizione di race), rispondiamo 409 chiaramente.
        raise HTTPException(
            status_code=409,
            detail={"error": "already_bootstrapped", "message": str(e)},
        )

    # Log dell'evento bootstrap. Non rilanciamo su errori di log:
    # il bootstrap è andato, è più importante rispondere 201.
    logs.write_event(
        event="bootstrap",
        session_id=session_id,
        topic_slug=body.topic_slug,
        variables=body.variables,
        compiled_prompt=body.compiled_prompt,
        prompt_edited=body.prompt_edited,
    )

    return result


# =============================================================================
# GET /public/api/session/{session_id}/episodic/status
# =============================================================================

@endpoint.get(
    path="/episodic/status",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    response_model=EpisodicStatusResponse,
    summary="Stato sintetico della memoria episodica",
)
def episodic_status(session_id: str):
    """
    Restituisce uno snapshot dello stato della memoria episodica per
    la sessione:
      - state:     etichetta UI-friendly dell'ultimo evento
      - item_count: numero di punti in Qdrant per questa sessione
      - estimated_bytes: dimensione stimata del JSON di export
      - last_activity_at: ultimo turno o import
      - bootstrapped: se esiste il file bootstrap

    Non fa mai 404: se la sessione non esiste, risponde con
    `bootstrapped=false, item_count=0, state="empty"`. Questo perché
    la UI chiama polling di status anche prima del primo invio e
    vogliamo evitare cicli di errore.
    """
    try:
        return episodic_io.status(session_id)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})


# =============================================================================
# GET /public/api/session/{session_id}/episodic/export
# =============================================================================

@endpoint.get(
    path="/episodic/export",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    summary="Export JSON reimportabile della sessione",
    responses={
        404: {"model": ErrorResponse, "description": "sessione non trovata"},
    },
)
def episodic_export(session_id: str):
    """
    Restituisce il JSON completo della sessione (bootstrap + embedder
    fingerprint + tutti i punti episodici con embedding).

    Schema: EpisodicSession in docs/openapi.yaml.

    Header di risposta:
        Content-Disposition: attachment; filename=session-<sid>.json
    In questo modo il browser scarica il file invece di visualizzarlo.
    """
    try:
        payload = episodic_io.export(session_id)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})
    except session_store.SessionNotFoundError as e:
        raise HTTPException(404, {"error": "not_found", "message": str(e)})
    except episodic_io.EpisodicError as e:
        raise HTTPException(500, {"error": "episodic_error", "message": str(e)})

    return JSONResponse(
        content=payload,
        headers={
            "Content-Disposition": f'attachment; filename="session-{session_id}.json"',
            "Cache-Control": "no-store",
        },
    )


# =============================================================================
# POST /public/api/session/{session_id}/episodic/import
# =============================================================================

@endpoint.post(
    path="/episodic/import",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    response_model=ImportResponse,
    summary="Sostituisce integralmente la sessione con il file importato",
    responses={
        400: {"model": ErrorResponse, "description": "formato invalido"},
        409: {"description": "embedder fingerprint mismatch"},
        413: {"model": ErrorResponse, "description": "payload troppo grande"},
    },
)
async def episodic_import(session_id: str, request: Request):
    """
    Replace totale della sessione.

    Perché accettiamo il body come Request invece di un modello Pydantic:
        Il payload contiene gli embedding (array di ~768 float per item
        × N item). Validare via Pydantic è costoso per payload grandi e
        non guadagna nulla: episodic_io._validate_payload fa check mirati.

    Limite:
        nginx ha `client_max_body_size 20M` (site.conf), oltre risponde
        413 prima ancora che la richiesta arrivi qui.
    """
    try:
        payload = await request.json()
    except Exception as e:
        raise HTTPException(400, {"error": "bad_json", "message": f"JSON non valido: {e}"})

    try:
        return episodic_io.import_session(session_id, payload)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})
    except episodic_io.BadFormatError as e:
        raise HTTPException(400, {"error": "bad_format", "message": str(e)})
    except episodic_io.EmbedderMismatchError as e:
        # Risposta 409 con payload dedicato (non usiamo HTTPException
        # perché vogliamo i campi file_fingerprint e instance_fingerprint
        # nel body, non in detail).
        return JSONResponse(
            status_code=409,
            content={
                "error": "embedder_mismatch",
                "message": (
                    "L'embedder usato per produrre il file non coincide con "
                    "quello dell'istanza corrente. Nessuna modifica applicata."
                ),
                "file_fingerprint": e.file_fingerprint,
                "instance_fingerprint": e.instance_fingerprint,
            },
        )
    except episodic_io.EpisodicError as e:
        raise HTTPException(500, {"error": "episodic_error", "message": str(e)})


# =============================================================================
# POST /public/api/session/{session_id}/episodic/reset
# =============================================================================

@endpoint.post(
    path="/episodic/reset",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    response_model=ResetResponse,
    summary="Svuota la memoria episodica della sessione (bootstrap intatto)",
)
def episodic_reset(session_id: str):
    """
    Cancella tutti i punti episodici della sessione. Bootstrap e
    compiled_prompt restano intatti: l'utente può continuare a
    chattare dal topic corrente ma il Cat non ricorderà il passato.
    """
    try:
        return episodic_io.reset(session_id)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})
    except episodic_io.EpisodicError as e:
        raise HTTPException(500, {"error": "episodic_error", "message": str(e)})


# =============================================================================
# POST /public/api/session/{session_id}/purge
# =============================================================================

@endpoint.post(
    path="/purge",
    prefix="/public/api/session/{session_id}",
    tags=[_TAG],
    response_model=PurgeResponse,
    summary="Cleanup totale della sessione (idempotente)",
)
def purge_session(session_id: str):
    """
    Cancella bootstrap, meta e tutti i punti episodici della sessione.

    Chiamato dal frontend su pagehide via navigator.sendBeacon.
    Idempotente: chiamarlo su sessione inesistente risponde comunque 200.
    """
    # Leggiamo i dati PRIMA del purge per poter loggare topic/variables.
    # Se la sessione non esisteva mai, loggiamo comunque l'evento con
    # campi vuoti (testimonianza dell'intento di purge).
    try:
        session_store._validate_session_id(session_id)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})

    data = session_store.load(session_id) or {}

    try:
        result = episodic_io.purge(session_id)
    except session_store.InvalidSessionIdError as e:
        raise HTTPException(400, {"error": "bad_session_id", "message": str(e)})

    # Log dell'evento. Se la sessione non era bootstrappata, logghiamo
    # comunque — è rumore minimo ma rende visibile un beacon spurio nei log.
    logs.write_event(
        event="session_purged",
        session_id=session_id,
        topic_slug=data.get("topic_slug", ""),
        variables=data.get("variables", {}),
        compiled_prompt=data.get("compiled_prompt", ""),
        prompt_edited=data.get("prompt_edited", False),
    )

    return result


# =============================================================================
# GET /public/api/logs
# =============================================================================
#
# Endpoint di lista log. Prefix è /public/api (SENZA session_id), perché
# i log sono a scope globale dell'istanza, non di sessione.
# =============================================================================

@endpoint.get(
    path="/logs",
    prefix="/public/api",
    tags=[_TAG],
    response_model=LogListResponse,
    summary="Lista paginata dei log applicativi",
)
def logs_list(
    date: Optional[str] = None,
    topic: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
):
    """
    Restituisce log con campi ridotti (privacy).

    Query parameters:
        date:   YYYY-MM-DD, opzionale. None → scan cross-file dei più recenti.
        topic:  filtra per topic_slug.
        limit:  1..500 (default 100). Clampato dal modulo logs.
        offset: >= 0 (default 0).

    Privacy:
        Gli item contengono SOLO log_id, timestamp, topic_slug, variables.
        Il filtro è applicato in logs.list_logs.
    """
    # Validazione rozza della `date` per evitare confusione tra parser.
    if date is not None:
        try:
            datetime.strptime(date, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(
                400,
                {"error": "bad_date", "message": f"'date' deve essere YYYY-MM-DD, ricevuto '{date}'"},
            )

    return logs.list_logs(date=date, topic=topic, limit=limit, offset=offset)


# =============================================================================
# GET /public/api/logs/{log_id}
# =============================================================================

@endpoint.get(
    path="/logs/{log_id}",
    prefix="/public/api",
    tags=[_TAG],
    response_model=LogDetail,
    summary="Dettaglio di un log (include compiled_prompt)",
    responses={
        404: {"model": ErrorResponse, "description": "log non trovato"},
    },
)
def logs_detail(log_id: str):
    """
    Restituisce il dettaglio privacy-filtered di un singolo log.
    Include compiled_prompt e prompt_edited. Esclude session_id, event.
    """
    detail = logs.get_log(log_id)
    if detail is None:
        raise HTTPException(404, {"error": "not_found", "message": f"log '{log_id}' non trovato"})
    return detail
