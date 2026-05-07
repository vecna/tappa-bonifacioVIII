# SETUP.md

Istruzioni per portare il sistema online su una macchina nuova.

Letto una volta al primo deploy. Per operazioni ricorrenti (upgrade,
debug, gestione credenziali admin) vedere `MAINTENANCE.md`.

---

## 1. Prerequisiti

### Sempre richiesti
- **Docker** ≥ 24 (include Compose v2)
- **git**

### Se si usa LLM locale (scenario di default del progetto)
- **Ollama** ≥ 0.3, in esecuzione sull'host

### Se si usa LLM in cloud
Non serve Ollama. Si configura il Cat via admin panel puntando a
OpenAI / Anthropic / altro provider. Questa guida documenta il path
"tutto in locale" che è quello dichiarato come default di progetto.

---

## 2. Setup di Ollama

### 2.1 Installazione

**Linux:**
```bash
curl -fsSL https://ollama.com/install.sh | sh
```

**macOS:**
Scaricare il `.dmg` da <https://ollama.com/download> e installare.

**Windows:**
Possibile ma non testato in questo progetto. Usare WSL2 con setup
Linux.

### 2.2 Esporre Ollama al container

**Questo è il punto più facile da sbagliare.** Di default Ollama ascolta
solo su `127.0.0.1`. Il container del Cat non può raggiungerlo così.

Servono due cose contemporaneamente:
1. Ollama deve ascoltare su `0.0.0.0` (o almeno sull'interfaccia Docker).
2. Il container deve poter risolvere l'host.

**Linux (systemd):**
```bash
sudo systemctl edit ollama.service
```
Aggiungere nel file che si apre:
```ini
[Service]
Environment="OLLAMA_HOST=0.0.0.0:11434"
```
Poi:
```bash
sudo systemctl daemon-reload
sudo systemctl restart ollama
```

**macOS:**
Terminare Ollama dalla barra menu. Poi lanciare da terminale con la
env var:
```bash
OLLAMA_HOST=0.0.0.0:11434 ollama serve
```
(Per renderlo permanente, usare `launchctl setenv` o un wrapper nello
startup.)

**Verifica che Ollama sia raggiungibile dall'esterno:**
```bash
curl http://<ip-host-in-lan>:11434/api/tags
```
Deve rispondere con un JSON (anche vuoto: `{"models":[]}`).

### 2.3 Host-to-container resolution

Nel `docker-compose.yml` il container del Cat userà:
```
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

Su **macOS e Windows** `host.docker.internal` funziona out-of-the-box.

Su **Linux** serve aggiungere in compose (già presente nel nostro file,
ma documentato qui per chiarezza):
```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

---

## 3. Modelli Ollama

### 3.1 Modelli richiesti dal progetto

Il progetto ha bisogno di **due modelli**: un LLM e un embedder.
L'embedder è critico perché cambiare embedder dopo aver popolato la
memoria dichiarativa invalida tutte le memorie (gli embedding non sono
compatibili tra modelli diversi).

### 3.2 Scelta consigliata di default

```bash
# LLM conversazionale
ollama pull llama3.1:8b-instruct-q6_K

# Embedder
ollama pull nomic-embed-text
```

**Requisiti hardware indicativi** per questa combinazione:
- RAM: 16 GB minimo, 24 GB raccomandati
- disco: ~6 GB per i due modelli
- CPU funziona; GPU (CUDA/Metal) consigliata per latenza ragionevole

### 3.3 Alternative per macchine più potenti

LLM più capaci (se hai ≥32 GB RAM o GPU con ≥16 GB VRAM):
```bash
ollama pull llama3.1:70b-instruct-q4_K_M  # ~40 GB, ottimo ragionamento
ollama pull qwen2.5:14b-instruct-q6_K      # ~12 GB, ottimo multilingua
ollama pull mistral-small:24b-instruct-q5_K_M
```

### 3.4 Alternative per macchine più piccole

LLM leggeri (se hai 8 GB RAM):
```bash
ollama pull llama3.2:3b-instruct-q6_K   # ~3 GB, qualità discreta
ollama pull qwen2.5:7b-instruct-q4_K_M  # ~4.5 GB
```

### 3.5 Embedder — opzioni

`nomic-embed-text` (768 dim) è l'opzione di default: veloce, buon
multilingua, dimensionalità contenuta.

Alternative:
```bash
ollama pull mxbai-embed-large     # 1024 dim, più accurato, più lento
ollama pull bge-m3                # 1024 dim, multilingua molto forte
ollama pull snowflake-arctic-embed:m  # 768 dim, buon trade-off
```

**Attenzione:** se cambi embedder dopo aver popolato la dichiarativa,
devi reingerire tutti i documenti. Vedere `MAINTENANCE.md` sezione
"cambio embedder".

### 3.6 Verifica
```bash
ollama list
```
Devono comparire entrambi (LLM + embedder).

---

## 4. Clone e primo avvio

```bash
git clone <repo-url> chatbot-ccat
cd chatbot-ccat

cp .env.example .env
# Editare .env se necessario. Di default va bene.

# Generare credenziali admin (dettagli in MAINTENANCE.md)
bash scripts/manage_htpasswd.sh add admin

# Avviare
docker compose up -d
```

Verificare che i tre servizi siano "running":
```bash
docker compose ps
```

---

## 5. Prima configurazione del Cat

Il Cat ha un suo admin panel separato dal frontend del progetto. Lo si
usa UNA VOLTA per configurare LLM ed embedder, poi non più.

### 5.1 Aprire l'admin
Browser su:
```
http://<host>:1303/admin
```
Credenziali Basic Auth: quelle appena generate con `manage_htpasswd.sh`.

All'interno il Cat chiede eventualmente un suo login. In v1 lasciato
con credenziali di default (`admin/admin`). Per uso LAN-only va bene;
per hardening vedere `MAINTENANCE.md`.

### 5.2 Configurare LLM

`Settings → Language Model`:
- Provider: **Ollama**
- Base URL: `http://host.docker.internal:11434`
- Model: `llama3.1:8b-instruct-q6_K` (o quello scelto al 3.2/3.3/3.4)

Salvare. Il Cat valida la connessione.

### 5.3 Configurare Embedder

`Settings → Embedder`:
- Provider: **Ollama**
- Base URL: `http://host.docker.internal:11434`
- Model: `nomic-embed-text`

Salvare. **Attenzione**: al primo salvataggio CCat inizializza Qdrant
con le dimensioni di questo embedder. Cambiarlo dopo richiede il rebuild
delle memorie.

### 5.4 Smoke test
Sempre dall'admin, aprire la chat built-in del Cat e mandare un
messaggio tipo "ciao, funzioni?". Se arriva risposta, LLM e embedder
sono collegati correttamente.

---

## 6. Smoke test end-to-end del progetto

Aprire il frontend del progetto:
```
http://<host>:1303/
```

Controlli minimi:
1. Il dropdown argomenti mostra almeno un topic (quello di esempio).
2. Selezionando l'argomento appaiono variabili e prompt compilato.
3. Nel prompt compilato i valori utente sono evidenziati (bg diverso).
4. Si può editare il prompt.
5. Al primo invio il prompt si blocca visivamente.
6. La risposta del bot arriva nella chat.
7. L'export episodica scarica un JSON non vuoto.
8. Reload pagina → sessione persa, dropdown argomenti ricaricato.

Se tutti sette funzionano, il deploy è ok.

---

## 7. Ingestione documenti nella dichiarativa (opzionale v1)

Serve solo se vuoi che il bot abbia conoscenza di documenti specifici.
La pipeline è descritta dettagliatamente nella tappa 9 e in
`MAINTENANCE.md` sezione "dichiarativa". Riassunto:

```bash
# 1. Mettere i raw in data/raw/
cp ~/miei-documenti/*.pdf data/raw/

# 2. Preprocessare
docker compose run --rm cat python /app/cat/plugins/custom_session_plugin/scripts/preprocess_docs.py \
  --input-dir /app/data/raw \
  --output-dir /app/data/processed

# 3. Ingerire
docker compose run --rm cat python /app/cat/plugins/custom_session_plugin/scripts/ingest_processed_docs.py \
  --input-dir /app/data/processed
```

Da questo momento tutte le sessioni attingono a questi documenti via
RAG. Non c'è filtro per argomento in v1 — è una decisione esplicita di
`TAPPA1` sezione 16.

---

## 8. Problemi comuni al primo setup

| Sintomo | Causa tipica | Risolvi |
|---|---|---|
| Admin panel del Cat dice "no LLM configured" | Ollama non raggiungibile dal container | Sezione 2.2, specialmente `OLLAMA_HOST=0.0.0.0:11434` |
| Chat del Cat timeout dopo 30s | Modello troppo grande per l'hardware | Passare a un modello più piccolo (3.4) |
| Frontend carica ma nessun topic | `domain/list.yaml` malformato | Aprire `http://<host>:1303/logs` → se anche quello è vuoto, aprire console browser, i parse errors sono loggati in UI |
| `connection refused` su `/ws/...` | CCat non ancora pronto al primo avvio | Aspettare 30-60s, il Cat inizializza Qdrant |
| Prompt compilato mostra `{{ variable }}` letterale | Nome variabile nel template non coincide con un `variables[].name` nel YAML | Controllare lo YAML del topic |
| Basic Auth su `/admin` rifiuta credenziali | `.htpasswd` non esiste o è vuoto | Rilanciare `scripts/manage_htpasswd.sh add admin` |

Per debug più approfondito → `MAINTENANCE.md` sezione "diagnosi".
