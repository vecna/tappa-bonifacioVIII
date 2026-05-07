# Custom Session Plugin

Plugin Python per Cheshire Cat v1 del progetto chatbot-ccat.

## Contenuto

| File | Scopo |
|---|---|
| `plugin.json` | metadati richiesti dall'admin CCat |
| `__init__.py` | rende la cartella un package Python (per import relativi) |
| `models.py` | schemi Pydantic dei request/response body |
| `session_store.py` | persistenza file JSON delle sessioni |
| `hooks.py` | hook `agent_prompt_prefix` (iniezione prompt custom) |
| `endpoints.py` | endpoint HTTP `POST /public/api/session/{session_id}/bootstrap` |

## Stato per tappa

### ✅ Tappa 6 (questa)
- Bootstrap sessione: persistenza `compiled_prompt` su filesystem.
- Hook `agent_prompt_prefix`: legge il file e sostituisce il prompt di sistema.
- Fail-soft: sessioni mancanti o corrotte non bloccano la chat.

### ⬜ Tappa 7
- Endpoint `GET /episodic/status`, `/episodic/export`
- Endpoint `POST /episodic/import`, `/episodic/reset`
- Endpoint `POST /purge`
- `episodic_io.py` con logica Qdrant via CCat
- TTL cleanup task

### ⬜ Tappa 8
- `logs.py` con scrittura JSONL append-only
- Endpoint `GET /public/api/logs`, `/public/api/logs/{log_id}`
- Hook `before_cat_reads_message` per log turno e touch activity

## Integrazione con il Cat

Il plugin si attiva tramite l'admin panel del Cat all'indirizzo
`http://<host>:1303/admin` (Basic Auth). Pagina Plugins → toggle su
"Custom Session Plugin". Dopo l'attivazione gli hook e gli endpoint
sono caricati automaticamente.

In modalità sviluppo con `CCAT_DEBUG=true`, il Cat ricarica il plugin
al cambio file senza bisogno di restart del container.

## File su disco

Il plugin scrive in `/app/cat/data/sessions/` (= host `./cat/data/sessions/`):
- `s-<uuid>.json` — dati di bootstrap per sessione
- `s-<uuid>.meta.json` — stato UI episodica (tappa 7)

Questa directory è nel volume `cat/data` gestito dal docker-compose,
quindi sopravvive ai restart del container ma è purgata dal cleanup
TTL (tappa 7) e dall'endpoint `/purge`.

## Test manuale dell'endpoint bootstrap

```bash
# Dal browser il session_id è generato con prefisso "s-". Testiamo a mano.
SID="s-test-manual-$RANDOM"

curl -i -X POST \
  -H "Content-Type: application/json" \
  -d "{
    \"topic_slug\": \"supporto-prodotto\",
    \"variables\": {\"product_name\": \"Test\"},
    \"compiled_prompt\": \"Sei un assistente di test.\",
    \"prompt_edited\": false
  }" \
  "http://localhost:1303/public/api/session/$SID/bootstrap"

# Risposta attesa: 201 Created con body {session_id, bootstrapped_at}

# Verifica il file creato:
ls -la cat/data/sessions/
cat cat/data/sessions/$SID.json
```

## Vedi anche

- `docs/openapi.yaml` — contratto HTTP completo
- `TAPPA1_decisioni_e_contratti.md` § 12 — specifica backend
- `MAINTENANCE.md` § 3.3 — path interni al container
