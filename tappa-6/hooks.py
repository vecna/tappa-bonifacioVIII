"""
file: hooks.py
==============

Scopo:
    Definisce gli hook Cheshire Cat che il plugin aggancia al ciclo di
    vita della conversazione. In tappa 6 ce n'è uno solo:
        - agent_prompt_prefix: sovrascrive il prompt di sistema del Cat
          con il compiled_prompt specifico della sessione.

    Tappe successive aggiungeranno:
        - before_cat_reads_message (tappa 8): log JSONL del turno
          + touch last_activity

Fase:
    Gli hook vengono invocati dal Cat durante l'elaborazione di OGNI
    messaggio utente. Devono essere rapidi: stiamo sul critical path
    della latenza percepita dall'utente.

Invocato da:
    Core Cheshire Cat. I decoratori `@hook` registrano le funzioni al
    caricamento del plugin.

I/O:
    - legge cat/data/sessions/<session_id>.json (via session_store.load)
    - nessuna scrittura in questa tappa

Filosofia:
    Fail soft: se per qualsiasi motivo il file di sessione non c'è o è
    corrotto, lasciamo passare il prompt di default del Cat invece di
    bloccare la conversazione. L'utente può comunque chattare; vedrà
    le risposte in "personalità default Cat" invece che customizzate.

Vedi anche:
    session_store.py     (lettura dati)
    TAPPA1 § 12.2        (responsabilità plugin, bootstrap sessione)
    TAPPA1 § 3.3         (bootstrap persistente)
"""

from cat.mad_hatter.decorators import hook

from . import session_store


# =============================================================================
# HOOK: agent_prompt_prefix
# =============================================================================

@hook
def agent_prompt_prefix(prefix: str, cat) -> str:
    """
    Sovrascrive il prompt di sistema per questo turno.

    Come funziona nel Cat:
        Il core chiama questo hook prima di costruire il prompt finale
        per l'LLM. Il valore ritornato sostituisce il `prefix` default
        ("You are the Cheshire Cat AI..."). Il restante prompt (memorie,
        tools, messaggio utente) viene poi concatenato dal Cat.

    Identificazione della sessione:
        Il Cat espone `cat.user_id` sullo StrayCat. Nel nostro design
        session_id coincide con user_id (TAPPA1 § 3.2), quindi lo
        usiamo direttamente per leggere il file di bootstrap.

    Input:
        prefix: string del prompt di default (lo ignoriamo se abbiamo
                un compiled_prompt per la sessione, altrimenti lo
                ritorniamo invariato)
        cat:    StrayCat del turno corrente

    Output:
        string — prompt di sistema effettivo per il turno

    Side effects:
        Nessuno (sola lettura).

    Fail soft:
        - user_id non disponibile           → prefix default
        - bootstrap inesistente o corrotto  → prefix default
        - compiled_prompt vuoto             → prefix default
    """
    # Estraggo user_id dallo StrayCat. In v1 il field è .user_id (stringa).
    # Se la struttura cambia in una versione futura del Cat, qui è l'unico
    # punto da aggiornare.
    try:
        session_id = cat.user_id
    except AttributeError:
        return prefix

    if not session_id:
        return prefix

    # Se user_id non ha il prefisso "s-" non è una delle nostre sessioni
    # (es. "user" di default). Non carichiamo nulla, il prefix del Cat
    # passa invariato.
    if not session_id.startswith("s-"):
        return prefix

    try:
        data = session_store.load(session_id)
    except session_store.InvalidSessionIdError:
        # user_id malformato (non dovrebbe arrivare qui, ma siamo difensivi).
        return prefix

    if not data:
        return prefix

    compiled = data.get("compiled_prompt", "")
    if not compiled or not compiled.strip():
        return prefix

    return compiled
