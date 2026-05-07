# Smoke test manuale

Checklist da eseguire dopo un deploy nuovo o un upgrade per verificare
che tutto funzioni end-to-end. Tempo stimato: 10-15 minuti.

Prerequisiti:
- `docker compose up -d` completato senza errori
- Ollama in esecuzione con almeno un LLM e un embedder installati
- Plugin `Custom Session Plugin` attivo nell'admin del Cat

---

## 1. Infrastruttura base

- [ ] `docker compose ps` → entrambi i servizi `Up`
- [ ] `curl -fI http://localhost:1303/` → `200 OK`
- [ ] `curl -fI http://localhost:1303/admin` → `401 Unauthorized`
- [ ] Browser su `http://localhost:1303/` → pagina chat visibile
- [ ] Browser su `http://localhost:1303/logs` → pagina log visibile
- [ ] Browser su `http://localhost:1303/about` → pagina about visibile
- [ ] Browser su `http://localhost:1303/admin` → prompt Basic Auth, poi admin Cat
- [ ] Nell'admin Cat, LLM ed Embedder configurati e funzionanti

---

## 2. Frontend base

- [ ] Dropdown argomenti popolato con i topic da `frontend/domain/list.yaml`
- [ ] Selezione argomento → variabili e prompt compilato appaiono
- [ ] Modifica variabile → prompt compilato si aggiorna con highlight
      `<mark>` sui valori iniettati
- [ ] Modifica manuale del prompt editor → nel pannello appare "prompt modificato"
- [ ] Click "Ricompila" → dialog di conferma → variabili ricostruiscono il prompt

---

## 3. Chat e WebSocket

- [ ] Primo messaggio inviato → nel network compare `POST /public/api/session/s-.../bootstrap`
      con risposta `201`
- [ ] Subito dopo, si apre un WebSocket su `/ws/s-...`
- [ ] Pallino connessione nel footer diventa verde
- [ ] Il messaggio utente appare subito come bolla blu a destra
- [ ] La risposta del Cat arriva con streaming (cursore `▍` lampeggiante
      durante la generazione, sparisce al completamento)
- [ ] Controlli preflight (dropdown, variabili, editor prompt) sono ora
      effettivamente disabilitati (non solo visualmente)
- [ ] Secondo messaggio: la conversazione continua con contesto

---

## 4. Resilienza del WebSocket (tappa 10)

- [ ] Chat attiva. Da un terminale: `docker compose restart cat`
- [ ] Nel browser: toast warning "Connessione persa. Riprovo tra Ns…"
- [ ] Pallino footer diventa rosso
- [ ] Dopo backoff esponenziale, la riconnessione va a buon fine quando
      il Cat torna su → toast success "Connessione ristabilita"
- [ ] La chat è di nuovo usabile senza reload

---

## 5. Memoria episodica

### Status polling

- [ ] DevTools → Network, filtra "status": GET ogni 6s circa
- [ ] Pannello "Memoria episodica" aggiornato con item_count crescente
      a ogni turno
- [ ] Cambio tab browser per 30s → polling sospeso
- [ ] Ritorno al tab → refresh immediato

### Export/Import

- [ ] Click "Esporta JSON" → scarica `session-s-....json` con topic,
      variabili, compiled_prompt, embedder.fingerprint, episodic_items
- [ ] Apri il file: contiene effettivamente gli embedding (array di float)
- [ ] Apri nuova tab: sessione vuota, niente topic
- [ ] Click "Importa JSON" → seleziona il file precedente → conferma
- [ ] Toast success "Import completato"
- [ ] Topic e variabili popolati dall'import
- [ ] Invia messaggio del tipo "di cosa abbiamo parlato prima?" → il Cat
      cita contenuti della conversazione precedente

### Mismatch embedder

- [ ] Modifica il file esportato: cambia un carattere nell'hex del
      `embedder.fingerprint`
- [ ] Import del file modificato → toast error persistente con entrambi
      i fingerprint visibili
- [ ] Click "×" del toast → chiuso manualmente

### Reset

- [ ] Click "Reset" → conferma → toast info, messaggi chat svaniscono
- [ ] Prossimo messaggio: il Cat non ricorda conversazione precedente

---

## 6. Purge su chiusura tab

- [ ] `docker compose exec cat ls /app/cat/data/sessions/` → vedi il file `<sid>.json`
- [ ] Chiudi la tab
- [ ] Aspetta 2 secondi, rilancia il comando: il file è sparito
- [ ] Nel log `cat`: `POST /public/api/session/s-.../purge` con `200 OK`

---

## 7. Log applicativi (tappa 8)

- [ ] Pagina `/logs`: ogni bootstrap/turno/purge appare come riga
- [ ] Click su una riga → dettaglio si espande, mostra compiled_prompt
- [ ] `curl http://localhost:1303/public/api/logs | python3 -m json.tool`
      → i payload NON contengono `session_id`, `compiled_prompt`, `event`
- [ ] `curl http://localhost:1303/public/api/logs/YYYY-MM-DD-NNNN | python3 -m json.tool`
      → contiene `compiled_prompt` ma NON `session_id` né `event`
- [ ] Filtro data nella pagina log → risultati filtrati
- [ ] Filtro topic → risultati filtrati
- [ ] Paginazione visibile se > 50 record

### Restart test del counter

- [ ] `docker compose restart cat`
- [ ] Fai una nuova chat (genera nuovo log)
- [ ] `docker compose exec cat cat /app/cat/data/logs/$(date -u +%Y-%m-%d).jsonl | tail -3 | python3 -c "import json,sys
[print(json.loads(l)['log_id']) for l in sys.stdin]"`
- [ ] I `log_id` sono consecutivi, nessun duplicato

---

## 8. TTL e cleanup task

### Verifica avvio task

- [ ] `docker compose logs cat | grep cleanup` → `[cleanup] task avviato: TTL=Nh, intervallo=Nmin`

### Test TTL rapido (opzionale, impatta altre sessioni!)

- [ ] In `.env`: `PLUGIN_SESSION_TTL_HOURS=1`, `PLUGIN_CLEANUP_INTERVAL_MIN=5`
- [ ] `docker compose up -d cat`
- [ ] Attendi 5 minuti
- [ ] Log: `[cleanup] purge di N sessioni scadute`
- [ ] Ripristina valori originali di `.env` e riavvia

---

## 9. Pipeline documentale (tappa 9)

- [ ] `pip install requests pyyaml` (se non installato)
- [ ] Metti un file `.md` di test in `data/raw/`
- [ ] `python3 scripts/preprocess_docs.py` → `processed=1`, file creato in `data/processed/`
- [ ] `python3 scripts/preprocess_docs.py` di nuovo → `skipped=1` (up-to-date)
- [ ] `python3 scripts/ingest_processed_docs.py --dry-run` → `WOULD UPLOAD`
- [ ] `python3 scripts/ingest_processed_docs.py` → `UPLOADED`
- [ ] Rilanciare: `SKIP (già ingerito, hash invariato)`
- [ ] Nella chat, il Cat risponde citando il contenuto del documento

---

## 10. Ispezioni admin

- [ ] Admin Cat → pagina Memory → collection "declarative" popolata con
      N punti (= chunks del documento ingerito)
- [ ] Admin Cat → pagina Memory → collection "episodic" ha punti con
      metadata `source: s-...` (un source per sessione)
- [ ] Admin Cat → pagina Plugins → `Custom Session Plugin` ✅ attivo
- [ ] Admin Cat → `/docs` → endpoint sotto "Custom Session Plugin" tag
      documentati con request/response schema

---

## 11. Responsive e accessibilità rapida

- [ ] DevTools → responsive mode 375x667 (iPhone SE): layout a colonna
      singola, niente overflow orizzontale
- [ ] Tab navigation da tastiera: tutti i controlli raggiungibili
- [ ] Toast: chiudibili da tastiera (Tab al "×" + Enter)

---

## Problemi noti / non-obiettivi in v1

- La riconnessione WebSocket non preserva il messaggio a metà streaming:
  se il Cat si ferma mentre sta generando, il messaggio resta a metà
  (tagliato). L'utente può semplicemente rimandare la domanda.
- Il TTL scansiona solo il filesystem: se qualcuno cancella a mano un
  file sessione ma non i punti Qdrant, orphans restano in Qdrant fino
  a un reset manuale o purge esplicito.
- Non c'è autenticazione sulla chat (non `/admin`). Per ambienti non
  fidati, usare un reverse proxy esterno con auth.
