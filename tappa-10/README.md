# Chatbot CCat

Prototipo di chatbot web basato su **Cheshire Cat AI v1**, con frontend
statico, plugin custom dedicato, e pipeline documentale esterna.

Pensato per ambienti LAN o semi-trusted. Sperimentazione personale o
di piccolo team. Deploy in un comando con `docker compose`.

---

## Caratteristiche

- **Frontend statico multi-pagina** — JavaScript vanilla con moduli ES,
  librerie vendorizzate localmente (Nunjucks, js-yaml). Nessun build step.
- **Topic caricati da YAML** sul browser — ogni argomento è un file YAML
  con variabili e template di prompt. Prompt compilato con Nunjucks nel
  frontend e editabile prima del primo invio.
- **Sessioni effimere** — identificate da un `session_id` generato nel
  browser. Purge automatico su chiusura tab + TTL server-side (default 24h).
  Recupero sessione via export/import manuale JSON.
- **Memoria episodica per-sessione** — isolata per `user_id` nel Cat,
  esportabile e reimportabile. Rifiuto di import con embedder diverso
  (fingerprint sha256 calcolato e verificato).
- **Log applicativi JSONL** con rotazione giornaliera e privacy
  by-construction — la pagina `/logs` mostra solo metadati (timestamp,
  topic, variabili, prompt compilato) e mai cronologia chat.
- **Streaming dei token** nelle risposte del Cat, con riconnessione
  WebSocket automatica e toast non-bloccanti per feedback operativi.
- **Pipeline documentale** — due script Python (`preprocess_docs.py`,
  `ingest_processed_docs.py`) per portare documenti esterni nella
  memoria dichiarativa del Cat, con idempotenza via hash.

---

## Quick start

Prerequisiti: **Docker** ≥ 24 e **Ollama** sull'host (o raggiungibile
in LAN). Setup dettagliato in [`SETUP.md`](./SETUP.md).

```bash
# 1. Clona il repo ed entra
git clone <repo-url> chatbot-ccat
cd chatbot-ccat

# 2. Prepara l'ambiente
cp .env.example .env
# (rivedi .env se cambi porta pubblica, host Ollama, o TTL)

# 3. Genera le credenziali admin (Basic Auth su /admin)
bash scripts/manage_htpasswd.sh add admin

# 4. Avvia
docker compose up -d

# 5. Verifica
curl -fI http://localhost:1303/                   # 200 (frontend)
curl -fI http://localhost:1303/admin 2>&1 | head  # 401 (Basic Auth richiesto)
```

A questo punto:
- `http://localhost:1303/` — frontend (chat)
- `http://localhost:1303/logs` — registro log
- `http://localhost:1303/about` — pagina informativa
- `http://localhost:1303/admin` — admin Cheshire Cat (Basic Auth)

### Prima configurazione necessaria

Nell'admin del Cat:
1. Scegli un **LLM** (es. Ollama → modello `qwen3:8b` sul tuo host)
2. Scegli un **Embedder** (es. Ollama → modello `nomic-embed-text`)
3. Abilita il plugin **Custom Session Plugin** (pagina Plugins)

Dettagli in `SETUP.md` § 5.

---

## Struttura del repository

```
chatbot-ccat/
├── docker-compose.yml              servizi cat + nginx
├── .env.example                    template configurazione
├── README.md                       questo file
├── SETUP.md                        first-time setup
├── MAINTENANCE.md                  operazioni ricorrenti
├── TAPPA1_decisioni_e_contratti.md decisioni architetturali
├── TAPPA1_addendum.md              delta post-review
├── docs/
│   └── openapi.yaml                OAS 3.1 degli endpoint plugin
├── nginx/
│   ├── conf.d/site.conf            routing, proxy, Basic Auth
│   └── auth/                       .htpasswd generato localmente
├── frontend/
│   ├── index.html  logs.html  about.html
│   ├── assets/
│   │   ├── css/app.css
│   │   ├── js/                     moduli ES (app, chat, ui, toast, …)
│   │   └── vendor/                 js-yaml, nunjucks pinned locali
│   └── domain/                     topic YAML (list + cartelle per slug)
├── cat/
│   ├── plugins/custom_session_plugin/   plugin Python del progetto
│   └── data/                       runtime state persistente (gitignored)
├── data/
│   ├── raw/                        input pipeline documentale
│   └── processed/                  output pipeline
└── scripts/
    ├── manage_htpasswd.sh          gestione credenziali Basic Auth
    ├── preprocess_docs.py          pulizia documenti
    ├── ingest_processed_docs.py    upload al Cat via RabbitHole
    ├── preprocess_rules.yaml       regole preprocessing (opzionali)
    └── _common.py                  utility condivise
```

---

## Endpoint del plugin

Tutti sotto `/public/api/`, documentati in `docs/openapi.yaml`:

| Metodo | Path | Scopo |
|---|---|---|
| POST | `/session/{sid}/bootstrap` | Registra topic + variabili + compiled_prompt |
| GET  | `/session/{sid}/episodic/status` | Stato memoria episodica (item_count, state, …) |
| GET  | `/session/{sid}/episodic/export` | Scarica JSON reimportabile |
| POST | `/session/{sid}/episodic/import` | Sostituisce sessione con file JSON |
| POST | `/session/{sid}/episodic/reset` | Svuota episodica, bootstrap intatto |
| POST | `/session/{sid}/purge` | Cleanup totale (idempotente) |
| GET  | `/logs` | Lista log (privacy-filtered) |
| GET  | `/logs/{log_id}` | Dettaglio log (include compiled_prompt) |

---

## Pipeline documentale

Per ingerire documenti esterni nella memoria dichiarativa del Cat:

```bash
# Metti i documenti in data/raw/ (supportati: .md, .txt, .pdf)
cp manuale.md data/raw/

# Pulisci e crea manifest
python3 scripts/preprocess_docs.py
# → data/processed/manuale.md + data/processed/manuale.md.meta.json

# Carica al Cat
python3 scripts/ingest_processed_docs.py
# → POST /rabbithole/ + traccia in data/processed/.ingested.json
```

Entrambi gli script sono idempotenti: rilanciarli salta i file
invariati (hash check). `--force` per rigenerare/riuploadare.
`--dry-run` per simulare. Dettagli in `MAINTENANCE.md` § 13.

Dipendenze Python: `requests` e (opzionale) `pyyaml`:

```bash
pip install requests pyyaml
```

---

## Documentazione

| Documento | Scopo |
|---|---|
| [`README.md`](./README.md) | questa panoramica |
| [`SETUP.md`](./SETUP.md) | setup iniziale (Ollama, modelli, prima config Cat) |
| [`MAINTENANCE.md`](./MAINTENANCE.md) | deploy, debug, upgrade, pipeline docs |
| [`SMOKE_TEST.md`](./SMOKE_TEST.md) | checklist verifica end-to-end post-deploy |
| [`TAPPA1_decisioni_e_contratti.md`](./TAPPA1_decisioni_e_contratti.md) | razionale architetturale |
| [`TAPPA1_addendum.md`](./TAPPA1_addendum.md) | delta decisioni post-review |
| [`docs/openapi.yaml`](./docs/openapi.yaml) | spec OAS 3.1 degli endpoint plugin |
| [`cat/plugins/custom_session_plugin/README.md`](./cat/plugins/custom_session_plugin/README.md) | readme del plugin |

---

## Comandi utili

```bash
# Status servizi
docker compose ps
docker compose logs -f cat
docker compose logs -f nginx

# Riavvio dopo modifiche
docker compose restart nginx     # dopo modifiche a nginx/conf.d/
docker compose restart cat       # dopo modifiche al plugin custom

# Stop senza perdita dati
docker compose down              # preserva volumi

# Credenziali admin
bash scripts/manage_htpasswd.sh help

# Ispezione sessioni
docker compose exec cat ls /app/cat/data/sessions/
docker compose exec cat cat /app/cat/data/logs/$(date -u +%Y-%m-%d).jsonl | tail -5
```

---

## Risorse esterne

- [Cheshire Cat AI](https://cheshirecat.ai/) (framework)
- [Docs CCat v1](https://cheshire-cat-ai.github.io/docs/)
- [Ollama](https://ollama.com/) (LLM locali)
- [Qdrant](https://qdrant.tech/) (vector DB usato dal Cat)

---

## Licenza

GPL-3.0-or-later. Compatibile con Cheshire Cat core (anch'esso GPL-3.0).
