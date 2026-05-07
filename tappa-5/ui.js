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


// Importazioni per la logica di tappa 4-5.
import { compilePrompt } from './prompt-builder.js';
import { sendChatMessage } from './chat.js';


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
 *
 * Inoltre imposta effettivamente disabled=true sui controlli che
 * devono essere inaccessibili in active (TAPPA1 § 5, punto 15).
 * Il solo CSS (opacity + pointer-events:none) è insufficiente:
 * non blocca focus via tastiera né submit programmatico.
 */
function renderPhase(state) {
  const isPreflight = state.phase === 'preflight';
  const isActive = state.phase === 'active';
  setBodyClass('phase-preflight', isPreflight);
  setBodyClass('phase-active', isActive);

  // Disable hard dei controlli preflight quando siamo in active.
  const lockSelectors = [
    '#topic-select',
    '#prompt-editor',
    '#prompt-recompile-btn',
  ];
  for (const sel of lockSelectors) {
    const el = $(sel);
    if (el) el.disabled = isActive;
  }
  // Input variabili: event delegation, li pesco con querySelectorAll.
  const varInputs = document.querySelectorAll('#variables-form [data-var]');
  for (const inp of varInputs) inp.disabled = isActive;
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
 * Popola il <select> con un'opzione per ogni topic in state.topics.
 *
 * Ottimizzazione: ricostruisce le <option> solo se la lista è cambiata
 * rispetto all'ultimo render. Altrimenti aggiorna solo .value se necessario.
 * Questo evita di resettare la selezione dell'utente durante i render
 * causati da cambi ad altre parti di stato.
 */
let _lastRenderedTopicsFingerprint = null;
function renderTopicSelector(state) {
  const select = $('#topic-select');
  if (!select) return;

  // Fingerprint leggera della lista (ordine + slug) per rilevare cambi.
  const fp = state.topics.map(t => t.slug).join('|');

  if (fp !== _lastRenderedTopicsFingerprint) {
    // Ricostruzione completa. Mantengo la <option> vuota come placeholder.
    const frag = document.createDocumentFragment();

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = state.topics.length === 0
      ? '— Nessun argomento disponibile —'
      : '— Seleziona —';
    frag.appendChild(placeholder);

    for (const topic of state.topics) {
      const opt = document.createElement('option');
      opt.value = topic.slug;
      opt.textContent = topic.name;
      frag.appendChild(opt);
    }

    select.replaceChildren(frag);
    _lastRenderedTopicsFingerprint = fp;
  }

  // Allinea il value del select con state.selectedTopic.
  // Se non è già uguale: l'utente vedrebbe la sua selezione "scattare" al cambio di stato.
  if (select.value !== (state.selectedTopic ?? '')) {
    select.value = state.selectedTopic ?? '';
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
 * Form delle variabili del topic selezionato.
 *
 * Ottimizzazione: ricostruisce i campi solo quando cambia il topic.
 * Se il topic è lo stesso ma il valore di una variabile è cambiato
 * (es. dopo un cambio di default), aggiorna solo .value dell'input
 * corrispondente. Non ricostruire durante digitazione è ESSENZIALE:
 * altrimenti il cursor dell'utente salterebbe ad ogni input.
 */
let _lastRenderedVariablesSlug = null;
function renderVariables(state) {
  const container = $('#variables-form');
  if (!container) return;

  const slug = state.selectedTopic || '';

  if (!state.topicData || !Array.isArray(state.topicData.variables) || state.topicData.variables.length === 0) {
    if (_lastRenderedVariablesSlug !== slug) {
      container.innerHTML = state.topicData
        ? '<p class="placeholder">Questo argomento non ha variabili configurabili.</p>'
        : '<p class="placeholder">Nessuna variabile (seleziona prima un argomento).</p>';
      _lastRenderedVariablesSlug = slug;
    }
    return;
  }

  // Se il topic è cambiato, ricostruiamo tutti gli input da zero.
  if (_lastRenderedVariablesSlug !== slug) {
    const frag = document.createDocumentFragment();

    for (const v of state.topicData.variables) {
      // Wrapper per ogni variabile: <div><label><input></div>
      const row = document.createElement('div');
      row.className = 'var-row';

      const label = document.createElement('label');
      label.setAttribute('for', 'var-' + v.name);
      // Mostro: "nome_variabile — descrizione" (la descrizione in small)
      const nameSpan = document.createElement('span');
      nameSpan.textContent = v.name;
      const small = document.createElement('small');
      small.textContent = v.description;
      label.appendChild(nameSpan);
      label.appendChild(small);

      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'var-' + v.name;
      input.name = v.name;
      // data-var è l'aggancio dell'event delegation su #variables-form
      input.dataset.var = v.name;
      input.placeholder = v.placeholder || '';
      input.value = state.variables[v.name] ?? '';

      row.appendChild(label);
      row.appendChild(input);
      frag.appendChild(row);
    }

    container.replaceChildren(frag);
    _lastRenderedVariablesSlug = slug;
    return;
  }

  // Stesso topic: aggiorno solo i .value che differiscono dallo stato.
  // Questo cattura il caso di reset variabili programmatico senza
  // resettare il cursor quando l'utente digita.
  for (const v of state.topicData.variables) {
    const input = container.querySelector(`[data-var="${v.name}"]`);
    if (input && input.value !== (state.variables[v.name] ?? '')) {
      input.value = state.variables[v.name] ?? '';
    }
  }
}

/**
 * Pannello del prompt compilato.
 *
 * Due modalità:
 *   - NON edited: preview mostra HTML con <mark> (da compiledPromptHtml),
 *                 editor viene sincronizzato con compiledPrompt (text puro).
 *   - edited:     preview mostra text puro senza highlight (compiledPrompt),
 *                 editor NON viene toccato (è la sorgente di verità mentre
 *                 l'utente sta scrivendo).
 *
 * Mostra anche il badge "Modificato" e il pulsante "Ricompila" quando
 * l'utente ha editato.
 */
function renderPrompt(state) {
  const preview = $('#prompt-preview');
  const editor = $('#prompt-editor');
  const recompileBtn = $('#prompt-recompile-btn');
  const editedBadge = $('#prompt-edited-badge');

  if (!preview || !editor) return;

  // Caso "non ancora nulla da mostrare": prompt vuoto e nessun topic selezionato.
  if (!state.topicData) {
    preview.innerHTML = '<em class="placeholder">Il prompt compilato apparirà qui dopo aver scelto un argomento e inserito le variabili.</em>';
    editor.value = '';
    if (recompileBtn) recompileBtn.hidden = true;
    if (editedBadge) editedBadge.hidden = true;
    return;
  }

  if (state.promptEdited) {
    // L'utente ha preso il controllo. Preview in sola lettura senza mark.
    // NON rimpiazziamo il contenuto della textarea (l'utente sta scrivendo).
    preview.textContent = state.compiledPrompt;
    if (editedBadge) editedBadge.hidden = false;
    if (recompileBtn) recompileBtn.hidden = false;
  } else {
    // In sync con la compilazione automatica.
    preview.innerHTML = state.compiledPromptHtml || htmlEscapeForPreview(state.compiledPrompt);
    // Aggiorno editor solo se differisce, per evitare di perdere il cursor
    // su edit veloci dove succede un micro-lag tra keyup e state update.
    if (editor.value !== state.compiledPrompt) {
      editor.value = state.compiledPrompt;
    }
    if (editedBadge) editedBadge.hidden = true;
    if (recompileBtn) recompileBtn.hidden = true;
  }
}

/**
 * Fallback di rendering preview quando compiledPromptHtml non è disponibile.
 * Escape HTML manuale per sicurezza.
 */
function htmlEscapeForPreview(s) {
  if (!s) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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
 *
 * Rendering incrementale-ish: se il numero di messaggi è aumentato
 * dall'ultimo render, appendo solo i nuovi elementi. Se solo l'ultimo
 * è cambiato (caso tipico streaming), aggiorno il suo testo in place.
 * Ricostruzione totale solo se cambia la cardinalità "a ritroso"
 * (scenario: reset della sessione).
 *
 * Auto-scroll: dopo ogni aggiornamento, se l'utente era già in fondo
 * (entro 40px), riallinea in fondo. Se aveva scrollato su (per leggere
 * messaggi passati) lo rispetta.
 */
let _lastRenderedChatCount = 0;
function renderChatMessages(state) {
  const list = $('#chat-messages');
  if (!list) return;

  const msgs = state.chatMessages;

  if (msgs.length === 0) {
    if (_lastRenderedChatCount !== 0) {
      list.innerHTML = '<p class="placeholder">Nessun messaggio ancora. Scrivi qualcosa qui sotto per iniziare.</p>';
      _lastRenderedChatCount = 0;
    }
    return;
  }

  // Controllo scroll prima di modificare il DOM.
  const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;

  // Caso iniziale o ricostruzione totale (cardinalità scesa).
  if (_lastRenderedChatCount === 0 || msgs.length < _lastRenderedChatCount) {
    list.replaceChildren();
    for (const m of msgs) list.appendChild(buildMessageElement(m));
    _lastRenderedChatCount = msgs.length;
  } else {
    // Aggiorno eventuale ultimo messaggio in streaming (cambio di testo).
    if (_lastRenderedChatCount > 0) {
      const lastMsg = msgs[_lastRenderedChatCount - 1];
      const lastEl = list.querySelector(`[data-msg-id="${lastMsg.id}"]`);
      if (lastEl) {
        const textEl = lastEl.querySelector('.chat-text');
        if (textEl && textEl.textContent !== lastMsg.text) {
          textEl.textContent = lastMsg.text;
        }
        lastEl.classList.toggle('streaming', !!lastMsg.streaming);
      }
    }
    // Appendo messaggi nuovi.
    for (let i = _lastRenderedChatCount; i < msgs.length; i++) {
      list.appendChild(buildMessageElement(msgs[i]));
    }
    _lastRenderedChatCount = msgs.length;
  }

  if (wasAtBottom) {
    list.scrollTop = list.scrollHeight;
  }
}

/**
 * Costruisce l'elemento DOM di un singolo messaggio.
 * Input: msg {id, role, text, streaming, timestamp}
 * Output: HTMLElement pronto per essere appeso.
 */
function buildMessageElement(msg) {
  const div = document.createElement('div');
  div.className = `chat-message ${msg.role}`;
  if (msg.streaming) div.classList.add('streaming');
  div.dataset.msgId = msg.id;

  const text = document.createElement('div');
  text.className = 'chat-text';
  text.textContent = msg.text;

  div.appendChild(text);
  return div;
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
 * I listener consultano/modificano lo stato tramite lo store passato.
 *
 * Tappa 4 cabla:
 *   - change su #topic-select       → seleziona topic, reset variabili ai default, ricompila
 *   - input delegato su #variables-form → aggiorna variabile, ricompila (se non edited)
 *   - input su #prompt-editor       → promptEdited=true, aggiorna compiledPrompt
 *   - click su #prompt-recompile-btn → torna in sync con le variabili, promptEdited=false
 *   - pulsante "Ricomincia"         → reload
 *
 * Tappe successive aggiungeranno listener per:
 *   - submit #chat-form             (tappa 5, WebSocket)
 *   - click bottoni episodici       (tappa 7)
 */
function bindEvents(store) {
  // Pulsante "Ricomincia sessione"
  const resetBtn = $('#reset-session-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      // Pattern intenzionale: ricarica la pagina.
      // Questo distrugge la sessione corrente (per design, TAPPA1 § 3.2).
      // Un eventuale session_id backend viene purgato dal listener
      // pagehide registrato in app.js.
      if (confirm('Ricominciare perderà la conversazione in corso. Confermi?')) {
        window.location.reload();
      }
    });
  }

  // Invio messaggio chat — cablato a tappa 5 con WebSocket reale.
  const chatForm = $('#chat-form');
  const chatInput = $('#chat-input');
  const chatSubmitBtn = chatForm ? chatForm.querySelector('button[type="submit"]') : null;
  if (chatForm && chatInput) {
    chatForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = chatInput.value.trim();
      if (!text) return;

      // Disabilita input e pulsante durante l'invio per evitare doppi submit.
      // Il primo submit può impiegare qualche secondo (bootstrap + WS open).
      chatInput.disabled = true;
      if (chatSubmitBtn) chatSubmitBtn.disabled = true;

      try {
        const res = await sendChatMessage(text);
        if (!res.ok) {
          // Errore di invio: avviso utente via alert (semplice in v1;
          // tappa 10 potrà sostituire con toast non bloccante).
          alert(`Impossibile inviare: ${res.reason}`);
          return;
        }
        chatInput.value = '';
      } finally {
        // Riattiva input. Il pulsante lo lascia disabled finché l'utente
        // non digita qualcosa (stato "vuoto").
        chatInput.disabled = false;
        chatInput.focus();
        if (chatSubmitBtn) chatSubmitBtn.disabled = chatInput.value.trim() === '';
      }
    });

    // Toggle del pulsante submit in base al contenuto dell'input.
    // Evita il click attivo su input vuoto (oltre al trim nel submit).
    chatInput.addEventListener('input', () => {
      if (chatSubmitBtn) chatSubmitBtn.disabled = chatInput.value.trim() === '';
    });
  }

  // ===========================================================================
  // CAMBIO TOPIC
  // ===========================================================================
  const topicSelect = $('#topic-select');
  if (topicSelect) {
    topicSelect.addEventListener('change', () => {
      const state = store.getState();
      if (state.phase !== 'preflight') return; // già lockato

      const slug = topicSelect.value;
      const topic = state.topics.find(t => t.slug === slug) || null;

      if (!topic) {
        // L'utente ha scelto l'opzione vuota.
        store.update({
          selectedTopic: null,
          topicData: null,
          variables: {},
          compiledPrompt: '',
          compiledPromptHtml: '',
          promptEdited: false,
        });
        return;
      }

      // Reset variabili ai default.
      const defaults = {};
      for (const v of topic.variables) {
        defaults[v.name] = v.default ?? '';
      }

      // Ricompila con default valori.
      const { text, html } = compilePrompt(topic, defaults);

      store.update({
        selectedTopic: slug,
        topicData: topic,
        variables: defaults,
        compiledPrompt: text,
        compiledPromptHtml: html,
        promptEdited: false,
      });
    });
  }

  // ===========================================================================
  // MODIFICA VARIABILE (event delegation sul form)
  // ===========================================================================
  const varsForm = $('#variables-form');
  if (varsForm) {
    varsForm.addEventListener('input', (ev) => {
      const target = ev.target;
      const varName = target.dataset && target.dataset.var;
      if (!varName) return;

      const state = store.getState();
      if (state.phase !== 'preflight') return; // lockato

      const newVariables = { ...state.variables, [varName]: target.value };

      // Ricompila SOLO se l'utente non ha editato il prompt a mano.
      // Se promptEdited, rispettiamo la sua modifica: il prompt resta
      // com'è, anche se le variabili cambiano. Per riallinearlo c'è
      // il pulsante "Ricompila da variabili".
      if (state.promptEdited) {
        store.update({ variables: newVariables });
      } else {
        const { text, html } = compilePrompt(state.topicData, newVariables);
        store.update({
          variables: newVariables,
          compiledPrompt: text,
          compiledPromptHtml: html,
        });
      }
    });
  }

  // ===========================================================================
  // EDITING DIRETTO DEL PROMPT
  // ===========================================================================
  const promptEditor = $('#prompt-editor');
  if (promptEditor) {
    promptEditor.addEventListener('input', () => {
      const state = store.getState();
      if (state.phase !== 'preflight') return; // in active è disabilitato dal CSS+disabled

      store.update({
        compiledPrompt: promptEditor.value,
        compiledPromptHtml: '',   // nessun highlight su prompt editato manualmente
        promptEdited: true,
      });
    });
  }

  // ===========================================================================
  // RICOMPILA PROMPT (risincronizza con variabili, promptEdited → false)
  // ===========================================================================
  const recompileBtn = $('#prompt-recompile-btn');
  if (recompileBtn) {
    recompileBtn.addEventListener('click', () => {
      const state = store.getState();
      if (state.phase !== 'preflight') return;
      if (!state.topicData) return;

      if (!confirm('Le modifiche manuali al prompt verranno sostituite con la ricompilazione dalle variabili. Confermi?')) {
        return;
      }

      const { text, html } = compilePrompt(state.topicData, state.variables);
      store.update({
        compiledPrompt: text,
        compiledPromptHtml: html,
        promptEdited: false,
      });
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
