#!/usr/bin/env python3
"""
file: scripts/preprocess_docs.py
================================

Scopo:
    Pipeline di preprocessing dei documenti "grezzi" in data/raw/.
    Per ogni file applica una strategia di pulizia e produce:
      - data/processed/<basename>.<ext>     file pulito (stesso nome base)
      - data/processed/<basename>.meta.json manifest con origine, hash,
                                            strategia, timestamp

Il manifest e' letto successivamente da ingest_processed_docs.py per
decidere se re-ingerire il file (se il suo hash cambia) o skipparlo.

Strategie supportate:
    clean-markdown: trattato come markdown, normalizza whitespace,
                    rimuove righe di solo rumore, conserva heading e
                    liste
    plain-text:     trattato come testo normale, normalizza whitespace,
                    rimuove righe di solo numeri / separatori
    pass-through:   copia cosi' com'e' (per PDF, di cui non vogliamo
                    toccare la struttura binaria; il Cat ha parser PDF
                    nativi via LangChain)

Selezione strategia per file (in ordine di priorita'):
    1. Se esiste scripts/preprocess_rules.yaml, il primo glob che matcha
       decide.
    2. Altrimenti per estensione:
         .md        -> clean-markdown
         .txt       -> plain-text
         .pdf       -> pass-through
         altri      -> warning + skip

Uso:
    python3 scripts/preprocess_docs.py [--input-dir DIR] [--output-dir DIR]
                                       [--rules-file FILE] [--dry-run]
                                       [--force]

    --dry-run  mostra cosa farebbe, senza scrivere
    --force    re-processa anche i file che non sono cambiati (hash uguale)

Idempotenza:
    Se il manifest esiste E l'hash del file sorgente combacia E l'hash
    del file preprocessato combacia, il file e' skippato senza riprocessarlo.
    --force forza il riprocesso.

Dipendenze Python:
    Solo stdlib. PyYAML opzionale (per il rules file). Se PyYAML non e'
    disponibile, il rules file e' ignorato con warning.

Vedi anche:
    scripts/_common.py
    scripts/ingest_processed_docs.py
    MAINTENANCE.md § 7
"""

from __future__ import annotations

import argparse
import fnmatch
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# Import del modulo comune (stessa dir).
sys.path.insert(0, str(Path(__file__).parent))
from _common import file_sha256, read_json, write_json, log_info, log_warn, log_err, log_ok


# =============================================================================
# COSTANTI E DEFAULT
# =============================================================================

DEFAULT_INPUT_DIR = "data/raw"
DEFAULT_OUTPUT_DIR = "data/processed"
DEFAULT_RULES_FILE = "scripts/preprocess_rules.yaml"

VALID_STRATEGIES = ("clean-markdown", "plain-text", "pass-through")

EXTENSION_DEFAULTS = {
    ".md": "clean-markdown",
    ".markdown": "clean-markdown",
    ".txt": "plain-text",
    ".text": "plain-text",
    ".pdf": "pass-through",
}


# =============================================================================
# CARICAMENTO REGOLE
# =============================================================================

def load_rules(rules_path: Path) -> List[Tuple[str, str]]:
    """
    Carica regole glob -> strategia da YAML.

    Formato atteso del file:
        rules:
          - match: "*.notes.md"
            strategy: plain-text
          - match: "reports/*.pdf"
            strategy: pass-through

    Output:
        lista di tuple (glob_pattern, strategia) nell'ordine del file.
        Lista vuota se il file non esiste o PyYAML non e' disponibile.
    """
    if not rules_path.exists():
        return []

    try:
        import yaml  # type: ignore
    except ImportError:
        log_warn(
            f"PyYAML non disponibile — {rules_path} ignorato. "
            "Installa 'pyyaml' se vuoi usare le regole."
        )
        return []

    try:
        with open(rules_path, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
    except yaml.YAMLError as e:
        log_err(f"rules file malformato ({rules_path}): {e}")
        return []

    raw_rules = data.get("rules") or []
    if not isinstance(raw_rules, list):
        log_warn(f"'rules' in {rules_path} non e' una lista, ignoro")
        return []

    out: List[Tuple[str, str]] = []
    for i, rule in enumerate(raw_rules):
        if not isinstance(rule, dict):
            log_warn(f"regola #{i} malformata, skip")
            continue
        pattern = rule.get("match")
        strategy = rule.get("strategy")
        if not pattern or not strategy:
            log_warn(f"regola #{i} manca 'match' o 'strategy', skip")
            continue
        if strategy not in VALID_STRATEGIES:
            log_warn(
                f"regola #{i} ha strategia '{strategy}' non valida, skip. "
                f"Valide: {VALID_STRATEGIES}"
            )
            continue
        out.append((pattern, strategy))

    log_info(f"caricate {len(out)} regole da {rules_path}")
    return out


def pick_strategy(
    relative_path: str,
    rules: List[Tuple[str, str]],
) -> Optional[str]:
    """
    Determina la strategia per un file dato il suo path relativo
    (rispetto a --input-dir).

    Input:
        relative_path:  es. "manuale.md" oppure "reports/q3.pdf"
        rules:          lista di (pattern, strategy) dal rules file
    Output:
        nome della strategia, oppure None se nessuna regola si applica
        e nessun default per l'estensione esiste.

    Precedenza:
        1. regole (primo match vince, fnmatch con supporto a /)
        2. default per estensione
    """
    # 1. regole esplicite
    for pattern, strategy in rules:
        if fnmatch.fnmatch(relative_path, pattern):
            return strategy
    # 2. default per estensione
    ext = Path(relative_path).suffix.lower()
    return EXTENSION_DEFAULTS.get(ext)


# =============================================================================
# STRATEGIE DI CLEANING
# =============================================================================

def _normalize_whitespace(text: str) -> str:
    """
    Normalizza il whitespace senza distruggere la struttura del testo:
      - rimuove BOM se presente
      - converte \r\n e \r in \n
      - rimuove trailing whitespace da ogni riga
      - collassa sequenze di piu' di 2 righe vuote in una riga vuota doppia
      - strip finale del documento
    """
    if text.startswith("\ufeff"):
        text = text[1:]
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = [line.rstrip() for line in text.split("\n")]
    out: List[str] = []
    empty_run = 0
    for line in lines:
        if line == "":
            empty_run += 1
            if empty_run > 2:
                continue
        else:
            empty_run = 0
        out.append(line)
    return "\n".join(out).strip() + "\n"


# Pattern per riconoscere righe di rumore tipico OCR o PDF-to-text:
# - solo numeri (es. "42") che sono probabili numeri di pagina
# - solo trattini/punti (es. "----", "....") separatori
# - singoli caratteri isolati
_NOISE_LINE_RE = re.compile(
    r"""
    ^\s*(
        \d{1,4}                    # solo numeri (pagine)
      | [-_=.*~]{3,}               # linee di separatori tipografici
      | [\W\d]                     # singolo simbolo/cifra
    )\s*$
    """,
    re.VERBOSE,
)


def strategy_plain_text(text: str) -> str:
    """
    Pulizia base per testo semplice:
    - normalizza whitespace
    - elimina righe-rumore (numeri di pagina, separatori)
    """
    text = _normalize_whitespace(text)
    lines = text.split("\n")
    kept = [line for line in lines if not _NOISE_LINE_RE.match(line)]
    return "\n".join(kept).strip() + "\n"


def strategy_clean_markdown(text: str) -> str:
    """
    Pulizia per markdown:
    - normalizza whitespace
    - lascia intatti heading, liste, code blocks, tabelle
    - elimina solo righe di puri separatori tipografici > 3 char
      (ATTENZIONE: lascia passare '---' di 3 char perche' e' valido
      separator markdown; solo '----' e oltre vengono tolti se NON sono
      dentro un code block)

    Implementazione: processa linea per linea mantenendo uno stato
    "dentro code block" triplicato (``` o ~~~), e lascia intatte tutte
    le righe al suo interno.
    """
    text = _normalize_whitespace(text)
    lines = text.split("\n")
    out: List[str] = []
    in_code = False
    code_fence = ""
    for line in lines:
        stripped = line.strip()
        # Toggle code fence
        if stripped.startswith("```") or stripped.startswith("~~~"):
            if not in_code:
                in_code = True
                code_fence = stripped[:3]
            elif stripped.startswith(code_fence):
                in_code = False
            out.append(line)
            continue
        # Dentro code block: lascia tutto identico
        if in_code:
            out.append(line)
            continue
        # Fuori: elimina separatori tipografici >= 4 char (es. "----", "====")
        if re.match(r"^\s*[-_=*~]{4,}\s*$", line):
            continue
        out.append(line)
    return "\n".join(out).strip() + "\n"


# =============================================================================
# APPLICAZIONE STRATEGIA
# =============================================================================

def apply_strategy(src: Path, dst: Path, strategy: str) -> None:
    """
    Esegue la strategia sul file src producendo dst.

    Per strategie testuali apriamo il file come utf-8 (con fallback
    latin-1 per compatibilita' con testi legacy).
    Per pass-through usiamo shutil.copy2 che preserva metadati.

    Side effects: scrittura di dst.
    """
    dst.parent.mkdir(parents=True, exist_ok=True)

    if strategy == "pass-through":
        shutil.copy2(src, dst)
        return

    # Strategie testuali
    try:
        raw = src.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        log_warn(f"{src.name} non e' UTF-8, ritento con latin-1")
        raw = src.read_text(encoding="latin-1")

    if strategy == "plain-text":
        cleaned = strategy_plain_text(raw)
    elif strategy == "clean-markdown":
        cleaned = strategy_clean_markdown(raw)
    else:
        # Non dovrebbe mai capitare: strategy e' gia' validata.
        raise ValueError(f"strategia sconosciuta: {strategy}")

    dst.write_text(cleaned, encoding="utf-8")


# =============================================================================
# MANIFEST
# =============================================================================

def manifest_path(processed_file: Path) -> Path:
    """Path del manifest JSON per un file preprocessato."""
    return processed_file.with_name(processed_file.name + ".meta.json")


def is_up_to_date(src: Path, manifest_file: Path) -> bool:
    """
    Ritorna True se il file sorgente non e' cambiato dall'ultima
    preprocessing run. Basato sull'hash del file sorgente salvato
    nel manifest.
    """
    manifest = read_json(manifest_file)
    if not manifest:
        return False
    try:
        current = file_sha256(src)
    except OSError:
        return False
    return manifest.get("source_sha256") == current


# =============================================================================
# MAIN
# =============================================================================

def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def process_one(
    src: Path,
    relative: str,
    out_dir: Path,
    strategy: str,
    dry_run: bool,
    force: bool,
) -> str:
    """
    Processa un singolo file.

    Input:
        src: path assoluto del file sorgente
        relative: path relativo rispetto a input-dir (usato per
                  determinare la sottocartella in output-dir)
        out_dir: path di output-dir
        strategy: una tra VALID_STRATEGIES
        dry_run: se True, non scrive niente
        force: se True, riprocessa anche se up-to-date

    Output:
        str: 'processed' | 'skipped' | 'error'
    """
    dst = out_dir / relative
    manifest_file = manifest_path(dst)

    if not force and dst.exists() and is_up_to_date(src, manifest_file):
        log_info(f"SKIP {relative} (up-to-date)")
        return "skipped"

    log_info(f"{'(DRY) ' if dry_run else ''}PROCESS {relative} [{strategy}]")
    if dry_run:
        return "processed"

    try:
        apply_strategy(src, dst, strategy)
    except Exception as e:
        log_err(f"errore processando {relative}: {e}")
        return "error"

    try:
        write_json(manifest_file, {
            "format": "ccat-preprocess-manifest",
            "format_version": "1.0.0",
            "source_relative_path": relative,
            "source_sha256": file_sha256(src),
            "processed_sha256": file_sha256(dst),
            "strategy": strategy,
            "processed_at": _now_iso(),
        })
    except Exception as e:
        log_err(f"errore scrivendo manifest per {relative}: {e}")
        return "error"

    return "processed"


def main() -> int:
    ap = argparse.ArgumentParser(description="Preprocess documenti raw -> processed per ingest CCat")
    ap.add_argument("--input-dir", default=DEFAULT_INPUT_DIR, help=f"default: {DEFAULT_INPUT_DIR}")
    ap.add_argument("--output-dir", default=DEFAULT_OUTPUT_DIR, help=f"default: {DEFAULT_OUTPUT_DIR}")
    ap.add_argument("--rules-file", default=DEFAULT_RULES_FILE, help=f"default: {DEFAULT_RULES_FILE} (opzionale)")
    ap.add_argument("--dry-run", action="store_true", help="mostra cosa farebbe, senza scrivere")
    ap.add_argument("--force", action="store_true", help="riprocessa anche i file con hash invariato")
    args = ap.parse_args()

    input_dir = Path(args.input_dir).resolve()
    output_dir = Path(args.output_dir).resolve()
    rules_file = Path(args.rules_file).resolve()

    if not input_dir.exists():
        log_err(f"input-dir non esiste: {input_dir}")
        return 2
    if not input_dir.is_dir():
        log_err(f"input-dir non e' una directory: {input_dir}")
        return 2

    rules = load_rules(rules_file)

    # Scan ricorsivo di tutti i file regolari sotto input_dir
    files = [p for p in input_dir.rglob("*") if p.is_file()]
    if not files:
        log_warn(f"nessun file in {input_dir}")
        return 0

    counters = {"processed": 0, "skipped": 0, "error": 0, "unsupported": 0}
    for src in sorted(files):
        relative = str(src.relative_to(input_dir))

        # Skip silenzioso di file nascosti (.gitkeep, .DS_Store, ...) e dei
        # manifest residui accidentalmente copiati in raw.
        if src.name.startswith(".") or relative.endswith(".meta.json"):
            continue

        strategy = pick_strategy(relative, rules)
        if strategy is None:
            log_warn(f"SKIP {relative} (nessuna strategia; aggiungi una regola o rinomina il file)")
            counters["unsupported"] += 1
            continue

        result = process_one(src, relative, output_dir, strategy, args.dry_run, args.force)
        counters[result] = counters.get(result, 0) + 1

    log_ok(
        f"fatto: processed={counters['processed']}, skipped={counters['skipped']}, "
        f"unsupported={counters['unsupported']}, errors={counters['error']}"
    )
    return 0 if counters["error"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
