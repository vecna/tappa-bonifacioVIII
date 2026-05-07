/**
 * =============================================================================
 * file: yaml-loader.js
 * =============================================================================
 *
 * Scopo:
 *   Wrapper minimale per caricare file YAML via fetch e parsarli con
 *   js-yaml. Converte un URL in un oggetto JS. Gestisce errori in modo
 *   uniforme.
 *
 * Fase:
 *   Chiamato in preflight (una volta, al bootstrap) da topic-loader.js
 *   per caricare domain/list.yaml e i singoli domain/<slug>/topic.yaml.
 *
 * Invocato da:
 *   topic-loader.js
 *
 * I/O:
 *   - fetch GET sull'URL passato (serviti come statici da nginx,
 *     vedere nginx/conf.d/site.conf: location /domain/)
 *   - nessuna scrittura
 *
 * Dipendenze:
 *   window.jsyaml (caricato via <script> in index.html, vedi
 *   frontend/assets/vendor/js-yaml.min.js)
 *
 * Sicurezza:
 *   jsyaml.load con opzioni di default supporta "safe load" (niente
 *   istanziazione di tipi JS arbitrari dallo YAML). Gli YAML sono
 *   content editato manualmente lato host, non user-uploaded, quindi
 *   non c'è superficie di attacco.
 *
 * Vedi anche:
 *   topic-loader.js          (consumer)
 *   TAPPA1 § 4               (schema YAML)
 *   assets/vendor/README.md  (versione js-yaml)
 * =============================================================================
 */


/**
 * Classe d'errore dedicata per distinguere problemi di caricamento YAML
 * da altri errori (es. programmatic bug).
 *
 * `cause` (come da pattern Error standard in ES2022) contiene l'errore
 * originale (network, parse) per debug.
 */
export class YamlLoadError extends Error {
  constructor(message, { url, cause } = {}) {
    super(message);
    this.name = 'YamlLoadError';
    this.url = url;
    if (cause) this.cause = cause;
  }
}


/**
 * Carica un file YAML e lo ritorna come oggetto JavaScript.
 *
 * Fase: preflight, una volta per URL.
 *
 * Input:
 *   url: string - path assoluto (es. "/domain/list.yaml"). Relativi
 *                 sconsigliati: si risolvono rispetto alla pagina
 *                 corrente, che può essere /, /logs, /about — ambiguo.
 *
 * Output:
 *   Promise<object> - contenuto YAML parsato. Null/undefined se il YAML
 *                     è vuoto (evento raro ma legale in YAML).
 *
 * Side effects:
 *   Una richiesta HTTP.
 *
 * Errori (tutti YamlLoadError):
 *   - url non raggiungibile o HTTP status != 2xx
 *   - parse YAML fallito (sintassi errata)
 *
 * Cache:
 *   Usa la default cache HTTP del browser. nginx è configurato per
 *   servire i file in /domain/ con Cache-Control: no-store, quindi
 *   modifiche ai YAML sono visibili al prossimo reload. Vedi nginx
 *   location /domain/.
 */
export async function loadYaml(url) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-store' });
  } catch (err) {
    // Tipicamente network error (offline, DNS, CORS). fetch lancia
    // TypeError in questi casi.
    throw new YamlLoadError(`Impossibile raggiungere ${url}`, { url, cause: err });
  }

  if (!response.ok) {
    throw new YamlLoadError(
      `HTTP ${response.status} ${response.statusText} su ${url}`,
      { url }
    );
  }

  const text = await response.text();

  try {
    return window.jsyaml.load(text);
  } catch (err) {
    throw new YamlLoadError(
      `YAML non valido in ${url}: ${err.message || err}`,
      { url, cause: err }
    );
  }
}
