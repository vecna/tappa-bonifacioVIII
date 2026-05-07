/**
 * =============================================================================
 * file: topic-loader.js
 * =============================================================================
 *
 * Scopo:
 *   Orchestrazione del caricamento dei topic del dominio:
 *     1. Carica domain/list.yaml (indice degli slug).
 *     2. Per ogni slug, carica domain/<slug>/topic.yaml.
 *     3. Valida ogni topic contro lo schema di TAPPA1 § 4.3.
 *     4. Scarta i topic invalidi, li registra in un array di errori.
 *     5. Ritorna {topics: [valid...], errors: [{slug, reason}...]}.
 *
 *   La UI mostra i topic validi nel dropdown e quelli scartati nel
 *   pannello warning.
 *
 * Fase:
 *   Una volta al bootstrap (app.js chiama loadAllTopics dopo initUI).
 *
 * Invocato da:
 *   app.js
 *
 * I/O:
 *   - fetch di /domain/list.yaml
 *   - fetch di /domain/<slug>/topic.yaml per ogni slug
 *
 * Dipendenze:
 *   yaml-loader.js (loadYaml)
 *
 * Filosofia della validazione:
 *   "Fail soft per il singolo topic, fail loud per l'utente":
 *   un topic con YAML rotto non blocca gli altri, ma appare nel
 *   pannello errori con il motivo dell'esclusione, così l'operatore
 *   sa che qualcosa va aggiustato.
 *
 * Vedi anche:
 *   TAPPA1 § 4          (schema YAML completo)
 *   TAPPA1 § 4.3        (regole di validazione)
 *   ui.js               (consumer: renderTopicSelector, renderYamlErrors)
 * =============================================================================
 */

import { loadYaml, YamlLoadError } from './yaml-loader.js';


/**
 * Regex per identificatori di variabile validi come template Nunjucks.
 * Pattern: identificatore Python/JS standard.
 * Vedi TAPPA1 § 4.3.
 */
const VARNAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;


/**
 * Valida un oggetto topic contro lo schema di progetto.
 *
 * Fase: chiamata da loadAllTopics per ogni topic caricato.
 *
 * Input:
 *   topic:         object   - topic parsato dallo YAML
 *   expectedSlug:  string   - slug atteso (nome della cartella)
 *
 * Output:
 *   null          se valido (il topic può essere mostrato)
 *   string        motivo dell'invalidità (leggibile dall'utente,
 *                 mostrato nel pannello warning)
 *
 * Side effects: nessuno (validazione pura).
 *
 * Post-condizioni se ritorna null:
 *   topic.name, topic.slug, topic.version, topic.description, topic.prompt
 *     sono stringhe non vuote (tranne versione, stringa qualsiasi)
 *   topic.slug === expectedSlug
 *   topic.tags è un array (possibilmente vuoto) — normalizzato
 *   topic.variables è un array di oggetti con name e description valide
 *   ogni variable ha placeholder e default come stringhe (normalizzate)
 */
function validateTopic(topic, expectedSlug) {
  // Il topic deve essere almeno un oggetto non-null.
  if (!topic || typeof topic !== 'object') {
    return 'il file YAML non contiene un oggetto valido';
  }

  // Campi stringa obbligatori e non vuoti.
  const requiredStrings = ['name', 'description', 'prompt'];
  for (const field of requiredStrings) {
    if (typeof topic[field] !== 'string' || topic[field].trim() === '') {
      return `campo '${field}' mancante o vuoto`;
    }
  }

  // version: qualsiasi stringa. Non forziamo semver nella v1.
  if (typeof topic.version !== 'string' || topic.version.trim() === '') {
    return `campo 'version' mancante o vuoto`;
  }

  // slug: deve esserci E coincidere con la cartella.
  if (typeof topic.slug !== 'string') {
    return `campo 'slug' mancante`;
  }
  if (topic.slug !== expectedSlug) {
    return `slug '${topic.slug}' non coincide con la cartella '${expectedSlug}'`;
  }

  // tags: opzionale. Se presente deve essere array di stringhe.
  // Normalizziamo mancante → [].
  if (topic.tags === undefined || topic.tags === null) {
    topic.tags = [];
  } else if (!Array.isArray(topic.tags) || topic.tags.some(t => typeof t !== 'string')) {
    return `'tags' deve essere una lista di stringhe`;
  }

  // variables: obbligatorio come campo, ma può essere [] (nessuna variabile).
  if (!Array.isArray(topic.variables)) {
    return `'variables' deve essere una lista (eventualmente vuota)`;
  }
  for (let i = 0; i < topic.variables.length; i++) {
    const err = validateVariable(topic.variables[i], i);
    if (err) return err;
  }

  return null; // valido
}


/**
 * Valida una singola variable del topic.
 * Helper interno chiamato da validateTopic.
 *
 * Side effects:
 *   Normalizza placeholder e default a stringa se mancanti (mutazione).
 *
 * Input:
 *   v:      object - la variable
 *   index:  number - indice nella lista, per messaggi d'errore chiari
 *
 * Output:
 *   null se valida, string col motivo altrimenti
 */
function validateVariable(v, index) {
  if (!v || typeof v !== 'object') {
    return `variable #${index + 1}: non è un oggetto`;
  }

  // name: obbligatorio, identificatore template valido.
  if (typeof v.name !== 'string' || !VARNAME_RE.test(v.name)) {
    return `variable #${index + 1}: 'name' mancante o non è un identificatore valido (lettere/cifre/underscore, non inizia con cifra)`;
  }

  // description: obbligatoria, anche se breve.
  if (typeof v.description !== 'string' || v.description.trim() === '') {
    return `variable '${v.name}': 'description' mancante o vuota`;
  }

  // placeholder e default: opzionali. Normalizziamo a "".
  if (v.placeholder === undefined || v.placeholder === null) v.placeholder = '';
  if (v.default === undefined || v.default === null) v.default = '';

  if (typeof v.placeholder !== 'string') {
    return `variable '${v.name}': 'placeholder' deve essere stringa`;
  }
  if (typeof v.default !== 'string') {
    return `variable '${v.name}': 'default' deve essere stringa`;
  }

  return null;
}


/**
 * Carica tutti i topic del dominio.
 *
 * Fase: una volta, dopo il bootstrap UI (app.js).
 *
 * Input: nessuno.
 *
 * Output:
 *   Promise<{topics: Array, errors: Array}>
 *     topics: lista di topic validi, pronti per il dropdown e per la
 *             selezione utente (ogni oggetto mantiene tutti i campi
 *             originali: name, slug, version, description, tags,
 *             prompt, variables).
 *     errors: lista di {slug, reason} per i topic scartati.
 *
 * Side effects: una fetch per list.yaml + una per ogni topic.
 *
 * Comportamento in caso di errori:
 *   - list.yaml non caricabile: ritorna {topics: [], errors: [{slug: '(list.yaml)', reason: ...}]}
 *     così la UI mostra il problema senza crashare.
 *   - list.yaml vuoto / malformato: idem.
 *   - singolo topic.yaml non caricabile: quel topic finisce negli errors
 *     ma gli altri procedono.
 *   - topic.yaml invalido: finisce negli errors con la reason dello
 *     schema validator.
 *
 *   Il caricamento dei singoli topic è parallelo (Promise.all): se tutti
 *   sono lenti, ci mettiamo il tempo del più lento, non la somma.
 */
export async function loadAllTopics() {
  const errors = [];

  // ---------------------------------------------------------------------------
  // Caricamento list.yaml
  // ---------------------------------------------------------------------------
  let list;
  try {
    list = await loadYaml('/domain/list.yaml');
  } catch (err) {
    errors.push({
      slug: '(list.yaml)',
      reason: err instanceof YamlLoadError ? err.message : String(err),
    });
    return { topics: [], errors };
  }

  // Lista vuota: legale (zero topic), niente errori.
  if (!list || !Array.isArray(list.topics)) {
    errors.push({
      slug: '(list.yaml)',
      reason: `struttura inattesa: mi aspetto "topics: [...]"`,
    });
    return { topics: [], errors };
  }

  // De-dup degli slug mantenendo l'ordine (TAPPA1 § 4.1).
  const seen = new Set();
  const slugs = [];
  for (const s of list.topics) {
    if (typeof s !== 'string') {
      errors.push({ slug: '(list.yaml)', reason: `slug non-stringa ignorato: ${s}` });
      continue;
    }
    if (seen.has(s)) continue;
    seen.add(s);
    slugs.push(s);
  }

  // ---------------------------------------------------------------------------
  // Caricamento parallelo dei singoli topic
  // ---------------------------------------------------------------------------
  const results = await Promise.all(
    slugs.map(async (slug) => {
      try {
        const topic = await loadYaml(`/domain/${encodeURIComponent(slug)}/topic.yaml`);
        const invalidReason = validateTopic(topic, slug);
        if (invalidReason) {
          return { ok: false, slug, reason: invalidReason };
        }
        return { ok: true, topic };
      } catch (err) {
        const reason = err instanceof YamlLoadError ? err.message : String(err);
        return { ok: false, slug, reason };
      }
    })
  );

  // Separa validi e invalidi, preservando l'ordine di list.yaml.
  const topics = [];
  for (const r of results) {
    if (r.ok) topics.push(r.topic);
    else errors.push({ slug: r.slug, reason: r.reason });
  }

  return { topics, errors };
}
