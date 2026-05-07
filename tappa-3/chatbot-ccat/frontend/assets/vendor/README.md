# Vendor libraries

Librerie terze parti servite localmente (vincolo di progetto: nessun CDN).
Aggiornate manualmente. Non modificare i file sorgenti qui.

## Contenuto

| File | Versione | Licenza | Upstream |
|---|---|---|---|
| `js-yaml.min.js`   | 4.1.1 | MIT | https://github.com/nodeca/js-yaml |
| `nunjucks.min.js`  | 3.2.4 | BSD-2-Clause | https://github.com/mozilla/nunjucks |

Le licenze complete sono nei file `*.LICENSE` accanto ai sorgenti.

## Come aggiornare

```bash
# In una cartella temporanea
npm install js-yaml@latest nunjucks@latest

# Copiare:
# - node_modules/js-yaml/dist/js-yaml.min.js
# - node_modules/js-yaml/LICENSE           → js-yaml.LICENSE
# - node_modules/nunjucks/browser/nunjucks.min.js
# - node_modules/nunjucks/LICENSE          → nunjucks.LICENSE

# Aggiornare la tabella versioni qui sopra.
```

## Note di utilizzo

- `js-yaml.min.js` espone il globale `window.jsyaml`.
- `nunjucks.min.js` espone il globale `window.nunjucks` (versione full,
  con `Environment` e `compile`/`renderString` a runtime — serve per
  compilare template arrivati da YAML a runtime).

I moduli ES del progetto accedono a queste librerie via `window.jsyaml`
e `window.nunjucks`. I tag `<script>` che le caricano sono sincroni e
precedono il modulo `app.js` nell'HTML.
