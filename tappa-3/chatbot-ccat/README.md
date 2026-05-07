# Chatbot CCat

Prototipo di chatbot web basato su **Cheshire Cat v1**, con frontend
statico, plugin custom minimo, e pipeline documentale esterna.

Pensato per ambienti LAN o semi-trusted. Sperimentazione personale o
di piccolo team.

---

## Caratteristiche

- **Frontend statico** multi-pagina, JavaScript vanilla con moduli ES,
  librerie vendorizzate localmente. Nessun build step.
- **Topic caricati da YAML** sul browser. Prompt compilato con
  Nunjucks nel frontend e editabile prima del primo invio.
- **Sessioni effimere** identificate da un `session_id` generato nel
  browser. Recupero sessione solo via export/import manuale JSON.
- **Memoria dichiarativa** comune all'istanza (read-only lato utente),
  **memoria episodica** per-sessione, esportabile e reimportabile.
- **Log applicativi** JSONL append-only, consultabili via pagina
  dedicata con privacy sulle parti sensibili (niente cronologia chat).
- **Deploy docker-compose** — un solo comando per partire.

---

## Stato del progetto

Sviluppo per tappe:

| # | Tappa | Stato |
|---|---|---|
| 1 | Decisioni e contratti | ✅ consegnata |
| 2 | **Scaffolding infrastruttura** | ✅ **sei qui** |
| 3 | Frontend — shell, CSS, vendoring | ⬜ |
| 4 | Frontend — topic loader + prompt builder | ⬜ |
| 5 | Frontend — chat e WebSocket | ⬜ |
| 6 | Plugin backend — bootstrap sessione | ⬜ |
| 7 | Plugin backend — memoria episodica | ⬜ |
| 8 | Plugin backend — log + pagina log | ⬜ |
| 9 | Pipeline documentale | ⬜ |
| 10 | Rifiniture | ⬜ |

---

## Quick start

Prerequisiti: **Docker** e **Ollama** sull'host. Setup dettagliato in
[`SETUP.md`](./SETUP.md).

```bash
# 1. Preparare .env
cp .env.example .env
# (modificare se necessario; i default vanno bene per un deploy in LAN)

# 2. Generare credenziali admin
bash scripts/manage_htpasswd.sh add admin

# 3. Avviare
docker compose up -d

# 4. Verificare
curl -f http://localhost:1303/                     # → pagina placeholder
curl -fI http://localhost:1303/admin 2>&1 | head   # → 401 (Basic Auth richiesto)
```

A questo punto:
- `http://localhost:1303/` — frontend (placeholder in tappa 2)
- `http://localhost:1303/admin` — admin Cheshire Cat (Basic Auth)

---

## Documentazione

| Documento | Scopo |
|---|---|
| `README.md` (questo file) | panoramica veloce |
| [`SETUP.md`](./SETUP.md) | setup iniziale (Ollama, modelli, prima config CCat) |
| [`MAINTENANCE.md`](./MAINTENANCE.md) | operazioni ricorrenti, deploy, debug, upgrade |
| [`TAPPA1_decisioni_e_contratti.md`](./TAPPA1_decisioni_e_contratti.md) | razionale architetturale, decisioni progettuali |
| [`TAPPA1_addendum.md`](./TAPPA1_addendum.md) | delta decisioni post-review |
| [`docs/openapi.yaml`](./docs/openapi.yaml) | spec OAS 3.1 degli endpoint plugin |

Per approfondimenti architetturali, il riferimento è `TAPPA1_*`.
Per metterlo in piedi su una macchina nuova, `SETUP.md`. Per capire
dove guardare quando qualcosa non funziona, `MAINTENANCE.md` § 10.

---

## Struttura del repository

```
chatbot-ccat/
├── docker-compose.yml         Definizione servizi (cat + nginx)
├── .env.example               Template configurazione
├── .gitignore
├── README.md
├── SETUP.md
├── MAINTENANCE.md
├── TAPPA1_*.md                Documenti architetturali
├── docs/
│   └── openapi.yaml
├── nginx/
│   ├── conf.d/site.conf       Routing, proxy, Basic Auth
│   └── auth/                  .htpasswd generato localmente
├── frontend/
│   ├── index.html  logs.html  about.html
│   ├── assets/{css,js,vendor} File vendorizzati e moduli ES
│   └── domain/                Topic YAML (vuoto in tappa 2)
├── cat/
│   ├── plugins/custom_session_plugin/   Plugin CCat (tappa 6+)
│   └── data/                  Runtime state persistente (gitignored)
├── data/
│   ├── raw/                   Input pipeline documentale (tappa 9)
│   └── processed/             Output pipeline (tappa 9)
└── scripts/
    └── manage_htpasswd.sh     Gestione credenziali Basic Auth
```

---

## Comandi utili

```bash
# Status
docker compose ps
docker compose logs -f cat
docker compose logs -f nginx

# Riavvio dei servizi dopo modifiche
docker compose restart nginx       # dopo modifiche a nginx/conf.d/
docker compose restart cat         # dopo modifiche al plugin custom

# Pulizia
docker compose down                # stop + rimuovi container (volumi preservati)

# Gestione credenziali admin
bash scripts/manage_htpasswd.sh help
```

---

## Licenza

GPL-3.0-or-later. Compatibile con Cheshire Cat core (anch'esso GPL-3.0).
