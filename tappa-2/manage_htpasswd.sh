#!/usr/bin/env bash
# =============================================================================
# scripts/manage_htpasswd.sh
# =============================================================================
#
# Scopo:
#   Gestisce il file nginx/auth/.htpasswd usato da nginx per proteggere
#   con Basic Auth tutte le route "non pubbliche" del progetto (in
#   particolare /admin e /docs del core CCat).
#
#   Non richiede `apache2-utils` / `httpd-tools` installati sull'host:
#   usa un container httpd:2.4-alpine temporaneo per invocare
#   `htpasswd`. L'unico prerequisito è Docker.
#
# Fase:
#   Eseguito a mano dall'operatore al primo setup (SETUP.md § 4)
#   e quando servono modifiche credenziali (MAINTENANCE.md § 5).
#
# Utilizzo:
#   bash scripts/manage_htpasswd.sh add <username>
#   bash scripts/manage_htpasswd.sh remove <username>
#   bash scripts/manage_htpasswd.sh list
#   bash scripts/manage_htpasswd.sh reset
#   bash scripts/manage_htpasswd.sh help
#
# Output:
#   nginx/auth/.htpasswd (bcrypt hashes)
#
# Note implementative:
#   - bcrypt (-B) invece di MD5 perché più lento da brute-forzare.
#   - Prima volta: htpasswd -Bc (create). Successive: htpasswd -B
#     (append/update) per non cancellare gli altri utenti.
#   - nginx rilegge .htpasswd a ogni richiesta, nessun reload richiesto.
#
# Vedere anche:
#   SETUP.md § 4             (primo uso)
#   MAINTENANCE.md § 5       (operazioni ricorrenti)
#   TAPPA1_addendum § A3     (razionale della scelta)
#
# =============================================================================

# Fallisci subito su errori non gestiti, variabili non definite, pipe
# con un passo fallito.
set -euo pipefail


# -----------------------------------------------------------------------------
# CONFIGURAZIONE
# -----------------------------------------------------------------------------

# Directory radice del progetto (il repo root, una directory su rispetto
# a scripts/). Risolta in modo indipendente dalla cwd da cui viene
# lanciato lo script.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Path relativi del file auth, lato host e lato container temporaneo.
AUTH_DIR_HOST="${REPO_ROOT}/nginx/auth"
HTPASSWD_HOST="${AUTH_DIR_HOST}/.htpasswd"
AUTH_DIR_CONTAINER="/auth"
HTPASSWD_CONTAINER="${AUTH_DIR_CONTAINER}/.htpasswd"

# Immagine httpd usata per invocare htpasswd. Allineata a .env per
# coerenza, con fallback al default nel caso non si sia in un contesto
# compose (es. script eseguito fuori dal repo).
HTTPD_IMAGE_TAG="${HTTPD_IMAGE_TAG:-2.4-alpine}"
HTTPD_IMAGE="httpd:${HTTPD_IMAGE_TAG}"


# -----------------------------------------------------------------------------
# FUNZIONI DI UTILITÀ
# -----------------------------------------------------------------------------

# Stampa un messaggio di errore su stderr e termina con exit code 1.
# Input: $1 = messaggio.
die() {
    echo "ERRORE: $1" >&2
    exit 1
}

# Stampa help ed esempi. Chiamata dal comando "help" o su uso scorretto.
usage() {
    cat <<'EOF'
Gestione credenziali Basic Auth per /admin e /docs del core CCat.

Uso:
  bash scripts/manage_htpasswd.sh <comando> [args]

Comandi:
  add <username>       Aggiunge o aggiorna un utente. Password chiesta
                       interattivamente.
  remove <username>    Rimuove un utente dal file .htpasswd.
  list                 Elenca gli username presenti in .htpasswd.
  reset                Cancella completamente .htpasswd. Distruttivo.
  help                 Mostra questo messaggio.

Esempi:
  bash scripts/manage_htpasswd.sh add admin
  bash scripts/manage_htpasswd.sh list
  bash scripts/manage_htpasswd.sh remove bob

Prerequisiti:
  Docker installato e in esecuzione.

Il file risultante è nginx/auth/.htpasswd (in .gitignore).
EOF
}

# Verifica che Docker sia disponibile. Fallisce subito altrimenti:
# non ha senso provare a far partire un container se il daemon non c'è.
require_docker() {
    command -v docker >/dev/null 2>&1 \
        || die "Docker non trovato nel PATH. Installalo prima."
    docker info >/dev/null 2>&1 \
        || die "Docker è installato ma il daemon non risponde. Avvialo prima."
}

# Assicura che la directory di auth esista.
ensure_auth_dir() {
    mkdir -p "${AUTH_DIR_HOST}"
}

# Esegue htpasswd in un container httpd temporaneo.
# Input: argomenti passati direttamente a htpasswd.
#        L'opzione -i (input da stdin) va preferita in contesti dove
#        non c'è TTY. Qui usiamo -B interattivo (-B prompt).
# Side effects: modifica ${HTPASSWD_HOST} tramite il bind mount.
run_htpasswd() {
    # --rm per auto-pulizia, -i -t per poter digitare la password
    # interattivamente quando richiesta.
    docker run --rm -i -t \
        -v "${AUTH_DIR_HOST}:${AUTH_DIR_CONTAINER}" \
        "${HTTPD_IMAGE}" \
        htpasswd "$@"
}


# -----------------------------------------------------------------------------
# COMANDI
# -----------------------------------------------------------------------------

# Comando: add <username>
# Aggiunge un utente o aggiorna la password di uno esistente.
# Side effects: crea o modifica ${HTPASSWD_HOST}.
cmd_add() {
    local username="${1:-}"
    [[ -n "${username}" ]] || die "Username mancante. Uso: add <username>"

    ensure_auth_dir

    if [[ ! -f "${HTPASSWD_HOST}" ]]; then
        # Prima volta: -c crea il file. -B usa bcrypt.
        echo "Creo ${HTPASSWD_HOST} con utente '${username}'..."
        run_htpasswd -Bc "${HTPASSWD_CONTAINER}" "${username}"
    else
        # File esistente: -B bcrypt, no -c (altrimenti cancella gli altri).
        echo "Aggiungo/aggiorno utente '${username}' in ${HTPASSWD_HOST}..."
        run_htpasswd -B "${HTPASSWD_CONTAINER}" "${username}"
    fi

    echo "Fatto. nginx rilegge .htpasswd a ogni richiesta, nessun reload necessario."
}

# Comando: remove <username>
# Rimuove un utente dal file.
cmd_remove() {
    local username="${1:-}"
    [[ -n "${username}" ]] || die "Username mancante. Uso: remove <username>"

    [[ -f "${HTPASSWD_HOST}" ]] || die "File ${HTPASSWD_HOST} non esiste."

    echo "Rimuovo utente '${username}' da ${HTPASSWD_HOST}..."
    # htpasswd -D elimina l'utente specificato.
    run_htpasswd -D "${HTPASSWD_CONTAINER}" "${username}"

    echo "Fatto."
}

# Comando: list
# Elenca gli username presenti nel file. Non mostra gli hash.
cmd_list() {
    if [[ ! -f "${HTPASSWD_HOST}" ]]; then
        echo "(Nessun utente: ${HTPASSWD_HOST} non esiste.)"
        return 0
    fi

    # Il formato è "username:hash" per riga. Estraiamo il primo campo.
    echo "Utenti in ${HTPASSWD_HOST}:"
    cut -d: -f1 "${HTPASSWD_HOST}" | sed 's/^/  - /'
}

# Comando: reset
# Cancella completamente il file. Operazione distruttiva: chiede conferma.
cmd_reset() {
    if [[ ! -f "${HTPASSWD_HOST}" ]]; then
        echo "(Niente da fare: ${HTPASSWD_HOST} non esiste.)"
        return 0
    fi

    read -r -p "Sei sicuro di voler cancellare tutti gli utenti? [y/N] " reply
    if [[ "${reply}" =~ ^[Yy]$ ]]; then
        rm -f "${HTPASSWD_HOST}"
        echo "File .htpasswd eliminato. Rigenera con 'add <username>'."
    else
        echo "Annullato."
    fi
}


# -----------------------------------------------------------------------------
# DISPATCH
# -----------------------------------------------------------------------------

main() {
    local cmd="${1:-help}"
    shift || true

    case "${cmd}" in
        add)    require_docker; cmd_add "$@"    ;;
        remove) require_docker; cmd_remove "$@" ;;
        list)                   cmd_list        ;;
        reset)                  cmd_reset       ;;
        help|-h|--help)         usage           ;;
        *)
            usage
            die "Comando sconosciuto: ${cmd}"
            ;;
    esac
}

main "$@"
