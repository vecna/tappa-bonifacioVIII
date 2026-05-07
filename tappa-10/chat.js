/**
 * =============================================================================
 * file: chat.js
 * =============================================================================
 *
 * Scopo:
 *   Gestisce il ciclo di vita della chat verso Cheshire Cat:
 *     1. Bootstrap backend via POST /public/api/session/<sid>/bootstrap
 *     2. Apertura WebSocket su /ws/<sid>
 *     3. Invio messaggi utente (JSON {"text": "..."})
 *     4. Ricezione risposte con supporto streaming dei token
 *     5. Aggiornamento stato (websocketConnected, chatMessages, phase)
 *     6. Riconnessione automatica su close anomalo (tappa 10)
 *
 * Fase:
 *   - Modulo importato al bootstrap dell'app, ma la connessione WS
 *     viene aperta SOLO al primo invio dell'utente (quando la fase
 *     passa da 'preflight' ad 'active').
 *
 * Invocato da:
 *   ui.js chiama sendChatMessage() sul submit del form chat.
 *
 * I/O di rete:
 *   - POST HTTP /public/api/session/<sid>/bootstrap  (una volta)
 *   - WebSocket /ws/<sid>                            (permanente finché pagina aperta)
 *
 * Protocollo CCat v1 sul WebSocket (verificato su docs):
 *   Client → server:
 *     { "text": "messaggio utente" }
 *   Server → client, un JSON per frame:
 *     { "type": "chat_token", "content": "Ci" }        ← streaming
 *     { "type": "chat_token", "content": "ao" }
 *     { "type": "chat", "content": "Ciao! Come stai?", "why": {...} }   ← messaggio finale
 *     { "type": "notification", "content": "..." }     ← altre notifiche (es. upload)
 *
 * Tolleranza d'errore:
 *   - Se il plugin non ha ancora registrato /bootstrap (tappa 6 non fatta),
 *     risponde 404. Loggiamo warning e procediamo: il WS nativo del Cat
 *     funziona comunque, solo il prompt custom non verrà applicato.
 *     Alla tappa 6 questo percorso diventa pieno.
 *   - Se il WS cade dopo essere stato connesso: in tappa 10 facciamo
 *     auto-retry limitato con backoff esponenziale. Dopo MAX_RETRIES
 *     diamo il riuso all'utente via toast e mostriamo il pallino rosso.
 *
 * Vedi anche:
 *   TAPPA1 § 3 (ciclo di vita sessione)
 *   TAPPA1 § 5.1 (contratto bootstrap)
 *   TAPPA1 § 6 (contratto WebSocket)
 * =============================================================================
 */

import { toast } from './toast.js';


// -----------------------------------------------------------------------------
// STATO INTERNO DEL MODULO
// -----------------------------------------------------------------------------
//
// Manteniamo una singola istanza WebSocket per pagina (singleton).
// Non usa lo store perché non è "UI state": è una risorsa con ciclo di
// vita proprio, che la UI osserva via websocketConnected e chatMessages.
// -----------------------------------------------------------------------------

/** @type {WebSocket|null} */
let ws = null;

/**
 * Reference allo store. Impostato da initChat() al bootstrap.
 * Gli handler del WS sono registrati prima che ci sia un submit, quindi
 * devono poter accedere allo store senza riceverlo come parametro ogni
 * volta. Pattern module-scoped deliberato.
 */
let _store = null;

/**
 * Id del messaggio assistant "in corso di streaming" (se presente).
 * Quando arriva un chat_token per primo creiamo un nuovo messaggio
 * assistant in stato "streaming"; i token successivi vi si appendono;
 * il messaggio "chat" finale lo chiude.
 */
let _streamingMessageId = null;

// -----------------------------------------------------------------------------
// RICONNESSIONE (tappa 10)
// -----------------------------------------------------------------------------
//
// Politica:
//   - Tentativi automatici solo se il WS si chiude INASPETTATAMENTE
//     (dopo essere stato aperto con successo), e se la sessione è in
//     fase 'active' (l'utente sta attivamente chattando).
//   - Backoff esponenziale: 1s, 2s, 4s, 8s, 16s, poi STOP.
//   - Massimo 5 tentativi. Poi toast persistente all'utente che
//     suggerisce un reload della pagina.
//   - Reset del contatore su close "pulito" (es. user chiude la tab)
//     o su reconnect riuscito.
//
// Perché 5 tentativi: copre scenari comuni (restart container Cat,
// rete intermittente breve) senza spammare richieste per problemi
// persistenti (Cat spento del tutto).
// -----------------------------------------------------------------------------

const RECONNECT_MAX_ATTEMPTS = 5;
let _reconnectAttempts = 0;
let _reconnectTimer = null;
/**
 * True se il close del WS è stato chiesto esplicitamente (es. pagehide).
 * In quel caso NON tentiamo riconnessione.
 */
let _wsClosedByUs = false;


// -----------------------------------------------------------------------------
// UTILITY
// -----------------------------------------------------------------------------

/**
 * Genera un id messaggio univoco per uso interno al rendering chat.
 * Non è un id persistente, non va nel backend. Serve solo per
 * targettizzare un messaggio in corso di streaming dentro lo store.
 */
function makeMessageId() {
  return 'm-' + Date.now() + '-' + Math.floor(Math.random() * 1000000);
}

/**
 * Aggiunge un messaggio alla cronologia chat nello stato.
 *
 * Input:
 *   role:  'user' | 'assistant'
 *   text:  contenuto del messaggio
 *   opts:  { streaming?: boolean, id?: string }
 * Output:
 *   id del messaggio creato (utile per update successivi)
 * Side effects:
 *   store.update con nuovo array chatMessages.
 */
function appendMessage(role, text, opts = {}) {
  const id = opts.id || makeMessageId();
  const msg = {
    id,
    role,
    text,
    timestamp: new Date().toISOString(),
    streaming: !!opts.streaming,
  };
  const state = _store.getState();
  _store.update({ chatMessages: [...state.chatMessages, msg] });
  return id;
}

/**
 * Aggiorna un messaggio esistente nella cronologia (identificato da id).
 * Usato durante lo streaming per appendere token, e per chiudere lo
 * streaming marcandolo come completo.
 *
 * Input:
 *   id:       string del messaggio da aggiornare
 *   patch:    oggetto con campi da sovrascrivere (es. {text: '...', streaming: false})
 * Side effects:
 *   store.update con nuovo array chatMessages (immutabile).
 */
function updateMessage(id, patch) {
  const state = _store.getState();
  const newMessages = state.chatMessages.map(m =>
    m.id === id ? { ...m, ...patch } : m
  );
  _store.update({ chatMessages: newMessages });
}


// -----------------------------------------------------------------------------
// BOOTSTRAP BACKEND
// -----------------------------------------------------------------------------

/**
 * Chiama POST /public/api/session/<sid>/bootstrap per registrare
 * il contesto di sessione nel plugin CCat custom.
 *
 * Fase: chiamata una volta al primo invio (transizione preflight→active).
 *
 * Input: nessuno (legge da _store).
 * Output: Promise<{ok: boolean, status: number, reason?: string}>
 *         ok:true se 201. Diversamente ok:false e reason leggibile.
 * Side effects: una richiesta HTTP.
 *
 * Tollera il caso "plugin non presente" (404): ritorna ok:false ma il
 * chiamante può procedere comunque col WS. Alla tappa 6, quando il
 * plugin espone l'endpoint, 201 sarà il path normale.
 */
async function bootstrapBackend() {
  const state = _store.getState();
  const url = `/public/api/session/${encodeURIComponent(state.sessionId)}/bootstrap`;
  const body = {
    topic_slug: state.selectedTopic,
    variables: state.variables,
    compiled_prompt: state.compiledPrompt,
    prompt_edited: state.promptEdited,
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 201) {
      return { ok: true, status: 201 };
    }
    // 404: plugin non ha ancora l'endpoint (scenario "tappa 5 solo").
    // 409: sessione già bootstrappata (non dovrebbe capitare, session_id
    //      è generato fresh in browser).
    // altri: errori inattesi.
    let reason = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j.message) reason += ` — ${j.message}`;
    } catch (_) { /* body non-JSON, amen */ }
    return { ok: false, status: res.status, reason };
  } catch (err) {
    return { ok: false, status: 0, reason: String(err) };
  }
}


// -----------------------------------------------------------------------------
// WEBSOCKET
// -----------------------------------------------------------------------------

/**
 * Apre il WebSocket verso /ws/<sid> e registra tutti gli handler.
 *
 * Input: nessuno (legge session_id da _store).
 * Output: Promise<boolean> — true se il WS è arrivato in open entro
 *         un timeout ragionevole, false altrimenti.
 *
 * Side effects:
 *   - crea this.ws
 *   - aggiorna state.websocketConnected
 *   - registra onmessage/onerror/onclose handler
 *
 * L'URL è costruito con:
 *   location.protocol === 'https:' ? 'wss:' : 'ws:'
 *   location.host  (include porta, cioè la nostra PUBLIC_PORT)
 * così funziona sia in dev (http://localhost:1303) che in eventuale
 * deploy HTTPS futuro senza cambiare codice.
 */
function openWebSocket() {
  return new Promise((resolve) => {
    const state = _store.getState();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws/${encodeURIComponent(state.sessionId)}`;

    try {
      ws = new WebSocket(url);
    } catch (err) {
      console.error('[chat] WebSocket construction failed:', err);
      resolve(false);
      return;
    }

    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.warn('[chat] WebSocket open timeout');
        resolve(false);
      }
    }, 10000);

    ws.addEventListener('open', () => {
      clearTimeout(timeout);
      console.log('[chat] WebSocket connesso');
      _store.update({ websocketConnected: true });
      // Reset contatore riconnessione: siamo tornati operativi.
      // Se questa open è seguita a un retry, l'utente merita conferma.
      if (_reconnectAttempts > 0) {
        toast.success('Connessione ristabilita.');
        _reconnectAttempts = 0;
      }
      if (!resolved) { resolved = true; resolve(true); }
    });

    ws.addEventListener('message', onWsMessage);

    ws.addEventListener('error', (ev) => {
      console.error('[chat] WebSocket errore:', ev);
      // `error` è sempre seguito da `close`, non duplichiamo la gestione qui.
    });

    ws.addEventListener('close', (ev) => {
      console.warn(`[chat] WebSocket chiuso (code=${ev.code}, reason="${ev.reason}")`);
      _store.update({ websocketConnected: false });
      // Se stavamo streammando una risposta: chiudiamo il messaggio come
      // completo (il testo è quello accumulato finora). Altrimenti resta
      // appeso con l'indicatore di streaming.
      if (_streamingMessageId) {
        updateMessage(_streamingMessageId, { streaming: false });
        _streamingMessageId = null;
      }
      ws = null;
      if (!resolved) { resolved = true; resolve(false); }

      // Decide se tentare riconnessione.
      // NO se:
      //   - chiusura esplicita da parte nostra (pagehide / purge)
      //   - sessione non è in 'active' (l'utente non sta chattando)
      // SI se:
      //   - close anomalo in active → tentiamo retry con backoff
      if (_wsClosedByUs) {
        _wsClosedByUs = false;
        return;
      }
      const phase = _store.getState().phase;
      if (phase === 'active') {
        scheduleReconnect();
      }
    });
  });
}

// -----------------------------------------------------------------------------
// RICONNESSIONE: scheduling con backoff
// -----------------------------------------------------------------------------

/**
 * Pianifica un tentativo di riconnessione del WebSocket.
 *
 * Chiamato dal close handler quando è appropriato (vedi logica lì).
 *
 * Backoff:
 *   attempt 1 → 1s
 *   attempt 2 → 2s
 *   attempt 3 → 4s
 *   attempt 4 → 8s
 *   attempt 5 → 16s
 *   attempt 6+ → STOP, toast persistente all'utente.
 *
 * Idempotenza:
 *   Se c'è già un timer pendente, non ne schedula un secondo.
 */
function scheduleReconnect() {
  // Già pianificato? No-op.
  if (_reconnectTimer) return;

  // Troppi tentativi? Diamo up e chiediamo all'utente di fare reload.
  if (_reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
    toast.error(
      'Connessione al server persa e non ripristinabile.\n' +
      'Controlla la connessione di rete, poi ricarica la pagina.',
      { duration: 0 }  // persistente: l'utente deve agire
    );
    return;
  }

  _reconnectAttempts += 1;
  const delayMs = Math.min(1000 * Math.pow(2, _reconnectAttempts - 1), 16000);

  // Feedback utente sul primo tentativo. Dopo il primo lo facciamo
  // "silenzioso" nella UI (pallino rosso basta) per non spammare toast.
  if (_reconnectAttempts === 1) {
    toast.warning(
      `Connessione persa. Riprovo tra ${Math.round(delayMs / 1000)}s…`,
      { duration: delayMs }
    );
  }

  console.log(
    `[chat] schedule reconnect tentativo ${_reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS} tra ${delayMs}ms`
  );

  _reconnectTimer = setTimeout(async () => {
    _reconnectTimer = null;
    // Prima di tentare la open, verifica che nel frattempo lo stato non
    // sia cambiato (es. chiusura pulita dall'utente).
    if (_wsClosedByUs) {
      _wsClosedByUs = false;
      _reconnectAttempts = 0;
      return;
    }
    console.log(`[chat] reconnect tentativo ${_reconnectAttempts}`);
    const opened = await openWebSocket();
    // Se `open` fallisce, il close handler pianifica automaticamente
    // il prossimo tentativo (o si arrende dopo MAX). Quindi qui non
    // serve fare nulla su !opened.
    if (!opened) {
      console.warn(`[chat] reconnect tentativo ${_reconnectAttempts} fallito`);
    }
  }, delayMs);
}


/**
 * Chiude il WS in modo pulito, segnalando che la chiusura è volontaria
 * (niente reconnect automatico).
 *
 * Fase: chiamato da app.js su pagehide/beforeunload per evitare
 * che il close handler tenti di riconnettere mentre la tab si sta
 * chiudendo.
 */
export function closeWebSocketCleanly() {
  _wsClosedByUs = true;
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  _reconnectAttempts = 0;
}


/**
 * Gestisce un frame in ingresso dal WS.
 *                    altrimenti diventa un nuovo messaggio completo.
 *                    Il `content` finale è quello autorevole: lo usiamo.
 *   - notification:  info collaterali (upload finiti, ecc.). Log e basta.
 *
 * Frame ignoti: log warn e ignora (il protocollo CCat può evolvere,
 * meglio tollerare che crashare).
 */
function onWsMessage(ev) {
  let data;
  try {
    data = JSON.parse(ev.data);
  } catch (err) {
    console.warn('[chat] frame WS non-JSON ignorato:', ev.data);
    return;
  }

  const type = data.type;
  const content = data.content ?? '';

  if (type === 'chat_token') {
    // Primo token: crea il messaggio streaming.
    if (!_streamingMessageId) {
      _streamingMessageId = appendMessage('assistant', content, { streaming: true });
    } else {
      // Token successivo: appendi al testo esistente.
      const state = _store.getState();
      const cur = state.chatMessages.find(m => m.id === _streamingMessageId);
      if (cur) updateMessage(_streamingMessageId, { text: cur.text + content });
    }
    return;
  }

  if (type === 'chat') {
    // Messaggio completo: il `content` è la versione finale autoritativa.
    if (_streamingMessageId) {
      // Chiudi lo streaming con il testo finale.
      updateMessage(_streamingMessageId, { text: content, streaming: false });
      _streamingMessageId = null;
    } else {
      // Nessun token di streaming prima: appendi come messaggio completo.
      appendMessage('assistant', content, { streaming: false });
    }
    return;
  }

  if (type === 'notification') {
    console.log('[chat] notifica:', content);
    return;
  }

  console.warn('[chat] frame WS con type sconosciuto:', data);
}


// -----------------------------------------------------------------------------
// API PUBBLICA
// -----------------------------------------------------------------------------

/**
 * Inizializza il modulo. Chiamato una volta al bootstrap da app.js.
 *
 * Input: store
 * Side effects: salva reference allo store. NON apre il WebSocket qui:
 * l'apertura è lazy, al primo invio.
 */
export function initChat(store) {
  _store = store;
}


/**
 * Invia un messaggio utente.
 *
 * Fase:
 *   - Prima invocazione: esegue bootstrap backend (tappa 6 — oggi
 *     loggato come warning se fallisce), apre WS, passa a active.
 *   - Invocazioni successive: invia solo il messaggio.
 *
 * Input:
 *   text: string — il messaggio dell'utente, già trimmato dalla UI.
 * Output:
 *   Promise<{ok: boolean, reason?: string}>
 *
 * Side effects:
 *   - prima volta: POST bootstrap, apre WS, store.update phase='active'
 *   - sempre:      appende il messaggio utente allo store e lo manda al WS
 */
export async function sendChatMessage(text) {
  if (!_store) {
    return { ok: false, reason: 'chat non inizializzata' };
  }

  const state = _store.getState();

  // Guardia sanitaria: deve esserci un topic e un prompt compilato non vuoto.
  if (!state.topicData || !state.compiledPrompt.trim()) {
    return { ok: false, reason: 'seleziona un argomento e controlla il prompt prima di inviare' };
  }

  // -------------------------------------------------------------------------
  // Primo invio: bootstrap + WS + phase transition
  // -------------------------------------------------------------------------
  if (state.phase === 'preflight') {
    // 1. bootstrap backend (tollerante a 404 finché tappa 6 non è fatta)
    const bs = await bootstrapBackend();
    if (!bs.ok) {
      if (bs.status === 404) {
        console.warn(
          '[chat] /bootstrap non disponibile (plugin non ancora caricato?). ' +
          'Procedo col WS vanilla — il prompt custom NON sarà applicato. ' +
          'Questo è atteso finché la tappa 6 non è completata.'
        );
      } else {
        // Altro errore: fallisci l'invio e segnala all'utente.
        return { ok: false, reason: `bootstrap fallito: ${bs.reason}` };
      }
    }

    // 2. apri WebSocket
    const opened = await openWebSocket();
    if (!opened) {
      return { ok: false, reason: 'impossibile aprire il WebSocket' };
    }

    // 3. entra in fase active (CSS nasconde/disabilita controlli preflight)
    _store.update({ phase: 'active' });
  }

  // -------------------------------------------------------------------------
  // Invio del messaggio
  // -------------------------------------------------------------------------
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return { ok: false, reason: 'WebSocket non connesso' };
  }

  // Append locale: il messaggio utente appare subito nella UI,
  // indipendentemente da quando il backend risponde.
  appendMessage('user', text);

  try {
    ws.send(JSON.stringify({ text }));
  } catch (err) {
    return { ok: false, reason: `invio fallito: ${err}` };
  }

  return { ok: true };
}
