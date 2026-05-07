/**
 * =============================================================================
 * file: prompt-builder.js
 * =============================================================================
 *
 * Scopo:
 *   Compila il prompt iniziale del topic selezionato applicando i valori
 *   correnti delle variabili. Produce due output:
 *     - text: prompt in chiaro, da inviare al backend
 *     - html: stesso prompt con <mark data-var="NAME">VALUE</mark> intorno
 *             ai valori delle variabili, per visualizzazione con highlight
 *
 * Fase:
 *   Preflight. Richiamato da ui.js ogni volta che cambia:
 *     - il topic selezionato
 *     - un valore di variabile
 *   Non richiamato in phase 'active' (il prompt è congelato).
 *
 * Invocato da:
 *   ui.js (nei listener di #topic-select e #variables-form)
 *
 * I/O:
 *   Solo calcolo puro: nessuna rete, nessun file.
 *
 * Dipendenze:
 *   window.nunjucks (caricato via <script> in index.html)
 *
 * Strategia di highlight:
 *   Due render consecutivi:
 *     1. render normale con i valori utente   → TEXT
 *     2. render con MARKER UUID al posto dei valori → output marcato
 *   Poi HTML-escape dell'output marcato e sostituzione dei marker
 *   con tag <mark data-var="NAME">htmlEscape(valore)</mark>.
 *   I valori utente finiscono nel DOM sempre HTML-escaped, niente XSS.
 *
 *   LIMITE NOTO:
 *   Filtri trasformativi sulle variabili (es. {{ var | upper }})
 *   trasformano anche il marker e ne impediscono il riconoscimento.
 *   In quei casi il text è comunque corretto, ma il valore non viene
 *   evidenziato. Accettabile per v1: lo schema YAML documentato usa
 *   solo espansioni semplici.
 *
 * Vedi anche:
 *   TAPPA1 § 11.1, § 11.3 (prompt-builder.js)
 *   TAPPA1 § 1, decisione 5 (evidenziazione sistema/utente)
 *   ui.js (consumer, renderPrompt)
 * =============================================================================
 */


/**
 * Escapa le entità HTML speciali in una stringa.
 * Semplice, sufficiente per testo inserito dentro contenuti DOM (non
 * dentro attributi con doppi apici — lì serve anche l'escape di ").
 *
 * Input:  s (string | undefined | null)
 * Output: string
 */
function htmlEscape(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}


/**
 * Genera un marker univoco non collidente col contenuto del template
 * o dei valori utente. Formato deliberatamente lungo e con prefisso/
 * suffisso improbabili.
 *
 * Input:  name (string) - nome della variabile, per logging/debug
 * Output: string marker opaco
 *
 * Nota: non usiamo crypto.randomUUID qui perché deve funzionare anche
 * fuori secure context (come per session_id). Generazione pseudo-random
 * 128-bit è più che sufficiente — questi marker esistono per pochi ms
 * e non sono usati per sicurezza.
 */
function makeMarker(name) {
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return `__CCAT_MARK_${name}_${rand}__`;
}


/**
 * Compila il prompt del topic.
 *
 * Fase: preflight (qualsiasi evento che cambia le variabili).
 *
 * Input:
 *   topicData:  object   - il topic selezionato (con topicData.prompt
 *                          come stringa Nunjucks)
 *   variables:  object   - mappa {name: value} coi valori correnti.
 *                          Le chiavi devono combaciare coi nomi delle
 *                          variables del topic, ma non è enforced:
 *                          Nunjucks lascia stringa vuota per var mancanti.
 *
 * Output:
 *   { text: string, html: string }
 *     text: prompt finale da inviare al backend
 *     html: prompt HTML-safe con <mark> attorno ai valori utente
 *
 * Side effects: nessuno.
 *
 * Errori:
 *   Se topicData o topicData.prompt non sono validi, ritorna un
 *   risultato "vuoto" invece di lanciare. Questo semplifica la UI che
 *   può chiamare compilePrompt() senza check preventivi.
 *   Un'eccezione di Nunjucks (sintassi template rotta) viene lasciata
 *   propagare: il topic è già stato validato dal loader, se capita
 *   è un bug che vogliamo vedere.
 */
export function compilePrompt(topicData, variables) {
  if (!topicData || typeof topicData.prompt !== 'string') {
    return { text: '', html: '' };
  }

  const nunjucks = window.nunjucks;
  const template = topicData.prompt;

  // Environment con autoescape DISABILITATO.
  // Motivi:
  //  - Per il render text: il valore deve andare al backend letterale,
  //    non HTML-escaped. Il backend riceve stringa pura, non HTML.
  //  - Per il render marcato: dopo facciamo noi l'escape con htmlEscape()
  //    sull'intero output, quindi ci serve che Nunjucks non interferisca.
  // new Environment() con opzioni di default è l'API di Nunjucks in
  // versione browser (bundle UMD espone il costruttore).
  const env = new nunjucks.Environment(null, { autoescape: false });

  // --- render 1: text puro ---------------------------------------------------
  const text = env.renderString(template, variables || {});

  // --- render 2: output marcato ----------------------------------------------
  // Sostituisco ogni valore con un marker UUID-like, renderizzo, poi
  // post-processo per trasformare i marker in tag <mark>.
  const markers = {};   // name → {marker, value}
  const markedVars = {};
  for (const [name, value] of Object.entries(variables || {})) {
    const marker = makeMarker(name);
    markers[name] = { marker, value: value ?? '' };
    markedVars[name] = marker;
  }

  const markedOutput = env.renderString(template, markedVars);

  // HTML-escape dell'intero output marcato. A questo punto i marker
  // sono ancora al loro posto (non contengono caratteri speciali HTML).
  let html = htmlEscape(markedOutput);

  // Sostituisci ogni marker con il tag <mark> che mostra il valore REALE.
  // Il valore è HTML-escaped (protezione XSS da input utente).
  for (const [name, { marker, value }] of Object.entries(markers)) {
    // Il marker può comparire più volte (template come "{{var}}... {{var}}")
    // quindi uso replaceAll.
    html = html.replaceAll(
      marker,
      `<mark data-var="${htmlEscape(name)}">${htmlEscape(value)}</mark>`
    );
  }

  return { text, html };
}
