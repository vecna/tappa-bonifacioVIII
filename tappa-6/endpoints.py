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

from fastapi import HTTPException, status
from fastapi.responses import JSONResponse

from cat.mad_hatter.decorators import endpoint

from .models import BootstrapRequest, BootstrapResponse, ErrorResponse
from . import session_store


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

    return result
