# Tappa 1 — Addendum

Integrazioni al documento `TAPPA1_decisioni_e_contratti.md` dopo review utente.
Tutto ciò che non è qui sotto rimane valido come scritto.

---

## A1. Porta esposta: 1303 (non 80)

### Decisione
Il servizio è pubblicato sulla porta non standard **1303**.

### Implementazione
- `nginx` all'interno del container continua a listen su `80` (convenzione nginx, config più lineare).
- Docker Compose mappa l'host su `1303`: `ports: ["1303:80"]`.
- URL utente finale: `http://<host>:1303`.
- WebSocket: `ws://<host>:1303/ws/<session_id>`.
- Frontend usa esclusivamente URL relativi (`/public/api/...`, `/ws/...`) — nessun hardcoding della porta.

### Variabile ambiente
`PUBLIC_PORT=1303` in `.env`, usata solo dal `docker-compose.yml` per il mapping. Modificabile senza toccare il codice.

---

## A2. Documentazione operativa: SETUP.md e MAINTENANCE.md

Due file di riferimento vivono al root del repository, indipendenti dal codice:

### `SETUP.md`
Istruzioni per portare il sistema online su una nuova macchina:
- prerequisiti (Docker, Ollama)
- setup Ollama su Linux/macOS
- pull dei modelli consigliati + alternative per hardware diverso
- esposizione di Ollama al container (punto critico)
- prima configurazione del Cat via admin panel
- verifica end-to-end

### `MAINTENANCE.md`
Riferimento operativo per deploy, upgrade, manutenzione, debug:
- checklist di deploy su nuova macchina
- URL interni importanti
- config files critici su host e container
- backup e restore
- gestione credenziali admin via htpasswd
- procedure di upgrade
- cosa guardare quando qualcosa non funziona

Entrambi accompagnano il progetto dalla tappa 2 in avanti e vengono aggiornati man mano.

---

## A3. Basic Auth: htpasswd gestito da container

### Problema
Il pannello admin di CCat (`/admin/*`) deve stare dietro Basic Auth. Servono credenziali generate con `htpasswd`. Non vogliamo imporre l'installazione di `apache2-utils` o `httpd-tools` su ogni host dove il progetto gira.

### Decisione
Il file `.htpasswd` vive in una cartella montata come volume (host ↔ container nginx):

```
host:      ./nginx/auth/.htpasswd
container: /etc/nginx/auth/.htpasswd
```

La generazione/aggiornamento delle credenziali avviene tramite un **container httpd temporaneo**, invocato da uno script helper `scripts/manage_htpasswd.sh`. Non serve installare nulla sull'host oltre a Docker.

Comando di riferimento (dettagli in `MAINTENANCE.md`):
```bash
docker run --rm -it -v "$(pwd)/nginx/auth:/auth" httpd:2.4-alpine \
  htpasswd -Bc /auth/.htpasswd admin
```

`.htpasswd` è in `.gitignore`. Un `.htpasswd.example` documenta il formato.

---

## A4. Specifica OpenAPI

Gli endpoint `/public/api/*` hanno una spec formale in `docs/openapi.yaml` (OpenAPI 3.1). La spec è:
- fonte di verità del contratto HTTP (eventuali divergenze col plugin sono bug)
- navigabile con qualsiasi tool OAS (Swagger UI, Redoc, Stoplight)
- riferimento per il frontend quando scriveremo i client HTTP

Consegnata insieme a questo addendum, consultabile in autonomia.

Nota: CCat core espone già il suo swagger su `/docs`. La nostra spec copre **solo** gli endpoint del plugin custom, non quelli core.

---

## A5. Convenzione di commenti nel codice

Richiesta esplicita: ogni file e ogni funzione va commentata estesamente per facilitare studio e manutenzione. Fissiamo la convenzione **ora** così la applico uniformemente dalla tappa 3 in poi.

### A5.1 Header di file (scopo ampio)

Ogni file sorgente inizia con un blocco che risponde a queste domande in ordine:
1. Cosa fa questo file (una frase).
2. In che fase del sistema viene eseguito (preflight / active / bootstrap / purge / batch ...).
3. Da chi viene invocato (browser, altro modulo JS, hook CCat, endpoint HTTP, cron, CLI).
4. Quali file produce, legge, modifica (I/O su disco, network, DOM).
5. Letture correlate nel progetto (sezioni di TAPPA1, altri moduli).

**Python (plugin CCat):**
```python
"""
file: endpoints.py
==================

Scopo:
    Espone gli endpoint HTTP pubblici del plugin sotto il prefix
    /public/api. Tutti gli endpoint di sessione (bootstrap, status,
    export, import, reset, purge) e log (lista, dettaglio) sono
    dichiarati qui.

Fase:
    Sempre attivo per tutta la vita del container. Gli endpoint sono
    registrati al caricamento del plugin (hook @plugin activated).

Invocato da:
    Browser del frontend statico, via nginx reverse proxy.

I/O:
    - legge/scrive  data/sessions/<sid>.json       (bootstrap persistito)
    - legge/scrive  data/sessions/<sid>.meta.json  (stato episodica UI)
    - legge/scrive  data/logs/YYYY-MM-DD.jsonl     (log applicativi)
    - chiama        cat.memory.vectors.episodic     (Qdrant via CCat)

Vedi anche:
    - TAPPA1 sezione 5 (contratto HTTP dettagliato)
    - TAPPA1 sezione 9 (mapping core vs plugin)
    - docs/openapi.yaml (spec formale)
    - episodic_io.py (manipolazione diretta Qdrant)
"""
```

**JavaScript (frontend):**
```javascript
/**
 * file: prompt-builder.js
 * =======================
 *
 * Scopo:
 *   Compila il prompt iniziale a partire dal template Nunjucks del
 *   topic selezionato e dai valori delle variabili inseriti dall'utente.
 *   Avvolge le espansioni di variabile in <mark data-var="..."> per
 *   permettere al CSS di evidenziare graficamente le porzioni user.
 *
 * Fase:
 *   Solo preflight. Dopo il primo invio il prompt è congelato e
 *   questo modulo non viene più invocato.
 *
 * Invocato da:
 *   ui.js quando cambia una variabile, quando si cambia topic, quando
 *   si preme il pulsante "ricompila prompt".
 *
 * I/O:
 *   - legge  state.topicData, state.variables
 *   - scrive state.compiledPrompt
 *   - nessun I/O di rete
 *
 * Vedi anche:
 *   - TAPPA1 sezione 1, decisione 5 (evidenziazione user/system)
 *   - topic-loader.js (fornisce topicData validato)
 */
```

### A5.2 Header di funzione (dettaglio)

Ogni funzione non banale risponde a:
1. Fase o trigger di chiamata
2. Input (nomi, tipi, vincoli)
3. Output (tipo, significato)
4. Side effects (file, rete, DOM, stato)
5. Errori sollevati o casi di rifiuto

**Python:**
```python
def import_episodic_session(session_id: str, payload: dict) -> dict:
    """
    Sostituisce integralmente la memoria episodica della sessione
    con il contenuto di un file di export.

    Fase:
        Qualsiasi (preflight o active). Nella UI sta sotto il pannello
        memoria episodica.

    Input:
        session_id: id di sessione dall'URL. Ha priorità sul campo
                    session_id del payload, che viene ignorato.
        payload:    dict conforme a EpisodicSession (docs/openapi.yaml).

    Output:
        dict {session_id, items_imported, state}.

    Side effects:
        - scrive data/sessions/<sid>.json con i nuovi metadati
        - scrive data/sessions/<sid>.meta.json con state='imported'
        - cancella TUTTI i vettori Qdrant con metadata.user_id==sid
        - inserisce nuovi vettori da payload.episodic_items

    Errori:
        - ValueError (HTTP 400) se payload non rispetta lo schema
        - EmbedderMismatchError (HTTP 409) se fingerprint non combacia
    """
```

**JavaScript:**
```javascript
/**
 * Compila il prompt corrente con Nunjucks, avvolgendo i valori
 * delle variabili in <mark> per evidenziazione UI.
 *
 * Fase: preflight only.
 * Input:
 *   topicData: object validato da topic-loader
 *   variables: {[name]: string} valori correnti
 * Output:
 *   {text: string, html: string}
 *     text: prompt puro da inviare al backend
 *     html: stesso prompt con <mark data-var="name">value</mark>
 *           per display in UI
 * Side effects: nessuno.
 */
```

### A5.3 Commenti inline
Non per ogni riga. Solo dove serve spiegare:
- un workaround (es. "CCat working_memory è effimera, rileggiamo da file")
- una scelta non ovvia
- un invariante che deve essere mantenuto
- un link a documentazione esterna rilevante

### A5.4 Convenzione di naming interna
- funzioni pubbliche del plugin: `snake_case`
- funzioni interne JS: `camelCase`
- costanti: `UPPER_SNAKE`
- nomi di eventi JSONL: lowercase singolare (`bootstrap`, `turn`, `session_purged`)

---

## A6. Riassunto degli output di questa tappa

Quattro file consegnati:

| File | Ruolo |
|---|---|
| `TAPPA1_decisioni_e_contratti.md` | documento principale (già consegnato) |
| `TAPPA1_addendum.md` | questo file — delta decisioni |
| `SETUP.md` | setup operativo Ollama + CCat |
| `MAINTENANCE.md` | riferimento operativo per deploy e manutenzione |
| `docs/openapi.yaml` | spec OAS 3.1 del plugin |

Approvato tutto, si passa a **tappa 2**: `docker-compose.yml`, config nginx, layout directory, `.env.example`, `README` iniziale. A quel punto i commenti estensivi cominciano a comparire nei file di configurazione e negli script bash.
