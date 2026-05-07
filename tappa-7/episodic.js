/**
 * =============================================================================
 * file: episodic.js
 * =============================================================================
 *
 * Scopo:
 *   Client HTTP per gli endpoint /public/api/session/<sid>/episodic/*
 *   del plugin. Fornisce funzioni che la UI chiama al click dei
 *   pulsanti Export / Import / Reset, più un polling periodico dello
 *   stato per mantenere aggiornata la card "Memoria episodica".
 *
 * Fase:
 *   - Polling status: attivo sempre dopo bootstrap UI.
 *     Frequenza bassa (6s) perché è info informativa, non critica.
 *   - Export/Import/Reset: on-demand.
 *
 * Invocato da:
 *   ui.js (handler click pulsanti)
 *   app.js (avvio polling)
 *
 * I/O:
 *   Fetch HTTP verso /public/api/session/<sid>/episodic/*
 *
 * Vedi anche:
 *   docs/openapi.yaml (contratto HTTP)
 *   cat/plugins/custom_session_plugin/episodic_io.py (backend)
 *   TAPPA1 § 5, § 7
 * =============================================================================
 */


// -----------------------------------------------------------------------------
// STATO MODULO
// -----------------------------------------------------------------------------

let _store = null;
let _pollingHandle = null;


// -----------------------------------------------------------------------------
// HELPERS DI RETE
// -----------------------------------------------------------------------------

/**
 * Costruisce l'URL di un endpoint episodic.
 * Input:   sessionId, subpath (es. "status", "export")
 * Output:  string URL
 */
function apiUrl(sessionId, subpath) {
  return `/public/api/session/${encodeURIComponent(sessionId)}/episodic/${subpath}`;
}

/**
 * Wrapper di fetch che:
 *   - aggiunge Content-Type quando serve
 *   - deserializza JSON o testo
 *   - uniforma la forma di errore in {ok, status, data|reason}
 */
async function apiCall(url, options = {}) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    return { ok: false, status: 0, reason: String(err) };
  }

  let body;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    try { body = await res.json(); } catch { body = null; }
  } else {
    body = await res.text();
  }

  if (res.ok) {
    return { ok: true, status: res.status, data: body };
  }
  return {
    ok: false,
    status: res.status,
    reason: (body && body.message) || (body && body.error) || res.statusText || "errore sconosciuto",
    data: body,
  };
}


// -----------------------------------------------------------------------------
// API PUBBLICA
// -----------------------------------------------------------------------------

/**
 * Inizializza il modulo.
 * Input: store (dallo state.js)
 * Side effects: salva reference allo store, avvia il polling status.
 */
export function initEpisodic(store) {
  _store = store;
  startStatusPolling();
}

/**
 * Stato corrente della memoria episodica.
 * Output: { ok, status, data? , reason? }
 * Su ok: data è conforme a EpisodicStatus (docs/openapi.yaml).
 */
export async function fetchStatus() {
  if (!_store) return { ok: false, reason: "modulo non inizializzato" };
  const { sessionId } = _store.getState();
  return apiCall(apiUrl(sessionId, "status"));
}

/**
 * Scarica l'export della sessione come file JSON.
 * Side effects: genera un download del browser (via tag <a> temporaneo).
 */
export async function downloadExport() {
  if (!_store) return { ok: false, reason: "modulo non inizializzato" };
  const { sessionId } = _store.getState();

  const res = await fetch(apiUrl(sessionId, "export"));
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const b = await res.json();
      msg = b.message || msg;
    } catch {}
    return { ok: false, status: res.status, reason: msg };
  }

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  // Il server manda Content-Disposition con filename, ma i browser
  // non sempre lo rispettano da fetch → download; lo mettiamo anche qui.
  a.download = `session-${sessionId}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return { ok: true };
}

/**
 * Importa una sessione da file JSON.
 *
 * Input:
 *   file: File (da <input type="file">) — deve contenere JSON valido
 *         conforme a EpisodicSession.
 *
 * Output:
 *   { ok, status, data? , reason?, mismatch? }
 *   Se status===409 per embedder mismatch, data ha file_fingerprint e
 *   instance_fingerprint; la UI può mostrare i due in un dialog chiaro.
 *
 * Side effects:
 *   - sul server: replace totale della sessione (bootstrap + episodica)
 *   - sullo store: aggiornamento di topic, variabili, prompt per
 *     riflettere la sessione importata (tappa 7)
 */
export async function importFromFile(file) {
  if (!_store) return { ok: false, reason: "modulo non inizializzato" };
  const { sessionId, phase } = _store.getState();

  // Legge il file in testo, poi lo manda come JSON.
  // (Inviare il file come stream/FormData sarebbe possibile ma meno
  // portabile, e il nostro nginx ha already body size adeguato.)
  let text;
  try {
    text = await file.text();
  } catch (err) {
    return { ok: false, reason: `impossibile leggere il file: ${err}` };
  }

  // Validazione sintattica del JSON lato client: errore subito, niente
  // giro backend per un file banale.
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `JSON non valido: ${err.message}` };
  }

  const res = await apiCall(apiUrl(sessionId, "import"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: text, // passiamo text (stringa) per evitare doppio serialize
  });

  if (res.ok) {
    // Aggiorna lo store per riflettere la sessione importata.
    // Il payload contiene tutti i campi bootstrap; li copiamo in state.
    const updates = {
      selectedTopic: payload.topic_slug,
      topicData: findTopicBySlug(payload.topic_slug),
      variables: payload.variables || {},
      compiledPrompt: payload.compiled_prompt || "",
      compiledPromptHtml: "",  // niente highlight dopo import (no ricompilazione)
      promptEdited: !!payload.prompt_edited,
    };
    // chatMessages: non popoliamo dalla memoria episodica importata
    // (gli episodic items sono embedding per il retrieval, non
    // cronologia chat da mostrare in UI).
    _store.update(updates);

    // Se importiamo mentre siamo in preflight, non cambiamo fase:
    // l'utente deve ancora inviare un messaggio per attivare il WS.
    // Se siamo in active, restiamo in active.
  }

  if (res.status === 409 && res.data) {
    return {
      ok: false,
      status: 409,
      reason: res.data.message,
      mismatch: {
        file: res.data.file_fingerprint,
        instance: res.data.instance_fingerprint,
      },
    };
  }

  return res;
}

/**
 * Helper: trova un topic dello store per slug. Usato dopo import.
 * Ritorna null se lo slug non è tra i topic caricati (es. l'export
 * veniva da un altra istanza con topic diverso).
 */
function findTopicBySlug(slug) {
  if (!_store || !slug) return null;
  return _store.getState().topics.find(t => t.slug === slug) || null;
}

/**
 * Svuota la memoria episodica. Bootstrap intatto.
 */
export async function resetEpisodic() {
  if (!_store) return { ok: false, reason: "modulo non inizializzato" };
  const { sessionId } = _store.getState();
  return apiCall(apiUrl(sessionId, "reset"), { method: "POST" });
}


// -----------------------------------------------------------------------------
// POLLING DELLO STATUS
// -----------------------------------------------------------------------------

/**
 * Avvia il polling periodico dello status.
 *
 * Frequenza: 6 secondi. Scelta di compromesso: refresh visibilmente
 * "vivo" per l'utente ma non aggressivo sul backend.
 *
 * Pausa automatica quando il tab è in background (document.hidden):
 * inutile consumare risorse se l'utente non guarda.
 */
function startStatusPolling() {
  if (_pollingHandle) return;

  // Prima chiamata subito dopo il bootstrap.
  pollOnce();

  _pollingHandle = setInterval(() => {
    if (!document.hidden) pollOnce();
  }, 6000);

  // Quando il tab torna visibile, refresh immediato.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollOnce();
  });
}

async function pollOnce() {
  const res = await fetchStatus();
  if (res.ok && res.data) {
    _store.update({
      episodicStatus: {
        state: res.data.state,
        itemCount: res.data.item_count,
        estimatedBytes: res.data.estimated_bytes,
        updatedAt: res.data.last_activity_at,
      },
    });
  }
  // Su errore: non aggiorniamo lo stato (il panel mantiene l'ultimo
  // dato valido e aspetta il prossimo poll). Non spammiamo la console.
}
