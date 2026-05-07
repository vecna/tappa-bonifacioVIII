/**
 * =============================================================================
 * file: ui.js
 * =============================================================================
 *
 * Scopo:
 *   Rendering della pagina chat in funzione dello stato corrente.
 *   Binding degli event listener dell'UI ai corrispondenti handler.
 *
 *   Il pattern è: DOM "scheletro" fisso in index.html, ui.js ne popola
 *   il contenuto dinamico senza ricreare la struttura. Questo evita
 *   reflow inutili e mantiene stabili gli event listener dei pannelli
 *   che non cambiano.
 *
 * Fase:
 *   Caricata al bootstrap da app.js. Vive per tutta la durata della pagina.
 *
 * Pattern di reattività:
 *   - init(store): binda i listener DOM una volta sola e registra un
 *     subscriber allo store.
 *   - Ad ogni update dello store, render(state) chiama i render di
 *     pannello che effettivamente dipendono da quella parte di stato.
 *   - I render di pannello sono idempotenti: chiamarli due volte con
 *     lo stesso stato produce lo stesso DOM.
 *
 * Funzionalità cablate in tappa 3:
 *   - Rendering del session_id nel footer
 *   - Rendering del pannello errori YAML (vuoto = nascosto)
 *   - Rendering placeholder di dropdown, variabili, prompt, episodica, chat
 *   - Toggle della classe .phase-preflight / .phase-active sul body per
 *     permettere al CSS di gestire la visibilità tra le due fasi
 *   - Stub dei listener su "Invia messaggio" (console log, niente chat)
 *   - Handler su "Ricomincia" (reload pagina)
 *
 * Funzionalità rinviate:
 *   - Caricamento topic da YAML (tappa 4)
 *   - Compilazione prompt con Nunjucks (tappa 4)
 *   - Invio messaggi via WebSocket (tappa 5)
 *   - Import/export/reset episodica (tappa 7)
 *   - Pagina log (tappa 8, file JS separato)
 *
 * Vedi anche:
 *   state.js       (store)
 *   app.js         (bootstrap)
 *   index.html     (DOM scheletro)
 *
 * =============================================================================
 */


// -----------------------------------------------------------------------------
// UTILITÀ DOM
// -----------------------------------------------------------------------------

/**
 * Shortcut per document.querySelector.
 * Input:  sel (string) - selettore CSS
 * Output: Element | null
 */
const $ = (sel) => document.querySelector(sel);

/**
 * Imposta il testo di un elemento, gestendo elementi assenti senza errori.
 * Utile perché più sintetico di document.querySelector(...).textContent = ...
 *
 * Input:  sel (string), text (string)
 * Output: nessuno
 * Side effects: modifica il DOM se l'elemento esiste.
 */
const setText = (sel, text) => {
  const el = $(sel);
  if (el) el.textContent = text;
};

/**
 * Toggles una classe CSS sul body in base a una condizione.
 * Usato per gestire phase-preflight / phase-active.
 */
const setBodyClass = (className, on) => {
  document.body.classList.toggle(className, !!on);
};


// -----------------------------------------------------------------------------
// RENDER DI PANNELLO
// -----------------------------------------------------------------------------
// Ogni funzione renderX(state) popola il suo pannello a partire dallo stato.
// Sono idempotenti: pronte a essere chiamate ad ogni update dello store.
// -----------------------------------------------------------------------------

/**
 * Aggiorna le classi del body in base alla fase corrente.
 * Il CSS usa queste classi per mostrare/nascondere controlli tra
 * preflight e active (vedi assets/css/app.css).
 */
function renderPhase(state) {
  setBodyClass('phase-preflight', state.phase === 'preflight');
  setBodyClass('phase-active', state.phase === 'active');
}

/**
 * Footer: mostra il session_id corrente (informativo, utente avanzato).
 */
function renderFooter(state) {
  setText('#session-id', state.sessionId);
}

/**
 * Pannello errori YAML.
 * Visibile solo se state.yamlErrors contiene elementi. Ogni errore è
 * mostrato come item di lista con lo slug e la causa dello scarto.
 * Non bloccante: l'utente può continuare con i topic validi.
 *
 * Fase: tipicamente preflight (i topic vengono caricati una volta sola).
 * Input:  state (lettura di state.yamlErrors)
 * Side effects: popola #yaml-errors-list, mostra/nasconde #yaml-errors.
 */
function renderYamlErrors(state) {
  const panel = $('#yaml-errors');
  const list = $('#yaml-errors-list');
  if (!panel || !list) return;

  if (state.yamlErrors.length === 0) {
    panel.hidden = true;
    list.replaceChildren();
    return;
  }

  panel.hidden = false;
  const items = state.yamlErrors.map((err) => {
    const li = document.createElement('li');
    const slug = document.createElement('code');
    slug.textContent = err.slug || '(unknown)';
    li.appendChild(slug);
    li.append(' — ' + (err.reason || 'errore non specificato'));
    return li;
  });
  list.replaceChildren(...items);
}

/**
 * Dropdown di selezione topic.
 * In tappa 3: mostra sempre "(in arrivo tappa 4)" come unica opzione
 * disabilitata. In tappa 4 sarà popolato da topic-loader.js con i topic
 * validi caricati dai YAML.
 */
function renderTopicSelector(state) {
  const select = $('#topic-select');
  if (!select) return;

  // Tappa 3: scheletro puro. Nessuna opzione oltre al placeholder.
  // Appena topic-loader.js popolerà state.topicsList, renderTopicSelector
  // userà quello per creare <option>.
  // Al momento ci accontentiamo di mostrare che l'elemento risponde.
  if (!state.selectedTopic) {
    // placeholder: nulla da fare (l'opzione vuota è nell'HTML statico)
  }
}

/**
 * Descrizione testuale del topic selezionato.
 * In tappa 3: placeholder se selectedTopic è null.
 */
function renderTopicDescription(state) {
  const desc = $('#topic-description');
  if (!desc) return;

  if (!state.topicData) {
    desc.textContent = 'Seleziona un argomento per vederne la descrizione.';
    desc.classList.add('placeholder');
    return;
  }

  desc.textContent = state.topicData.description || '';
  desc.classList.remove('placeholder');
}

/**
 * Form delle variabili.
 * In tappa 3: lista vuota con nota.
 * In tappa 4: un input testuale per ogni variable del topic.
 */
function renderVariables(state) {
  const container = $('#variables-form');
  if (!container) return;

  if (!state.topicData || !state.topicData.variables || state.topicData.variables.length === 0) {
    container.innerHTML = '<p class="placeholder">Nessuna variabile (seleziona prima un argomento).</p>';
    return;
  }

  // Tappa 4 implementerà questo.
  container.innerHTML = '<p class="placeholder">Rendering variabili: tappa 4.</p>';
}

/**
 * Pannello del prompt compilato.
 * Due viste alternabili:
 *   - preview (<pre>): prompt con <mark> intorno ai valori utente (highlight)
 *   - editor (<textarea>): plain text, editing diretto del prompt
 *
 * In tappa 3: placeholder in entrambe.
 */
function renderPrompt(state) {
  const preview = $('#prompt-preview');
  const editor = $('#prompt-editor');
  if (!preview || !editor) return;

  if (!state.compiledPrompt) {
    preview.innerHTML = '<em class="placeholder">Il prompt compilato apparirà qui dopo aver scelto un argomento e inserito le variabili (tappa 4).</em>';
    editor.value = '';
    return;
  }

  // Tappa 4: preview verrà popolata con HTML contenente <mark data-var="...">.
  // Qui teniamo il testo puro.
  preview.textContent = state.compiledPrompt;
  editor.value = state.compiledPrompt;
}

/**
 * Pannello memoria episodica.
 * Mostra stato sintetico e bottoni Export/Import/Reset (non cablati in tappa 3).
 */
function renderEpisodicStatus(state) {
  const { state: st, itemCount, estimatedBytes, updatedAt } = state.episodicStatus;

  setText('#episodic-state', st);
  setText('#episodic-count', itemCount == null ? '—' : String(itemCount));
  setText('#episodic-bytes', estimatedBytes == null ? '—' : formatBytes(estimatedBytes));
  setText('#episodic-updated', updatedAt || '—');
}

/**
 * Lista messaggi chat.
 * In tappa 3: vuota. Tappa 5 la popola con i messaggi scambiati via WebSocket.
 */
function renderChatMessages(state) {
  const list = $('#chat-messages');
  if (!list) return;

  if (state.chatMessages.length === 0) {
    list.innerHTML = '<p class="placeholder">La conversazione apparirà qui dopo il primo invio (tappa 5).</p>';
    return;
  }

  // Tappa 5 implementerà questo.
  list.innerHTML = '<p class="placeholder">Rendering chat: tappa 5.</p>';
}

/**
 * Indicatore di connessione WebSocket. Pallino verde/rosso nel footer.
 */
function renderWsIndicator(state) {
  const dot = $('#ws-indicator');
  if (!dot) return;
  dot.classList.toggle('connected', state.websocketConnected);
  dot.title = state.websocketConnected ? 'WebSocket connesso' : 'WebSocket non connesso';
}


// -----------------------------------------------------------------------------
// RENDER ROOT
// -----------------------------------------------------------------------------

/**
 * Entry point del rendering. Chiama tutte le render parziali.
 * Chiamata dal subscriber dello store dopo ogni update, e una volta
 * al bootstrap per popolare la pagina dal primo stato.
 */
function render(state) {
  renderPhase(state);
  renderFooter(state);
  renderYamlErrors(state);
  renderTopicSelector(state);
  renderTopicDescription(state);
  renderVariables(state);
  renderPrompt(state);
  renderEpisodicStatus(state);
  renderChatMessages(state);
  renderWsIndicator(state);
}


// -----------------------------------------------------------------------------
// EVENT BINDING
// -----------------------------------------------------------------------------

/**
 * Registra gli event listener dell'UI. Chiamata UNA SOLA VOLTA al bootstrap.
 * I listener consultano/modificano lo stato tramite store passato.
 *
 * Tappa 3 cabla:
 *   - pulsante "Ricomincia" → window.location.reload()
 *   - input chat + pulsante Invia → stub che scrive in console
 *   - textarea prompt → stub (marcherebbe promptEdited=true in tappa 4)
 *
 * Tappe successive aggiungeranno listener per:
 *   - dropdown topic     (tappa 4)
 *   - input variabili    (tappa 4)
 *   - import/export      (tappa 7)
 */
function bindEvents(store) {
  // Pulsante "Ricomincia sessione"
  const resetBtn = $('#reset-session-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      // Pattern intenzionale: ricarica la pagina.
      // Questo distrugge la sessione corrente (per design, TAPPA1 § 3.2).
      // Un eventuale session_id backend viene purgato dal listener
      // beforeunload registrato in app.js.
      if (confirm('Ricominciare perderà la conversazione in corso. Confermi?')) {
        window.location.reload();
      }
    });
  }

  // Invio messaggio chat — stub in tappa 3
  const chatForm = $('#chat-form');
  const chatInput = $('#chat-input');
  if (chatForm && chatInput) {
    chatForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const text = chatInput.value.trim();
      if (!text) return;
      console.log('[tappa 3 stub] invio messaggio:', text);
      console.log('[tappa 3 stub] WebSocket non ancora collegato. Implementazione alla tappa 5.');
      chatInput.value = '';
    });
  }

  // Prompt editor — stub in tappa 3
  const promptEditor = $('#prompt-editor');
  if (promptEditor) {
    promptEditor.addEventListener('input', () => {
      // In tappa 4 qui andrà:
      //   store.update({ compiledPrompt: promptEditor.value, promptEdited: true });
    });
  }
}


// -----------------------------------------------------------------------------
// HELPERS
// -----------------------------------------------------------------------------

/**
 * Formatta byte in stringa human-readable.
 * Input:  n (number)
 * Output: string (es. "1.2 KB", "340 B")
 */
function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}


// -----------------------------------------------------------------------------
// INITIALIZATION (API pubblica del modulo)
// -----------------------------------------------------------------------------

/**
 * Inizializza la UI.
 * Chiamata da app.js dopo aver creato lo store.
 *
 * Fase: bootstrap (una volta).
 *
 * Input:  store - oggetto creato da createStore() in state.js
 * Output: nessuno
 *
 * Side effects:
 *   - registra event listener sul DOM
 *   - registra subscriber sullo store
 *   - esegue un primo render con lo stato iniziale
 */
export function initUI(store) {
  bindEvents(store);
  store.subscribe(render);
  render(store.getState());
}
