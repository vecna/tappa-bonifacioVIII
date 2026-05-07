/**
 * =============================================================================
 * file: state.js
 * =============================================================================
 *
 * Scopo:
 *   Store centralizzato dello stato del frontend. Unica sorgente di verità
 *   per i dati della pagina chat. Implementa un pattern pub/sub minimale
 *   (subscribe / publish) perché vogliamo evitare framework ma abbiamo
 *   comunque bisogno di reagire ai cambi di stato nell'UI.
 *
 *   Non è Redux. È ~80 righe di codice perché basta così.
 *
 * Fase:
 *   Inizializzato al caricamento della pagina (preflight).
 *   Sopravvive fino al reload (che distrugge tutto: vedi TAPPA1 § 3.2).
 *
 * Invocato da:
 *   - app.js           (bootstrap: createState())
 *   - ui.js            (sottoscrive le sezioni di state che la interessano)
 *   - topic-loader.js  (tappa 4: aggiorna selectedTopic, topicData, yamlErrors)
 *   - prompt-builder.js(tappa 4: aggiorna compiledPrompt, promptEdited)
 *   - chat.js          (tappa 5: aggiorna phase, websocketConnected)
 *   - episodic.js      (tappa 7: aggiorna episodicStatus)
 *
 * I/O:
 *   Solo in-memory. Non persiste niente: è una scelta di progetto
 *   (nessun localStorage, nessun cookie). Vedi TAPPA1 § 3.2.
 *
 * Forma dello stato:
 *   Definita nello schema qui sotto in `initialState()`. Segue TAPPA1 § 11.2.
 *
 * Vedi anche:
 *   TAPPA1 § 11.2   (specifica dello stato frontend)
 *   ui.js           (consumer principale)
 *
 * =============================================================================
 */

/**
 * Crea lo stato iniziale. Funzione invece di costante perché vogliamo
 * un oggetto fresco ad ogni chiamata (utile nei test; in produzione
 * comunque viene chiamata una sola volta).
 *
 * Input:  sessionId (string) - generato in app.js via crypto.randomUUID()
 * Output: oggetto stato conforme a TAPPA1 § 11.2
 */
function initialState(sessionId) {
  return {
    // --- identità di sessione ---
    sessionId,                 // string, immutabile per tutta la vita della pagina

    // --- fase ciclo di vita ---
    phase: 'preflight',        // 'preflight' | 'active'
                               // preflight: prima del primo invio, tutto editabile
                               // active:    dopo il primo invio, prompt/vars/topic bloccati

    // --- selezione topic ---
    selectedTopic: null,       // string | null - slug selezionato dal dropdown
    topicData: null,           // object | null - contenuto del topic.yaml validato

    // --- variabili ---
    variables: {},             // Record<string, string> - valori correnti delle variabili

    // --- prompt ---
    compiledPrompt: '',        // string - prompt finale dopo compilazione Nunjucks
    promptEdited: false,       // true se l'utente ha modificato il prompt compilato

    // --- connessione backend ---
    websocketConnected: false, // true solo dopo l'apertura del WS (tappa 5)

    // --- stato memoria episodica (pannello dedicato in UI) ---
    episodicStatus: {
      state: 'empty',          // 'empty' | 'present' | 'imported' | 'reset'
      itemCount: null,         // number | null
      estimatedBytes: null,    // number | null
      updatedAt: null,         // ISO date string | null
    },

    // --- errori YAML non bloccanti ---
    // Ogni elemento: { slug: string, reason: string }
    // Visualizzati in un pannello dedicato, i topic corrispondenti sono
    // stati scartati dal dropdown.
    yamlErrors: [],

    // --- messaggi chat (tappa 5) ---
    // Array di { role: 'user' | 'assistant', text: string, timestamp: string }
    // Qui per completezza: riempito a partire da tappa 5.
    chatMessages: [],
  };
}


/**
 * Crea un nuovo store.
 *
 * Fase: bootstrap (una volta, in app.js).
 *
 * Input:
 *   sessionId: string - id di sessione per questo store
 * Output:
 *   oggetto store con metodi getState, update, subscribe
 *
 * Side effects: nessuno. Lo store vive in memoria finché la pagina è aperta.
 *
 * Pattern:
 *   - getState()       ritorna lo stato corrente (riferimento, non copia).
 *                      ATTENZIONE: chi legge non deve mutare direttamente.
 *                      Usare sempre update() per modifiche.
 *   - update(partial)  merge superficiale del patch sullo stato.
 *                      Notifica tutti i subscriber con il nuovo stato.
 *   - subscribe(fn)    registra un listener. Ritorna una funzione di unsubscribe.
 */
export function createStore(sessionId) {
  let state = initialState(sessionId);
  const subscribers = new Set();

  return {
    /**
     * Restituisce lo stato corrente.
     *
     * Nota: non cloniamo. Si presuppone che i consumer leggano soltanto,
     * e scrivano via update(). Clonare ad ogni getState avrebbe costi
     * inutili per il nostro carico e complicherebbe la reattività.
     */
    getState() {
      return state;
    },

    /**
     * Aggiorna lo stato e notifica i subscriber.
     *
     * Fase: qualsiasi (ogni interazione che modifica lo stato).
     *
     * Input:
     *   patch: Partial<State> | (state) => Partial<State>
     *     Se oggetto: merge shallow.
     *     Se funzione: viene chiamata con lo stato corrente e deve
     *     ritornare un patch (pattern utile per update che dipendono
     *     dallo stato precedente, tipo toggle).
     *
     * Output: il nuovo stato (comodità per chaining).
     *
     * Side effects: invoca ogni subscriber.
     *
     * Merge:
     *   Shallow a livello top. Se vuoi modificare un nested object
     *   (es. episodicStatus), passa l'intero oggetto:
     *     update({ episodicStatus: { ...getState().episodicStatus, state: 'present' } })
     *   Questo è volutamente verboso per evitare di reinventare Immer.
     */
    update(patch) {
      const delta = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...delta };
      for (const fn of subscribers) {
        // try/catch per evitare che un listener rotto blocchi gli altri.
        try { fn(state); } catch (err) { console.error('subscriber error:', err); }
      }
      return state;
    },

    /**
     * Registra un subscriber notificato ad ogni update().
     *
     * Fase: tipicamente al bootstrap dei moduli UI.
     *
     * Input:  fn: (state) => void
     * Output: () => void funzione di unsubscribe
     *
     * Side effects: aggiunge fn al set di subscriber. La prima notifica
     * NON viene emessa automaticamente (chiamare render iniziale a mano
     * se serve; pattern esplicito evita doppio render al bootstrap).
     */
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };
}


/**
 * Genera un session_id effimero.
 *
 * Fase: una volta al bootstrap (app.js).
 *
 * Formato: 's-' + uuid v4. Il prefisso permette di riconoscere a occhio
 * nei log un session_id rispetto ad altri identificatori. Vedi TAPPA1 § 3.2.
 *
 * Input:  nessuno
 * Output: string (es. "s-1f3c4d5e-7b2a-4f8c-9e1d-3a6f8b9c2d4e")
 *
 * Implementazione:
 *   Preferisce crypto.randomUUID() quando disponibile (Chrome 92+, FF 95+,
 *   Safari 15.4+ E secure context — cioè HTTPS o host=localhost).
 *   Altrimenti fallback basato su crypto.getRandomValues() che funziona
 *   anche in deploy LAN tipici (http://192.168.x.y:1303/) che NON sono
 *   secure context. Il fallback è uuid v4 standard, stessa qualità
 *   crittografica del nativo.
 */
export function newSessionId() {
  if (typeof crypto.randomUUID === 'function') {
    return 's-' + crypto.randomUUID();
  }
  return 's-' + uuidV4Fallback();
}

/**
 * Fallback per crypto.randomUUID in contesti non-secure.
 * Genera un UUID v4 canonico usando crypto.getRandomValues (sempre disponibile).
 * Riferimento: RFC 4122.
 */
function uuidV4Fallback() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // Imposta version (4) e variant (10xx) come richiesto dallo standard.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return (
    hex.slice(0, 4).join('') + '-' +
    hex.slice(4, 6).join('') + '-' +
    hex.slice(6, 8).join('') + '-' +
    hex.slice(8, 10).join('') + '-' +
    hex.slice(10, 16).join('')
  );
}
