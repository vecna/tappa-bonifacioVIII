/**
 * =============================================================================
 * file: toast.js
 * =============================================================================
 *
 * Scopo:
 *   Sistema minimale di notifiche non-bloccanti (toast). Sostituisce
 *   le chiamate alert() sparse nel codice per errori operativi e
 *   conferme di azione.
 *
 * Fase:
 *   Disponibile da subito via import. Nessuna inizializzazione
 *   necessaria: il container viene creato lazy al primo toast.
 *
 * API pubblica:
 *   toast(message, options?)
 *     message: string
 *     options:
 *       - level: 'info' | 'success' | 'warning' | 'error'   (default: 'info')
 *       - duration: ms prima del dismiss automatico          (default: 5000)
 *                   0 o negativo = non auto-dismiss (solo click per chiudere)
 *       - actions: [{ label, onClick }]                      opzionale
 *
 *   toast.info(msg, opts?)       shortcut
 *   toast.success(msg, opts?)
 *   toast.warning(msg, opts?)
 *   toast.error(msg, opts?)
 *
 * Accessibilità:
 *   - Container con role="region" aria-live="polite"
 *   - Per toast "error" usiamo aria-live="assertive" (interrompe lo
 *     screen reader per errori veri)
 *   - Tutti i toast sono chiudibili via bottone "×" (aria-label)
 *
 * Vedi anche:
 *   TAPPA1 § 6.9 (UX feedback)
 *   assets/css/app.css (stili .toast-*)
 * =============================================================================
 */


// -----------------------------------------------------------------------------
// CONTAINER SINGLETON
// -----------------------------------------------------------------------------

/** @type {HTMLElement|null} */
let _container = null;

/**
 * Crea (o riusa) il container dei toast nel DOM.
 * Posizionato in basso-destra via CSS. role=region rende lo screen
 * reader conscio della presenza di annunci.
 */
function ensureContainer() {
  if (_container) return _container;
  _container = document.createElement('div');
  _container.className = 'toast-container';
  _container.setAttribute('role', 'region');
  _container.setAttribute('aria-label', 'Notifiche');
  document.body.appendChild(_container);
  return _container;
}


// -----------------------------------------------------------------------------
// COSTRUZIONE DI UN TOAST
// -----------------------------------------------------------------------------

/**
 * Costruisce l'elemento DOM del toast.
 *
 * Input:  msg (string), level (string), actions ([{label, onClick}])
 * Output: HTMLElement pronto per essere appeso al container.
 */
function buildToastElement(msg, level, actions) {
  const el = document.createElement('div');
  el.className = `toast toast-${level}`;

  // aria-live strategy:
  //   polite per info/success/warning: lo screen reader termina la
  //     frase in corso prima di annunciare
  //   assertive per error: interrompe subito (errore è importante)
  el.setAttribute('role', level === 'error' ? 'alert' : 'status');
  el.setAttribute('aria-live', level === 'error' ? 'assertive' : 'polite');

  // Icona semplice, solo un carattere text per non dipendere da font-icon.
  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = (
    level === 'success' ? '✓' :
    level === 'warning' ? '!' :
    level === 'error'   ? '✕' : 'i'
  );
  el.appendChild(icon);

  // Corpo del messaggio + azioni
  const body = document.createElement('div');
  body.className = 'toast-body';

  const text = document.createElement('div');
  text.className = 'toast-message';
  // textContent non innerHTML: evita XSS da eventuali messaggi
  // che includono stringhe non sanitizzate (es. res.reason dal server).
  text.textContent = msg;
  body.appendChild(text);

  if (actions && actions.length) {
    const actionBar = document.createElement('div');
    actionBar.className = 'toast-actions';
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = a.label;
      btn.addEventListener('click', () => {
        try { a.onClick && a.onClick(); } finally { dismiss(el); }
      });
      actionBar.appendChild(btn);
    }
    body.appendChild(actionBar);
  }

  el.appendChild(body);

  // Bottone chiusura
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Chiudi notifica');
  close.textContent = '×';
  close.addEventListener('click', () => dismiss(el));
  el.appendChild(close);

  return el;
}


// -----------------------------------------------------------------------------
// DISMISS E CLEANUP
// -----------------------------------------------------------------------------

/**
 * Rimuove un toast con animazione di fade-out.
 * Timing: 250ms, coerente con la transizione CSS.
 */
function dismiss(el) {
  if (!el || !el.parentNode) return;
  el.classList.add('toast-dismissing');
  setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 250);
}


// -----------------------------------------------------------------------------
// API PUBBLICA
// -----------------------------------------------------------------------------

/**
 * Mostra un toast.
 *
 * Input:
 *   message: string — il testo da visualizzare
 *   options: object — vedi header del file
 *
 * Output:
 *   funzione close() che permette di chiudere il toast programmaticamente
 *
 * Side effects:
 *   - crea il container se è la prima volta
 *   - aggiunge un elemento al DOM
 *   - schedula dismiss automatico
 */
export function toast(message, options = {}) {
  const level = options.level || 'info';
  const duration = options.duration == null ? 5000 : options.duration;
  const actions = options.actions || [];

  const container = ensureContainer();
  const el = buildToastElement(String(message ?? ''), level, actions);
  container.appendChild(el);

  // Auto-dismiss (se duration > 0)
  let timer = null;
  if (duration > 0) {
    timer = setTimeout(() => dismiss(el), duration);

    // Pausa il timer se l'utente ci passa sopra con il mouse (comune
    // pattern UX: il tempo di lettura varia, non forziamo la chiusura
    // se l'utente sta guardando il messaggio).
    el.addEventListener('mouseenter', () => {
      if (timer) { clearTimeout(timer); timer = null; }
    });
    el.addEventListener('mouseleave', () => {
      if (!timer && duration > 0) {
        timer = setTimeout(() => dismiss(el), duration);
      }
    });
  }

  return () => dismiss(el);
}

// Shortcut per i livelli comuni. Più leggibili al chiamante:
// toast.error('...') invece di toast('...', {level: 'error'}).
toast.info    = (msg, opts = {}) => toast(msg, { ...opts, level: 'info' });
toast.success = (msg, opts = {}) => toast(msg, { ...opts, level: 'success' });
toast.warning = (msg, opts = {}) => toast(msg, { ...opts, level: 'warning' });
toast.error   = (msg, opts = {}) => toast(msg, { ...opts, level: 'error' });
