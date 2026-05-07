/**
 * =============================================================================
 * file: app.js
 * =============================================================================
 *
 * Scopo:
 *   Entry point JavaScript della pagina chat (index.html).
 *   Orchestrazione dei moduli: crea lo store, inizializza l'UI, registra
 *   l'handler di purge on-unload.
 *
 *   Questo è l'UNICO script a essere caricato come `type="module"`
 *   nell'HTML. Le librerie vendor (jsyaml, nunjucks) sono caricate
 *   prima via tag <script> classici e sono disponibili come globali.
 *
 * Fase:
 *   Caricato al bootstrap della pagina. Gira una volta sola.
 *   Il codice che deve reagire a eventi o timer è dentro gli altri moduli
 *   (ui.js ora, chat.js / episodic.js / topic-loader.js nelle tappe
 *   successive).
 *
 * Invocato da:
 *   <script type="module" src="/assets/js/app.js" defer></script>
 *   dentro index.html.
 *
 * I/O:
 *   - Legge: niente in tappa 3.
 *   - Scrive: niente in tappa 3 (a parte lo stato in memoria).
 *   - Tappa 4: legge /domain/list.yaml e i singoli topic.yaml
 *   - Tappa 5: apre WebSocket /ws/<sid> al primo invio
 *   - Tappa 7: chiama /public/api/session/<sid>/episodic/*
 *   - Sempre: chiama /public/api/session/<sid>/purge su pagehide
 *
 * Vedi anche:
 *   state.js   (store)
 *   ui.js      (render e event binding)
 *   index.html (DOM scheletro)
 *
 * =============================================================================
 */

import { createStore, newSessionId } from './state.js';
import { initUI } from './ui.js';
import { loadAllTopics } from './topic-loader.js';
import { initChat } from './chat.js';


// -----------------------------------------------------------------------------
// SANITY CHECK VENDOR
// -----------------------------------------------------------------------------

/**
 * Verifica che le librerie vendor siano caricate come globali prima di
 * noi. Sono script "classici" (non moduli), quindi devono essere
 * presenti in window.jsyaml e window.nunjucks al momento dell'import di
 * questo modulo.
 *
 * In tappa 3 non le usiamo ancora, ma se non ci sono è un segnale che
 * il vendoring è rotto e vogliamo saperlo subito, non alla tappa 4.
 *
 * Side effects: console.error se mancano.
 */
function checkVendorLoaded() {
  const problems = [];
  if (typeof window.jsyaml === 'undefined') {
    problems.push('jsyaml (libreria js-yaml) non caricata — controlla frontend/assets/vendor/');
  }
  if (typeof window.nunjucks === 'undefined') {
    problems.push('nunjucks non caricata — controlla frontend/assets/vendor/');
  }
  for (const p of problems) console.error('[vendor]', p);
  return problems.length === 0;
}


// -----------------------------------------------------------------------------
// PURGE ON PAGE LEAVE
// -----------------------------------------------------------------------------

/**
 * Registra un listener su pagehide che invia una richiesta di purge
 * sessione al plugin quando la pagina sta per essere chiusa o ricaricata.
 *
 * La richiesta è inviata SOLO se la sessione è nella fase 'active'
 * (cioè se è stata bootstrappata lato backend). In preflight non c'è
 * nulla da purgare.
 *
 * sendBeacon è l'unico metodo affidabile per richieste in uscita durante
 * l'unload: fire-and-forget, il browser lo esegue anche se la tab viene
 * chiusa subito dopo. Vedi TAPPA1 § 3.1 punto (a).
 *
 * pagehide è preferibile a beforeunload perché:
 *   - più affidabile su mobile (Safari iOS in particolare)
 *   - unico evento che Chrome garantisce su tab close
 *   - funziona anche col Back/Forward Cache
 *
 * Fase: registrato al bootstrap. Il listener si attiva a chiusura pagina.
 */
function registerPurgeOnUnload(store) {
  window.addEventListener('pagehide', () => {
    const state = store.getState();

    // Se la sessione non è mai passata in active (niente bootstrap backend),
    // non c'è niente da purgare.
    if (state.phase !== 'active') return;

    // navigator.sendBeacon: POST in background, fire-and-forget.
    // Il body è vuoto: l'endpoint di purge prende solo il session_id dall'URL.
    const url = `/public/api/session/${encodeURIComponent(state.sessionId)}/purge`;
    try {
      navigator.sendBeacon(url, new Blob([], { type: 'application/json' }));
    } catch (err) {
      // Non possiamo fare molto di più: siamo in pagehide, l'utente sta andando via.
      // Log in console utile solo se qualcuno tiene la devtools aperta.
      console.warn('[purge] sendBeacon fallito:', err);
    }
  });
}


// -----------------------------------------------------------------------------
// BOOTSTRAP
// -----------------------------------------------------------------------------

/**
 * Entry point effettivo. Eseguito subito all'import del modulo.
 *
 * Sequenza:
 *   1. Check vendor (soft: stampa errore ma non blocca).
 *   2. Genera session_id.
 *   3. Crea lo store.
 *   4. Registra handler di purge.
 *   5. Inizializza l'UI (render iniziale con stato vuoto).
 *   6. Avvia caricamento asincrono dei topic da /domain/.
 *      I topic validi finiscono in state.topics (dropdown popolato),
 *      gli invalidi in state.yamlErrors (pannello warning).
 *
 * Il caricamento dei topic è asincrono ma non awaited dentro bootstrap:
 * la UI si mostra immediatamente con un dropdown vuoto e si popola quando
 * arrivano i dati. Questo evita di bloccare il render iniziale su una
 * fetch che potrebbe essere lenta o fallire.
 *
 * Export dello store su window in modalità debug è comodo per
 * ispezionare lo stato dalla console del browser.
 */
async function bootstrap() {
  checkVendorLoaded();

  const sessionId = newSessionId();
  const store = createStore(sessionId);

  registerPurgeOnUnload(store);
  initChat(store);
  initUI(store);

  // Debug hook: accessibile da DevTools come `window.__store`.
  window.__store = store;

  console.log('[app] bootstrap completato. session_id:', sessionId);

  // Caricamento topic: non blocca il resto del bootstrap, l'UI si
  // aggiorna via subscribe() quando arrivano i dati.
  try {
    const { topics, errors } = await loadAllTopics();
    store.update({ topics, yamlErrors: errors });
    console.log(`[app] topic caricati: ${topics.length} validi, ${errors.length} errori`);
    if (errors.length > 0) {
      console.warn('[app] topic scartati:', errors);
    }
  } catch (err) {
    // loadAllTopics cattura quasi tutto al suo interno; se finiamo qui
    // è un bug grave (es. modulo non caricato). Mostriamo almeno qualcosa.
    console.error('[app] caricamento topic fallito:', err);
    store.update({
      yamlErrors: [{ slug: '(bootstrap)', reason: String(err) }],
    });
  }
}

bootstrap();
