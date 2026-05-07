# MAINTENANCE.md

Riferimento operativo per deploy, upgrade, manutenzione, debug.
Complementare a `SETUP.md` (first-time setup).

---

## 1. Checklist deploy su nuova macchina

Promemoria compatto, dettagli in `SETUP.md`:

- [ ] Docker ≥ 24 installato
- [ ] Ollama installato e in esecuzione
- [ ] Ollama esposto su `0.0.0.0:11434` (NON solo `127.0.0.1`)
- [ ] `curl http://<ip-lan>:11434/api/tags` risponde
- [ ] Modelli scaricati: un LLM + un embedder
- [ ] Repo clonato
- [ ] `.env` creato da `.env.example`
- [ ] `scripts/manage_htpasswd.sh add admin` eseguito
- [ ] `docker compose up -d` senza errori
- [ ] Admin CCat (`:1303/admin`) raggiungibile con Basic Auth
- [ ] LLM ed embedder configurati nell'admin CCat
- [ ] Frontend (`:1303/`) carica almeno un topic
- [ ] Chat end-to-end funzionante (messaggio → risposta)

---

## 2. URL interni importanti

Con `PUBLIC_PORT=1303` (default):

| URL | Cosa | Chi deve accedervi |
|---|---|---|
| `http://<host>:1303/` | Frontend chat | utenti finali |
| `http://<host>:1303/logs` | Pagina log applicativi | utenti (consultazione) |
| `http://<host>:1303/about` | Pagina about | utenti |
| `http://<host>:1303/ws/<sid>` | WebSocket chat | solo browser, interno |
| `http://<host>:1303/public/api/*` | Endpoint plugin | solo browser, interno |
| `http://<host>:1303/admin` | Admin CCat | **Basic Auth**, solo manutentori |
| `http://<host>:1303/docs` | Swagger CCat core | **Basic Auth** in dev, bloccato in prod |

Diagnostica (accessibili solo dall'host, non esposti):

| URL | Cosa |
|---|---|
| `http://localhost:11434/api/tags` | Modelli disponibili su Ollama |
| `http://localhost:11434/api/ps` | Modelli attualmente caricati in RAM/VRAM |
| dal container Cat: `http://host.docker.internal:11434/api/tags` | verifica che il Cat veda Ollama |

---

## 3. Config file critici

### 3.1 Sull'host

| File | Scopo | Note |
|---|---|---|
| `.env` | porte, versioni immagini, path volumi | committato senza secret; per ambienti specifici usare `.env.local` in gitignore |
| `docker-compose.yml` | definizione servizi | modificare con cautela, ha impatto su tutto |
| `docker-compose.override.yml` | override locali (dev) | opzionale, gitignored |
| `nginx/conf.d/site.conf` | routing, reverse proxy, Basic Auth | riavviare nginx dopo modifica: `docker compose restart nginx` |
| `nginx/auth/.htpasswd` | credenziali Basic Auth admin | **gitignored**, rigenerabile |
| `frontend/domain/list.yaml` | indice dei topic | modifiche riflesse al prossimo reload del browser |
| `frontend/domain/<slug>/topic.yaml` | definizione topic | idem |

### 3.2 Sull'host (Ollama)

| File | Scopo | OS |
|---|---|---|
| `/etc/systemd/system/ollama.service.d/override.conf` | `OLLAMA_HOST`, env custom | Linux |
| `~/.ollama/models/` | modelli scaricati | tutti (può essere pesante, ~10-50 GB) |
| `~/Library/LaunchAgents/com.ollama.plist` | autostart | macOS |

### 3.3 Nel container CCat

Accessibili via `docker compose exec cat ls <path>`:

| File | Scopo |
|---|---|
| `/app/cat/plugins/custom_session_plugin/` | il nostro plugin (bind mount da `./cat/plugins/`) |
| `/app/cat/data/` | volume persistente: Qdrant, metadata CCat (bind mount da `./cat/data/`) |
| `/app/cat/data/logs/` | log JSONL del plugin |
| `/app/cat/data/sessions/` | bootstrap persistito per session_id |
| `/app/cat/metadata.json` | metadata CCat (LLM e embedder configurati) |

---

## 4. Backup e restore

### 4.1 Cosa salvare

Dati "preziosi" (ricreabili solo con dolore):
- `cat/data/` — contiene Qdrant con le memorie dichiarative ingerite
- `nginx/auth/.htpasswd` — credenziali admin
- `frontend/domain/` — topic custom non committati (se ne hai)
- `data/raw/` — documenti raw prima del preprocess (se non li tieni altrove)

Dati "effimeri" (ricreabili con uno script):
- `data/processed/` — output del preprocess, rigenerabile
- `data/logs/` — log applicativi, tenere se interessano per audit
- `data/sessions/` — sessioni in corso, non rilevanti per backup

### 4.2 Backup veloce
```bash
# Spegnere per consistenza (Qdrant non è hot-backup-safe)
docker compose stop cat

tar czf backup-$(date +%Y%m%d).tar.gz \
  cat/data nginx/auth frontend/domain

docker compose start cat
```

### 4.3 Restore
```bash
docker compose down
tar xzf backup-YYYYMMDD.tar.gz
docker compose up -d
```

---

## 5. Gestione credenziali admin (htpasswd)

Il file `nginx/auth/.htpasswd` protegge `/admin/*`. È generato tramite
un container httpd temporaneo, così non serve installare
`apache2-utils` sull'host.

### 5.1 Helper script
`scripts/manage_htpasswd.sh` incapsula le operazioni comuni. Usa
bcrypt (`-B`) — più forte di MD5/SHA.

```bash
# Aggiungere o cambiare password di un utente
bash scripts/manage_htpasswd.sh add <username>

# Rimuovere un utente
bash scripts/manage_htpasswd.sh remove <username>

# Listare utenti
bash scripts/manage_htpasswd.sh list

# Rigenerare da zero (distruttivo)
bash scripts/manage_htpasswd.sh reset
```

### 5.2 Cosa fa internamente
```bash
docker run --rm -it \
  -v "$(pwd)/nginx/auth:/auth" \
  httpd:2.4-alpine \
  htpasswd -B /auth/.htpasswd <username>
```

Al primo utente (file non esistente) usa `-Bc` per crearlo.

### 5.3 Applicazione modifiche
nginx legge `.htpasswd` a ogni richiesta, **non serve restart**.
Verificarlo con:
```bash
curl -u <username>:<password> http://<host>:1303/admin
```

---

## 6. Procedure di upgrade

### 6.1 Aggiornare Cheshire Cat

Il Cat si pinna via tag immagine in `.env`:
```
CCAT_IMAGE_TAG=1.8.3
```

Per aggiornare:
```bash
# Backup preventivo
docker compose stop cat
tar czf pre-upgrade-$(date +%Y%m%d).tar.gz cat/data
docker compose start cat

# Modificare .env con il nuovo tag
# Poi
docker compose pull cat
docker compose up -d cat
docker compose logs -f cat
```

Se qualcosa rompe, rollback:
```bash
# Rimettere il vecchio tag in .env
docker compose up -d cat
```

**Nota:** v1 del Cat è in bugfix only, quindi aggiornamenti sono rari
e conservativi. Quando arriverà v2 stabile, il progetto valuterà
esplicitamente la migrazione — non è automatica.

### 6.2 Aggiornare nginx
Stessa procedura, tag in `.env`: `NGINX_IMAGE_TAG=1.27-alpine`.

### 6.3 Aggiornare Ollama (sull'host)

Linux:
```bash
curl -fsSL https://ollama.com/install.sh | sh
sudo systemctl restart ollama
```

macOS:
Scaricare nuova versione da <https://ollama.com/download>.

Verifica post-upgrade:
```bash
curl http://localhost:11434/api/tags   # deve rispondere
docker compose exec cat curl http://host.docker.internal:11434/api/tags
# ↑ se questo fallisce, OLLAMA_HOST è tornato a 127.0.0.1 dopo
#   l'upgrade. Rifare la config systemd (vedere SETUP.md 2.2).
```

### 6.4 Aggiornare modelli Ollama
```bash
ollama pull llama3.1:8b-instruct-q6_K  # re-pull = update se c'è versione nuova
```

Un nuovo modello LLM non rompe niente. Un nuovo modello **embedder**
invece sì — vedere sezione seguente.

---

## 7. Cambio embedder

**È un'operazione distruttiva per le memorie.** Gli embedding di un
modello non sono compatibili con quelli di un altro. Cambiare embedder
significa:
- la dichiarativa va svuotata e tutti i documenti reingeriti
- tutti gli export di sessione JSON esistenti diventano non più
  importabili (fingerprint mismatch)

### 7.1 Procedura
```bash
# 1. Backup
docker compose stop cat
tar czf pre-embedder-change.tar.gz cat/data
docker compose start cat

# 2. Cambiare embedder nell'admin CCat
# Settings → Embedder → nuovo modello → save

# 3. Svuotare la dichiarativa via admin
# Memory → Wipe declarative memory

# 4. Re-ingerire i documenti
bash scripts/reingest_all.sh   # convenzione, vedere tappa 9
```

### 7.2 Conseguenze per gli utenti
Tutti gli export JSON di sessione creati prima del cambio diventano
inutilizzabili. Questo è by design: il rifiuto al fingerprint mismatch
impedisce di importare memorie incoerenti (sezione 7.2 di TAPPA1).

---

## 8. Log e loro gestione

### 8.1 Rotazione
Il plugin scrive un file JSONL per giorno UTC in
`data/logs/YYYY-MM-DD.jsonl`. Nessuna scadenza automatica.

### 8.2 Pulizia manuale
```bash
# Eliminare log più vecchi di 90 giorni
find data/logs -name "*.jsonl" -mtime +90 -delete
```

Aggiungibile a cron dell'host se serve.

### 8.3 Log dei container (CCat, nginx)
Separati dai log applicativi del plugin. Gestiti da Docker:
```bash
docker compose logs cat           # stdout/stderr del Cat
docker compose logs nginx
docker compose logs --tail=100 -f cat   # live tail
```

Configurare la rotazione nel `docker-compose.yml` tramite
`logging.options.max-size` e `max-file` se servono retention policy
specifiche.

---

## 9. Purge e cleanup sessioni

### 9.1 Automatico
Un task interno al plugin (`@plugin activated` avvia un thread) scansiona
ogni 30 minuti `data/sessions/*.json` e purga le sessioni con
`last_activity_at` più vecchio di `SESSION_TTL_HOURS` (default 24).

### 9.2 Manuale — forzare cleanup di una sessione
```bash
curl -X POST http://<host>:1303/public/api/session/<sid>/purge
```

### 9.3 Manuale — wipe totale sessioni
```bash
docker compose exec cat rm -f /app/cat/data/sessions/*.json
# e poi svuotare la Qdrant dell'episodica — unico modo semplice in v1:
# fermare cat, rimuovere cat/data/long_term_memory/collections/episodic/,
# far ricreare al boot successivo.
docker compose stop cat
rm -rf cat/data/long_term_memory/collections/episodic
docker compose start cat
```

Attenzione: così si perdono TUTTE le sessioni in volo, non solo quelle
stantie.

---

## 10. Diagnosi quando qualcosa non funziona

Approccio per livelli, dal basso verso l'alto.

### 10.1 "nessuno risponde"
```bash
docker compose ps
```
Tutti e tre i servizi devono essere `running` (o `healthy`). Se uno è
`exited`:
```bash
docker compose logs <nome-servizio>
```

### 10.2 "frontend carica ma la chat non risponde"

1. WS connesso? Aprire DevTools → Network → WS. Deve esserci
   un frame `Upgraded`.
2. Messaggi inviati? Stessa tab, vedere i frame in uscita.
3. Il Cat riceve? `docker compose logs -f cat` durante l'invio.
4. Il Cat può chiamare Ollama? Dal container:
   ```bash
   docker compose exec cat curl http://host.docker.internal:11434/api/tags
   ```
5. Ollama risponde? Sull'host:
   ```bash
   curl http://localhost:11434/api/tags
   ```

Se 5 ok ma 4 fallisce → sezione 2.2 di `SETUP.md`, è il 90% dei casi.

### 10.3 "i topic non compaiono"

1. `http://<host>:1303/domain/list.yaml` deve scaricare lo YAML.
2. `http://<host>:1303/domain/<slug>/topic.yaml` deve scaricare ciascun
   YAML di topic.
3. Console browser → la pagina ha un'area "YAML errors" che elenca i
   topic scartati e il motivo.

### 10.4 "il prompt compilato è vuoto o mostra `{{var}}` letterale"

Il nome della variabile nel template (tra `{{ }}`) deve coincidere
esattamente con un `variables[].name` nel YAML. Case-sensitive.

### 10.5 "import episodica rifiutato con 409"

Il fingerprint dell'embedder nel file non coincide con quello
dell'istanza. Le cause tipiche:
- hai cambiato embedder nell'admin
- stai importando un export da un'altra istanza con embedder diverso
- i modelli Ollama sono gli stessi ma con versione diversa (raro, ma
  possibile se il manifest cambia)

Verificare il fingerprint corrente:
```bash
curl http://<host>:1303/public/api/session/any-sid/episodic/status
# non ha questo campo nello schema base — vedere sezione 11 se serve
# aggiungere un endpoint di diagnostica
```

In v1 non c'è un bypass del check. Se vuoi comunque importare, o
ripristini l'embedder originale, o ri-generi il file senza embedding
e accetti la perdita.

### 10.6 "sessione persa al reload e non posso recuperarla"

By design (TAPPA1 sezione 3.2). L'unico modo di recuperare una
sessione è aver scaricato il JSON episodico **prima** del reload e
reimportarlo in una nuova sessione.

---

## 11. Cose che non facciamo in v1

Documentate qui per evitare cicli di "perché non è implementato":

- Nessun database separato. Qdrant è embedded nel Cat, sessioni e log
  sono su filesystem.
- Nessun admin web del plugin. Le operazioni sono via endpoint HTTP o
  file system.
- Nessuna autenticazione utente. LAN-only è un vincolo esplicito.
- Nessuna isolation multi-tenant. Tutti gli utenti sulla LAN vedono gli
  stessi topic, hanno accesso agli stessi log, ecc.
- Nessuna cifratura delle sessioni persistite. `data/sessions/*.json`
  contiene prompt compilato e variabili in chiaro.
- Nessuna riconnessione WS automatica (riparleremo alla tappa 10).
- Nessun filtro della dichiarativa per argomento (roadmap futura).

---

## 12. Contatti e riferimenti esterni

- Cheshire Cat v1 docs: <https://cheshire-cat-ai.github.io/docs/>
- CCat core repo (branch `develop` = v1 bugfix): <https://github.com/cheshire-cat-ai/core>
- Ollama docs: <https://github.com/ollama/ollama/blob/main/docs/>
- Nunjucks docs (frontend template): <https://mozilla.github.io/nunjucks/>
- js-yaml: <https://github.com/nodeca/js-yaml>

Per dubbi interni al progetto: vedere `TAPPA1_decisioni_e_contratti.md`,
`TAPPA1_addendum.md`, `docs/openapi.yaml`.
