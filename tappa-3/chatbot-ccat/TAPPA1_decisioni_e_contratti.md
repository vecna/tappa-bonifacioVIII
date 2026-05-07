# Tappa 1 — Decisioni progettuali consolidate e contratti definitivi

Documento di riferimento per il prototipo chatbot web basato su Cheshire Cat v1.
Zero codice: solo architettura, contratti e schemi. Approvato questo, si parte con lo scaffolding (tappa 2).

---

## 0. Verifica tecnica su Cheshire Cat v1

Punti rilevanti confermati contro la documentazione ufficiale (`cheshire-cat-ai.github.io/docs`) e il repo `cheshire-cat-ai/core`:

| Elemento | Stato | Note |
|---|---|---|
| v1 stabile | Confermata | Branch accetta solo bugfix; v2 in sviluppo |
| Immagine Docker | `ghcr.io/cheshire-cat-ai/core:latest` | Alla tappa 2 fisseremo un tag immutabile per riproducibilità |
| Porta di default | `1865` (HTTP+WS sullo stesso) | Mappata da `:80` interno |
| WebSocket path | `/ws/<user_id>` | Il `user_id` è path param, non query |
| Custom endpoint | `@endpoint.get(path=..., prefix=...)` | Prefix `/public/api` pienamente supportato |
| Hook disponibili | `agent_prompt_prefix`, `before_cat_reads_message`, `before_cat_sends_message`, `agent_fast_reply`, lifecycle `@plugin activated/deactivated` | Tutti i nostri serviti |
| Working memory | `cat.working_memory.<attr>` | In-memory, per StrayCat, **non** persistente fra ws-disconnect |
| Memoria episodica | `cat.memory.vectors.episodic` | Persistente su Qdrant (embedded), per-`user_id` |
| Memoria dichiarativa | `cat.memory.vectors.declarative` | Comune all'istanza |
| Qdrant | Embedded nel core | Volume `/app/cat/data`. Nessun container separato per la v1 |
| Ollama | Esterno al compose | Gira su host, raggiunto via `host.docker.internal` |

### Nota sulla working memory
`cat.working_memory` è **effimera tra turni/disconnessioni**. Il `compiled_prompt` di bootstrap non può vivere lì — dev'essere persistito su disco (file JSON per `session_id`) e riletto a ogni turno dall'hook `agent_prompt_prefix`.

---

## 1. Decisioni consolidate (risposta ai 6 punti aperti)

| # | Tema | Decisione |
|---|---|---|
| 1 | Versione Cheshire Cat | **v1** (bugfix stable). Immagine `ghcr.io/cheshire-cat-ai/core:latest` alla tappa 2 con tag pinned |
| 2 | Cleanup sessione backend | **TTL + purge-on-disconnect esplicito**. Il frontend chiama `POST /public/api/session/<id>/purge` su `beforeunload`/`pagehide` via `navigator.sendBeacon`; un task periodico del plugin rimuove sessioni inattive > TTL (default 24h) |
| 3 | Embedder fingerprint | `sha256(provider + ":" + model + ":" + dimensions)`. Mismatch all'import → **rifiuto** con messaggio chiaro |
| 4 | Variabili vuote al primo invio | **Lasciate passare**: Nunjucks produce stringa vuota, il prompt viene inviato così com'è |
| 5 | Evidenziazione prompt sistema/utente | **Render con span marcate**: durante la compilazione Nunjucks, le espansioni `{{ var }}` vengono avvolte in `<mark data-var="name">...</mark>`; il frontend stilizza e mostra legenda |
| 6 | LLM/embedder | **Ollama locale sull'host**. Config iniziale consigliata: LLM `llama3.1:8b-instruct-q6_K`, embedder `nomic-embed-text` (768 dim). Modificabile via admin CCat |

---

## 2. Architettura runtime

### 2.1 Servizi docker compose

```
┌─────────────────────────────────────────────────┐
│  host (Linux/macOS)                             │
│                                                 │
│  ┌──────────┐      ┌─────────────────────────┐  │
│  │  ollama  │◄─────│  cheshire_cat_core      │  │
│  │  :11434  │      │  :1865 (proxied)        │  │
│  └──────────┘      │                         │  │
│                    │  qdrant embedded        │  │
│                    │  /app/cat/data (vol)    │  │
│                    └────────────┬────────────┘  │
│                                 │               │
│                    ┌────────────▼────────────┐  │
│                    │  nginx :80              │  │
│                    │  - / → frontend static  │  │
│                    │  - /ws/ → cat ws        │  │
│                    │  - /public/api/ → cat   │  │
│                    │  - /admin (basic auth)  │  │
│                    └────────────┬────────────┘  │
│                                 │               │
└─────────────────────────────────┼───────────────┘
                                  │
                          browser LAN
```

- **`nginx`**: reverse proxy + static file server. Unico punto di ingresso lato browser.
- **`cheshire_cat_core`**: container con CCat v1 e il plugin custom in bind mount.
- **`ollama`**: NON in docker-compose, assunto già in esecuzione sull'host. Raggiunto dal container Cat via `host.docker.internal` (Linux: `extra_hosts: ["host.docker.internal:host-gateway"]`).

### 2.2 Volumi

| Volume host | Mount container | Scopo |
|---|---|---|
| `./cat/plugins` | `/app/cat/plugins` | plugin custom in bind mount (hot reload in dev) |
| `./cat/data` | `/app/cat/data` | Qdrant embedded + memorie persistenti |
| `./data/logs` | `/app/cat/data/logs` | log JSONL del plugin |
| `./data/sessions` | `/app/cat/data/sessions` | bootstrap storage JSON per session_id |
| `./frontend` | (nginx) `/usr/share/nginx/html` | statici |
| `./nginx/conf.d` | `/etc/nginx/conf.d` | config vhost |

### 2.3 Mapping di rete (nginx)

| Route pubblica | Destinazione | Note |
|---|---|---|
| `GET /` | `frontend/index.html` statico | |
| `GET /logs` | `frontend/logs.html` | |
| `GET /about` | `frontend/about.html` | |
| `GET /assets/...` | static | |
| `GET /domain/...` | static | YAML topic letti dal browser |
| `GET,POST /public/api/...` | `http://cheshire_cat_core:80/public/api/...` | endpoint custom del plugin |
| `GET /ws/<sid>` | `http://cheshire_cat_core:80/ws/<sid>` (upgrade) | chat WebSocket |
| `GET,POST /admin/...` | `http://cheshire_cat_core:80/admin/...` | ADMIN CCat, dietro Basic Auth nginx |
| `GET,POST /docs` | bloccato o Basic Auth | swagger CCat (opzionale, solo dev) |

---

## 3. Ciclo di vita della sessione

### 3.1 Fasi

```
  [browser open]
        │
        ▼
  generate session_id (crypto.randomUUID)
        │
        ▼
  PREFLIGHT (phase = 'preflight')
  - load domain/list.yaml
  - load domain/<slug>/topic.yaml (per ciascuno)
  - user sceglie topic, compila vars
  - frontend compila prompt con Nunjucks
  - user può editare prompt, import/export/reset episodica
        │
        ▼  [primo invio]
        │
  POST /public/api/session/<sid>/bootstrap
    { topic_slug, variables, compiled_prompt, prompt_edited }
  → plugin scrive data/sessions/<sid>.json
        │
        ▼
  apertura WS /ws/<sid>
        │
        ▼
  ACTIVE (phase = 'active')
  - prompt bloccato, variabili bloccate, topic bloccato
  - chat libera via WS
  - import/export/reset episodica ancora permessi
        │
        ▼  [uno di questi eventi]
        │
  ┌─────┴───────────────────────────────────┐
  │ a) browser chiude o reload              │
  │    → beforeunload: sendBeacon POST      │
  │      /public/api/session/<sid>/purge    │
  │    → plugin:                            │
  │      - delete data/sessions/<sid>.json  │
  │      - delete Qdrant points where       │
  │        metadata.user_id == sid          │
  │                                         │
  │ b) inattività > TTL (24h default)       │
  │    → cron interno plugin:               │
  │      - stesso cleanup di (a)            │
  │                                         │
  │ c) chiamata esplicita reset             │
  │    → solo episodica pulita,             │
  │      bootstrap resta                    │
  └─────────────────────────────────────────┘
```

### 3.2 Identità
- `session_id` = `user_id` ai fini di CCat. È l'unica chiave.
- Formato consigliato: `s-<uuid4>` per distinguerlo a colpo d'occhio nei log.
- Non cambia mai durante la vita della sessione.

### 3.3 Bootstrap persistente
File `data/sessions/<session_id>.json`:

```json
{
  "session_id": "s-1f3c...",
  "topic_slug": "supporto-prodotto",
  "variables": {"product_name": "XYZ Suite", "customer_name": "Mario Rossi", "environment": "produzione"},
  "compiled_prompt": "Sei un assistente...",
  "prompt_edited": true,
  "created_at": "2026-04-18T10:00:00Z",
  "last_activity_at": "2026-04-18T10:15:00Z"
}
```

Aggiornamento `last_activity_at` ad ogni turno conversazionale (dentro hook `before_cat_reads_message`).

---

## 4. Schema YAML definitivo

### 4.1 `frontend/domain/list.yaml`

```yaml
topics:
  - supporto-prodotto
  - analisi-documento
```

Regole:
- lista di slug che indicizzano sottocartelle di `domain/`
- ordine = ordine di visualizzazione nel dropdown
- slug duplicati: solo la prima occorrenza viene considerata

### 4.2 `frontend/domain/<slug>/topic.yaml`

```yaml
name: Supporto prodotto
slug: supporto-prodotto
version: "1.0.0"
description: Assistenza guidata su un prodotto noto al sistema.
tags: [supporto, prodotto, rag]
prompt: |
  Sei un assistente specializzato nel prodotto {{ product_name }}.
  Contesto:
  - Cliente: {{ customer_name }}
  - Ambiente: {{ environment }}
variables:
  - name: product_name
    description: Nome del prodotto.
    placeholder: Es. XYZ Suite
    default: XYZ Suite
  - name: customer_name
    description: Nome del cliente o referente.
    placeholder: Es. Mario Rossi
    default: ""
  - name: environment
    description: Ambiente operativo.
    placeholder: Es. produzione, test
    default: produzione
```

### 4.3 Regole di validazione (frontend, `topic-loader.js`)

| Campo | Obbligatorio | Controllo |
|---|---|---|
| `name` | sì | string non vuota |
| `slug` | sì | string, deve coincidere col nome della cartella |
| `version` | sì | string semver-like, solo controllo di tipo |
| `description` | sì | string non vuota |
| `tags` | no | array di string |
| `prompt` | sì | string non vuota |
| `variables` | sì | array (anche vuoto) |
| `variables[].name` | sì | identificatore template valido: `^[a-zA-Z_][a-zA-Z0-9_]*$` |
| `variables[].description` | sì | string |
| `variables[].placeholder` | no | string (default: `""`) |
| `variables[].default` | no | string (default: `""`) |

Topic che violano anche un solo check vengono scartati e accodati a `state.yamlErrors` per visualizzazione non bloccante.

---

## 5. Contratto HTTP — endpoint pubblici del plugin

Tutti sotto prefix `/public/api`. Nessuna auth nella v1 (LAN-only).

### 5.1 Bootstrap

```
POST /public/api/session/{session_id}/bootstrap
Content-Type: application/json
```

Request body:
```json
{
  "topic_slug": "supporto-prodotto",
  "variables": {"product_name": "XYZ Suite"},
  "compiled_prompt": "Sei un assistente...",
  "prompt_edited": true
}
```

Response `201`:
```json
{
  "session_id": "s-1f3c...",
  "bootstrapped_at": "2026-04-18T10:00:00Z"
}
```

Errori:
- `409` se il file `data/sessions/<sid>.json` esiste già (bootstrap una volta sola per session)
- `400` se il body non rispetta lo schema

### 5.2 Stato episodica

```
GET /public/api/session/{session_id}/episodic/status
```

Response `200`:
```json
{
  "session_id": "s-1f3c...",
  "state": "present",
  "item_count": 14,
  "estimated_bytes": 48213,
  "last_activity_at": "2026-04-18T10:15:00Z",
  "bootstrapped": true
}
```

`state`: uno tra `empty` | `present` | `imported` | `reset`.
Il campo è uno stato sintetico per la UI, non è lo stato "reale" in Qdrant (che è sempre `present` o `empty`). Il plugin traccia l'ultimo evento in un file `data/sessions/<sid>.meta.json`.

### 5.3 Export episodica

```
GET /public/api/session/{session_id}/episodic/export
```

Response `200`: JSON conforme allo schema della sezione 7. Content-Type `application/json`, header `Content-Disposition: attachment; filename=session-<sid>.json`.

Errori:
- `404` se la sessione non è stata mai bootstrappata

### 5.4 Import episodica

```
POST /public/api/session/{session_id}/episodic/import
Content-Type: application/json
```

Request body: JSON conforme allo schema della sezione 7.

Semantica:
- **Replace totale**: vettori Qdrant per `user_id==sid` vengono cancellati e rimpiazzati con quelli del file; il file `data/sessions/<sid>.json` viene rimpiazzato con i metadati del file.
- **Fingerprint check**: se `embedder.fingerprint` del file ≠ fingerprint dell'istanza → `409 Conflict` con messaggio chiaro, nessuna modifica.
- **Session id override**: il `session_id` nel file può essere diverso da quello in URL; prevale quello in URL (permette di riprendere una sessione altrui nel proprio browser).

Response `200`:
```json
{
  "session_id": "s-1f3c...",
  "items_imported": 14,
  "state": "imported"
}
```

Errori:
- `400` formato non valido
- `409` fingerprint mismatch
- `413` payload troppo grande (limite nginx `client_max_body_size` da scegliere alla tappa 2, proposta: 20MB)

### 5.5 Reset episodica

```
POST /public/api/session/{session_id}/episodic/reset
```

Svuota i vettori Qdrant per `user_id==sid`. **Non** tocca il bootstrap.

Response `200`:
```json
{"session_id": "s-1f3c...", "state": "reset"}
```

### 5.6 Purge sessione

```
POST /public/api/session/{session_id}/purge
```

Cleanup totale:
- elimina `data/sessions/<sid>.json`
- elimina vettori Qdrant `user_id==sid`
- scrive una riga di log con event `session_purged`

Chiamato da frontend su `beforeunload`/`pagehide` via `navigator.sendBeacon`. Deve rispondere velocemente, anche in modo fire-and-forget.

Response `200`:
```json
{"session_id": "s-1f3c...", "purged": true}
```

Nota: l'endpoint è idempotente. Chiamarlo su una sessione inesistente restituisce comunque `200`.

### 5.7 Log — lista

```
GET /public/api/logs?date=2026-04-18&topic=supporto-prodotto&limit=100&offset=0
```

Query param tutti opzionali. `date` formato `YYYY-MM-DD`. Default: ultimi 100 record globali.

Response `200`:
```json
{
  "total": 42,
  "items": [
    {
      "log_id": "2026-04-18-0001",
      "timestamp": "2026-04-18T10:00:00Z",
      "topic_slug": "supporto-prodotto",
      "variables": {"product_name": "XYZ Suite"}
    }
  ]
}
```

Campi visibili nella lista: solo `log_id`, `timestamp`, `topic_slug`, `variables`. **Mai** `compiled_prompt`, **mai** `session_id` in chiaro nella lista.

### 5.8 Log — dettaglio

```
GET /public/api/logs/{log_id}
```

Response `200`:
```json
{
  "log_id": "2026-04-18-0001",
  "timestamp": "2026-04-18T10:00:00Z",
  "topic_slug": "supporto-prodotto",
  "variables": {"product_name": "XYZ Suite"},
  "compiled_prompt": "Sei un assistente...",
  "prompt_edited": true
}
```

Ancora: no `session_id`, no cronologia chat, no risposte del bot.

---

## 6. Contratto WebSocket

### 6.1 Path
```
ws://<host>/ws/<session_id>
```

Dietro nginx con upgrade header. Auth: nessuna in v1 (LAN-only). In caso di deploy meno trusted, `CCAT_API_KEY_WS` env var + query param `?token=...`.

### 6.2 Flusso di messaggi (semantica CCat v1)

**Client → server** (user message):
```json
{ "text": "ciao, ho un problema con XYZ" }
```

**Server → client** (risposta completa):
```json
{
  "type": "chat",
  "content": "Ciao! Raccontami...",
  "why": { ... }
}
```

**Server → client** (streaming token, se abilitato):
```json
{ "type": "chat_token", "content": "Ciao" }
```

**Server → client** (notifica applicativa):
```json
{ "type": "notification", "content": "..." }
```

### 6.3 Regole di apertura
1. Il browser apre il WS **dopo** che `POST /bootstrap` ha risposto `201`.
2. L'hook `agent_prompt_prefix` del plugin legge `data/sessions/<sid>.json` a ogni turno e sostituisce il prefix di default con `compiled_prompt`.
3. Se il WS viene aperto senza bootstrap, il plugin risponde con un hook `agent_fast_reply` che restituisce un errore utente (`"sessione non inizializzata"`).

### 6.4 Riconnessione
In v1: nessuna riconnessione automatica. Se il WS cade, l'utente deve ricaricare la pagina (e la sessione muore come da specifica). Alla tappa 10 valutiamo un retry limitato.

---

## 7. Formato JSON export/import della memoria episodica

### 7.1 Schema

```json
{
  "format": "ccat-episodic-session",
  "format_version": "1.0.0",
  "session_id": "s-1f3c...",
  "topic_slug": "supporto-prodotto",
  "variables": {
    "product_name": "XYZ Suite",
    "customer_name": "Mario Rossi",
    "environment": "produzione"
  },
  "compiled_prompt": "Sei un assistente...",
  "prompt_edited": true,
  "created_at": "2026-04-18T10:00:00Z",
  "last_activity_at": "2026-04-18T10:15:00Z",
  "embedder": {
    "provider": "ollama",
    "model": "nomic-embed-text",
    "dimensions": 768,
    "fingerprint": "sha256:3a7f..."
  },
  "episodic_items": [
    {
      "id": "mem-1",
      "role": "user",
      "text": "Ho un problema con XYZ Suite",
      "timestamp": "2026-04-18T10:00:10Z",
      "metadata": {"turn": 1, "source": "ws"},
      "embedding": [0.123, 0.456, 0.789]
    }
  ]
}
```

### 7.2 Regola fingerprint

```
fingerprint = "sha256:" + hex(sha256(provider + ":" + model + ":" + str(dimensions)))
```

Esempio:
```
sha256("ollama:nomic-embed-text:768")
→ sha256:3a7fbf...
```

Calcolato al boot del plugin una volta e cachato. Incluso in ogni export.
All'import, se `file.embedder.fingerprint != plugin.fingerprint` → **rifiuto `409`** con:

```json
{
  "error": "embedder_mismatch",
  "file_fingerprint": "sha256:...",
  "instance_fingerprint": "sha256:..."
}
```

### 7.3 Regole semantiche
- `session_id` nel file è indicativo: all'import prevale quello in URL.
- `topic_slug`, `variables`, `compiled_prompt`, `prompt_edited` **sovrascrivono** il bootstrap corrente (replace totale della sessione).
- `episodic_items[].embedding` è obbligatorio (niente rigenerazione in v1).
- `metadata` è un dict libero, non validato oltre il tipo.

---

## 8. Formato JSONL dei log applicativi

### 8.1 File
Path: `data/logs/YYYY-MM-DD.jsonl`. Un file per giorno UTC. Rotazione a mezzanotte UTC (nuovo file al primo write del giorno successivo).

### 8.2 Record

```
{"log_id":"2026-04-18-0001","timestamp":"2026-04-18T10:00:00Z","session_id":"s-1f3c...","topic_slug":"supporto-prodotto","variables":{"product_name":"XYZ Suite"},"compiled_prompt":"...","prompt_edited":true,"event":"bootstrap"}
```

Campi:

| Campo | Obbligatorio | Note |
|---|---|---|
| `log_id` | sì | `YYYY-MM-DD-NNNN`, counter giornaliero con padding 4 |
| `timestamp` | sì | ISO 8601 UTC |
| `session_id` | sì | mai esposto via API log (filtrato a read-time) |
| `topic_slug` | sì | |
| `variables` | sì | dict `str:str` |
| `compiled_prompt` | sì | intero, anche se lungo |
| `prompt_edited` | sì | bool |
| `event` | sì | `bootstrap` \| `turn` \| `session_purged` |

### 8.3 Regole
- Append-only. Nessuna riga viene mai modificata.
- Una riga = un JSON valido (no whitespace tra record se non `\n`).
- Eventi registrati:
  - `bootstrap`: una volta per sessione, al `POST /bootstrap`.
  - `turn`: a ogni messaggio utente (dentro hook `before_cat_reads_message`).
  - `session_purged`: una volta per sessione, al cleanup.
- **Non loggati**: risposte del bot, testo dei messaggi utente, embedding, contenuto recuperato dalla dichiarativa.

### 8.4 Lettura via API
Gli endpoint `/public/api/logs` leggono i file JSONL, filtrano via i campi non visibili (`session_id`), e rispondono. Niente indicizzazione: scan lineare del file del giorno. Per la v1 con volumi bassi va bene; se i log superano ~10k record/giorno riapriamo la discussione.

---

## 9. Mapping core Cheshire Cat vs plugin custom

| Funzionalità | Fornita da | Note |
|---|---|---|
| WebSocket chat | **Core CCat** | path `/ws/<user_id>`, streaming gestito nativamente |
| Invocazione LLM | **Core CCat** | configurato via admin per puntare a Ollama host |
| Embedder | **Core CCat** | Ollama `nomic-embed-text` configurato via admin |
| Retrieval episodica | **Core CCat** | automatico sotto `user_id` |
| Retrieval dichiarativa | **Core CCat** | automatico, comune all'istanza |
| Rabbit Hole (ingestione doc) | **Core CCat** | per caricare la dichiarativa. Useremo il suo endpoint `/rabbithole/` dagli script della tappa 9 |
| Sostituzione prompt prefix | **Plugin** (hook `agent_prompt_prefix`) | legge `data/sessions/<sid>.json` e ritorna `compiled_prompt` |
| Bootstrap sessione | **Plugin** (endpoint `POST /bootstrap`) | scrittura file JSON |
| Export/import/reset episodica | **Plugin** (endpoint + `episodic_io.py`) | interroga/manipola Qdrant via API CCat interne |
| Purge sessione | **Plugin** (endpoint `POST /purge`) | delete file + delete vectors |
| TTL cleanup | **Plugin** (task periodico, `@plugin activated` avvia thread) | ciclo ogni 30 minuti |
| Log JSONL | **Plugin** (hook `before_cat_reads_message` + `logs.py`) | file append giornalieri |
| Endpoint lista/dettaglio log | **Plugin** | scan file JSONL del giorno |
| Frontend | **Nuovo** | statico sotto nginx |
| Preprocess documenti | **Nuovo** | script esterno, tappa 9 |

---

## 10. Sicurezza e auth — scelte v1

### 10.1 Assunzione di rete
LAN o semi-trusted. Il vincolo di progetto è esplicito. Nessun deploy pubblico in v1.

### 10.2 Autenticazione applicata

| Path | Auth | Motivo |
|---|---|---|
| `/` (frontend) | nessuna | statico pubblico |
| `/public/api/*` | nessuna | il nome stesso lo dice; l'abuso è mitigato dal confinement di rete |
| `/ws/*` | nessuna | idem |
| `/admin/*` (CCat admin) | **Basic Auth nginx** | pannello admin di CCat, non deve essere raggiungibile da chiunque sulla LAN |
| `/docs` (swagger CCat) | Basic Auth in dev, bloccato in prod | ricognizione facilitata |

Credenziali Basic Auth generate con `htpasswd`, file in `nginx/.htpasswd`, non committato. `.env.example` documenterà come generarlo.

### 10.3 `CCAT_API_KEY_WS`
Non impostata in v1. Lasciata documentata in `.env.example` come upgrade path se si vuole chiudere il WS in uno scenario più paranoide.

### 10.4 CORS
Non rilevante: stesso origin (tutto dietro `nginx`).

### 10.5 Rate limiting / body size
- `client_max_body_size 20M` su nginx (per l'import episodica)
- Nessun rate limit in v1. Se servirà, `limit_req_zone` di nginx.

---

## 11. Criteri di accettazione della tappa 1

Questa tappa è considerata chiusa quando **tu** confermi che:

1. Le 6 decisioni della sezione 1 sono quelle che vuoi.
2. Gli endpoint della sezione 5 coprono tutti i bisogni della UI (nessun pattern manca).
3. Il formato JSON di export/import (sezione 7) è quello che vuoi versionare in Git per condividere sessioni.
4. Il formato JSONL dei log (sezione 8) non perde informazioni rilevanti per la pagina log, e non espone informazioni che non vuoi esporre.
5. Il mapping core vs plugin (sezione 9) è accettabile — niente che credevi in plugin è in realtà da scrivere, niente che credevi di dover scrivere in realtà è già in CCat.

Se tutti e cinque i punti sono "ok", passiamo alla **tappa 2** (scaffolding infrastruttura: `docker-compose.yml`, nginx config, directory layout, `.env.example`, `README` iniziale — `docker compose up` funzionante ma con chat ancora muta).

Se un punto non va, lo correggiamo qui prima di scrivere una sola riga di codice.
