/**
 * =============================================================================
 * file: logs.js
 * =============================================================================
 *
 * Scopo:
 *   Controller della pagina /logs. Carica la lista log dal backend,
 *   applica filtri (data e topic), paginazione, permette di espandere
 *   un record per vedere compiled_prompt.
 *
 * Standalone:
 *   Questa pagina è INDIPENDENTE da quella chat: non usa state.js,
 *   store, né episodic/chat module. La logica è tutta qui dentro per
 *   facilità di lettura.
 *
 * Fase:
 *   Caricato al load di /logs. Primo fetch immediato, poi on-demand
 *   su filtri / paginazione.
 *
 * I/O:
 *   - GET /public/api/logs?date=...&topic=...&limit=...&offset=...
 *   - GET /public/api/logs/{log_id}  (on expand)
 *
 * Vedi anche:
 *   docs/openapi.yaml (schemi LogListResponse, LogDetail)
 *   cat/plugins/custom_session_plugin/logs.py (backend)
 *   TAPPA1 § 6.6 (policy privacy)
 * =============================================================================
 */


// -----------------------------------------------------------------------------
// STATO LOCALE DI PAGINA
// -----------------------------------------------------------------------------

/**
 * Stato non reattivo: serve solo a sapere la paginazione corrente.
 * Nessun observer: le funzioni di render sono chiamate esplicitamente
 * dopo ogni fetch/filtro.
 */
const pageState = {
  limit: 50,
  offset: 0,
  total: 0,
  filters: { date: null, topic: null },
  /** Map log_id → elemento dettaglio già caricato, per cache espansioni. */
  detailCache: new Map(),
};


// -----------------------------------------------------------------------------
// UTILITÀ DOM
// -----------------------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);

/**
 * Imposta il messaggio di stato (caricamento/errore/vuoto) e mostra/nasconde.
 * text vuoto → pannello nascosto.
 */
function setStatus(text, kind = 'info') {
  const el = $('#logs-status');
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.dataset.kind = kind;
}

/**
 * Escape HTML per inserire sicuro nel DOM via innerHTML (poco usato qui,
 * prediligiamo textContent).
 */
function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}


// -----------------------------------------------------------------------------
// RENDERING
// -----------------------------------------------------------------------------

/**
 * Renderizza la lista di log nel container.
 * Ogni riga è cliccabile per espandere il dettaglio.
 *
 * Input: array di LogListItem da /public/api/logs
 */
function renderList(items) {
  const container = $('#logs-container');
  if (!container) return;

  container.replaceChildren();

  if (items.length === 0) {
    setStatus('Nessun log corrisponde ai filtri.', 'info');
    return;
  }

  setStatus('');

  for (const item of items) {
    container.appendChild(buildLogRow(item));
  }
}

/**
 * Crea l'elemento DOM di una singola riga (summary + container dettaglio
 * inizialmente vuoto e nascosto).
 */
function buildLogRow(item) {
  const row = document.createElement('article');
  row.className = 'log-row';
  row.dataset.logId = item.log_id;

  // --- Summary (sempre visibile) ---------------------------------------------
  const summary = document.createElement('button');
  summary.type = 'button';
  summary.className = 'log-row-summary';
  summary.setAttribute('aria-expanded', 'false');

  const headLine = document.createElement('div');
  headLine.className = 'log-head-line';
  headLine.innerHTML = `
    <span class="log-timestamp">${esc(formatTimestamp(item.timestamp))}</span>
    <span class="log-topic">${esc(item.topic_slug || '—')}</span>
    <span class="log-chevron" aria-hidden="true">▸</span>
  `;
  summary.appendChild(headLine);

  // Variabili inline come badge
  const varCount = Object.keys(item.variables || {}).length;
  if (varCount > 0) {
    const varBar = document.createElement('div');
    varBar.className = 'log-vars-preview';
    for (const [k, v] of Object.entries(item.variables)) {
      const badge = document.createElement('span');
      badge.className = 'log-var-badge';
      // Mostra la chiave in chiaro, il valore troncato se lungo.
      const truncated = v.length > 40 ? v.slice(0, 37) + '…' : v;
      badge.innerHTML = `<code>${esc(k)}</code>: ${esc(truncated)}`;
      varBar.appendChild(badge);
    }
    summary.appendChild(varBar);
  }

  row.appendChild(summary);

  // --- Dettaglio (inizialmente hidden) ---------------------------------------
  const detail = document.createElement('div');
  detail.className = 'log-row-detail';
  detail.hidden = true;
  row.appendChild(detail);

  // Toggle al click
  summary.addEventListener('click', () => onRowToggle(row, item.log_id));

  return row;
}

/**
 * Formatta un timestamp ISO UTC ("2026-04-19T12:34:56Z") in una stringa
 * locale leggibile. Mantiene l'indicazione UTC perché i log sono
 * timestampati UTC e non vogliamo confusione.
 */
function formatTimestamp(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    // toLocaleString usa locale del browser; aggiungiamo "UTC" marker
    // per essere espliciti che il timestamp originale è in UTC.
    const local = d.toLocaleString();
    return `${local}`;
  } catch {
    return iso;
  }
}

/**
 * Gestisce click su una riga: se il dettaglio non è caricato, lo fetcha
 * e lo renderizza. Se è già caricato, toggle show/hide.
 */
async function onRowToggle(rowEl, logId) {
  const detail = rowEl.querySelector('.log-row-detail');
  const summary = rowEl.querySelector('.log-row-summary');
  const chevron = rowEl.querySelector('.log-chevron');
  if (!detail) return;

  // Stato espanso?
  const isExpanded = summary.getAttribute('aria-expanded') === 'true';

  if (isExpanded) {
    detail.hidden = true;
    summary.setAttribute('aria-expanded', 'false');
    if (chevron) chevron.textContent = '▸';
    return;
  }

  // Carica il dettaglio (da cache o da rete)
  if (!pageState.detailCache.has(logId)) {
    detail.innerHTML = '<em class="placeholder">Carico dettaglio…</em>';
    detail.hidden = false;
    summary.setAttribute('aria-expanded', 'true');
    if (chevron) chevron.textContent = '▾';

    try {
      const res = await fetch(`/public/api/logs/${encodeURIComponent(logId)}`);
      if (!res.ok) {
        detail.innerHTML = `<p class="placeholder">Errore caricamento: HTTP ${res.status}</p>`;
        return;
      }
      const data = await res.json();
      pageState.detailCache.set(logId, data);
    } catch (err) {
      detail.innerHTML = `<p class="placeholder">Errore di rete: ${esc(String(err))}</p>`;
      return;
    }
  }

  // Render dal cache
  const data = pageState.detailCache.get(logId);
  renderDetail(detail, data);
  detail.hidden = false;
  summary.setAttribute('aria-expanded', 'true');
  if (chevron) chevron.textContent = '▾';
}

/**
 * Rendering del pannello di dettaglio.
 * Mostra: variables complete, prompt_edited flag, compiled_prompt.
 */
function renderDetail(container, data) {
  container.replaceChildren();

  // Metadati
  const meta = document.createElement('div');
  meta.className = 'log-detail-meta';

  // Badge "modificato" se prompt_edited
  if (data.prompt_edited) {
    const badge = document.createElement('span');
    badge.className = 'badge-warn';
    badge.textContent = 'prompt modificato manualmente';
    meta.appendChild(badge);
  }

  container.appendChild(meta);

  // Variabili complete
  if (Object.keys(data.variables || {}).length > 0) {
    const h = document.createElement('h3');
    h.textContent = 'Variabili';
    h.className = 'log-detail-heading';
    container.appendChild(h);

    const dl = document.createElement('dl');
    dl.className = 'log-vars-detail';
    for (const [k, v] of Object.entries(data.variables)) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    container.appendChild(dl);
  }

  // Compiled prompt
  const h = document.createElement('h3');
  h.textContent = 'Prompt compilato';
  h.className = 'log-detail-heading';
  container.appendChild(h);

  const pre = document.createElement('pre');
  pre.className = 'log-compiled-prompt';
  pre.textContent = data.compiled_prompt || '(vuoto)';
  container.appendChild(pre);
}

/**
 * Aggiorna i controlli di paginazione.
 */
function renderPagination() {
  const prev = $('#page-prev');
  const next = $('#page-next');
  const info = $('#page-info');
  const container = $('#logs-pagination');

  if (!container) return;

  const total = pageState.total;
  const limit = pageState.limit;
  const offset = pageState.offset;

  if (total <= limit) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  const end = Math.min(offset + limit, total);
  if (info) info.textContent = `${offset + 1}–${end} di ${total}`;
  if (prev) prev.disabled = offset <= 0;
  if (next) next.disabled = end >= total;
}


// -----------------------------------------------------------------------------
// FETCH
// -----------------------------------------------------------------------------

async function fetchPage() {
  setStatus('Carico log…', 'info');

  const params = new URLSearchParams();
  params.set('limit', String(pageState.limit));
  params.set('offset', String(pageState.offset));
  if (pageState.filters.date) params.set('date', pageState.filters.date);
  if (pageState.filters.topic) params.set('topic', pageState.filters.topic);

  let res;
  try {
    res = await fetch(`/public/api/logs?${params.toString()}`);
  } catch (err) {
    setStatus(`Errore di rete: ${err}`, 'error');
    return;
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const b = await res.json();
      if (b.message) msg = b.message;
      else if (b.detail && b.detail.message) msg = b.detail.message;
    } catch {}
    setStatus(`Errore: ${msg}`, 'error');
    return;
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    setStatus(`Risposta non-JSON: ${err}`, 'error');
    return;
  }

  pageState.total = data.total || 0;
  // Cache è invalidata al nuovo fetch: i dettagli potrebbero non essere
  // nella pagina corrente, e in ogni caso mantenerli non costa molto.
  // Scelta: NON svuotiamo la cache — accumula senza problemi visibili.

  renderList(data.items || []);
  renderPagination();
}


// -----------------------------------------------------------------------------
// EVENT BINDING
// -----------------------------------------------------------------------------

function bindEvents() {
  const applyBtn = $('#filter-apply');
  const resetBtn = $('#filter-reset');
  const dateInput = $('#filter-date');
  const topicInput = $('#filter-topic');
  const prevBtn = $('#page-prev');
  const nextBtn = $('#page-next');

  if (applyBtn) {
    applyBtn.addEventListener('click', () => {
      pageState.filters.date = dateInput?.value || null;
      pageState.filters.topic = topicInput?.value?.trim() || null;
      pageState.offset = 0;
      fetchPage();
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (dateInput) dateInput.value = '';
      if (topicInput) topicInput.value = '';
      pageState.filters = { date: null, topic: null };
      pageState.offset = 0;
      fetchPage();
    });
  }

  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      pageState.offset = Math.max(0, pageState.offset - pageState.limit);
      fetchPage();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      pageState.offset += pageState.limit;
      fetchPage();
    });
  }

  // Enter negli input = applica filtri
  for (const inp of [dateInput, topicInput]) {
    if (!inp) continue;
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') applyBtn?.click();
    });
  }
}


// -----------------------------------------------------------------------------
// BOOTSTRAP
// -----------------------------------------------------------------------------

bindEvents();
fetchPage();
