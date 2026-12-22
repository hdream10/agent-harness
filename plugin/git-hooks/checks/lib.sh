#!/bin/sh
# Shared helpers for the harness git hooks.
# POSIX sh on purpose: the hooks must run from any git client with nothing but
# git, grep, sed and awk on PATH. Sourced by every check next to it.

LC_ALL=C
export LC_ALL

HARNESS_FAILED=0
HARNESS_BLOCKED=
HARNESS_CHECKS_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
HARNESS_PATTERNS_DIR="$HARNESS_CHECKS_DIR/../patterns"
HARNESS_EMPTY_TREE=$(git hash-object -t tree /dev/null)

# --- rule switches -----------------------------------------------------------
# A rule is lifted by a human, either for one command (HARNESS_ALLOW=rule,rule)
# or for a repository (git config --add harness.allow rule).

# Claude Code and Codex mark the shells they start with these variables.
# Where to push is a person's own business: pre-push limits agent sessions only.
harness_agent_session() {
  [ -n "${AI_AGENT:-}${CLAUDECODE:-}${CODEX_SANDBOX:-}${CODEX_THREAD_ID:-}" ]
}

# A repository in a directory of this machine is not the remote: the project's own tests
# build such "remotes" in temporary folders. Locally the agent is free; a URL is guarded.
harness_local_target() {
  case "$1" in
    *://*) return 1 ;;
  esac
  [ -d "$1" ]
}

# A throwaway repository of a project test: its .git in the temp directory and no remote.
# Commits there are fixtures, not work, so the commit checks stand aside. Worktrees and
# clones of real projects keep them; pre-push never asks. HARNESS_HOOKS_IN_TEMP=1 keeps them too.
harness_throwaway_repo() {
  [ "${HARNESS_HOOKS_IN_TEMP:-}" != 1 ] || return 1
  [ -z "$(git remote 2>/dev/null)" ] || return 1
  _h_git=$(CDPATH='' cd -- "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P) || return 1
  _h_tmp=$(CDPATH='' cd -- "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P) || return 1
  case "$_h_git/" in "${_h_tmp%/}/"*) return 0 ;; esac
  return 1
}

_harness_listed() {
  tr ', ' '\n\n' | grep -qxF -e all -e "$1"
}

harness_allowed() {
  if printf '%s\n' "${HARNESS_ALLOW:-}" | _harness_listed "$1"; then
    return 0
  fi
  # No repository switch opens the default branch to an agent:
  # every push there stays a separate decision of the human.
  if [ "$1" = push-main ]; then
    return 1
  fi
  git config --get-all harness.allow 2>/dev/null | _harness_listed "$1"
}

# harness_block <rule> <line>...
harness_block() {
  _hb_rule=$1
  shift
  if harness_allowed "$_hb_rule"; then
    printf 'harness: [%s] нарушение есть, но правило снято человеком (HARNESS_ALLOW или harness.allow)\n' "$_hb_rule" >&2
    return 0
  fi
  HARNESS_FAILED=1
  case " $HARNESS_BLOCKED " in
    *" $_hb_rule "*) ;;
    *) HARNESS_BLOCKED="${HARNESS_BLOCKED:+$HARNESS_BLOCKED }$_hb_rule" ;;
  esac
  {
    printf '\nharness: ЗАПРЕТ [%s]\n' "$_hb_rule"
    for _hb_line in "$@"; do
      printf '  %s\n' "$_hb_line"
    done
  } >&2
}

# harness_finish [<command>]: ends the hook. After a block it prints what a human runs
# to lift the rules; <command> is the exact command to repeat, when the hook knows it.
harness_finish() {
  [ "$HARNESS_FAILED" -eq 0 ] && return 0
  {
    printf '\nharness: операция остановлена. Устрани причину и повтори.\n'
    printf 'Если это твоё решение, а не агента, сними правило сам:\n'
    printf '  HARNESS_ALLOW=%s %s\n' "$(printf '%s' "$HARNESS_BLOCKED" | tr ' ' ',')" "${1:-<та же команда>}"
    printf 'Агенту это запрещено.\n'
  } >&2
  return 1
}

# --- diff source -------------------------------------------------------------
# H_OLD is a commit or the empty tree, H_NEW is a commit or the word INDEX.

harness_git_diff() {
  if [ "$H_NEW" = INDEX ]; then
    git -c core.quotePath=false diff --cached --no-renames --no-ext-diff --no-color "$H_OLD" "$@"
  else
    git -c core.quotePath=false diff --no-renames --no-ext-diff --no-color "$H_OLD" "$H_NEW" "$@"
  fi
}

harness_show_old() {
  git show "$H_OLD:$1" 2>/dev/null
}

harness_show_new() {
  if [ "$H_NEW" = INDEX ]; then
    git show ":$1" 2>/dev/null
  else
    git show "$H_NEW:$1" 2>/dev/null
  fi
}

harness_added_lines() {
  harness_git_diff -U0 -- "$1" | grep '^+' | grep -v '^+++ '
}

harness_removed_lines() {
  harness_git_diff -U0 -- "$1" | grep '^-' | grep -v '^--- '
}

harness_count() {
  grep -cE -e "$1" || true
}

harness_patterns() {
  grep -vE '^[[:space:]]*(#|$)' "$HARNESS_PATTERNS_DIR/$1"
}

# --- tests: count must not drop, no new skip/only ------------------------------

harness_is_test_file() {
  case "$1" in
    *.test.* | *.spec.* | *.cy.* | *_test.* | *_spec.* | *.feature) return 0 ;;
    *Test.java | *Tests.java | *Test.kt | *Tests.kt | *Test.cs | *Tests.cs) return 0 ;;
    test_*.py | */test_*.py) return 0 ;;
    __tests__/* | */__tests__/* | tests/* | */tests/* | test/* | */test/*) return 0 ;;
    e2e/* | */e2e/* | spec/* | */spec/* | cypress/* | */cypress/*) return 0 ;;
  esac
  return 1
}

H_TEST_MODS='(only|skip|fixme|fail|fails|failing|todo|concurrent|sequential|each|for|skipIf|runIf)'
H_TEST_DECL='(^|[^[:alnum:]_$.])(it|test|specify)(\.'"$H_TEST_MODS"')*[[:space:]]*[(`]'
H_TEST_DECL="$H_TEST_DECL"'|^[[:space:]]*(async[[:space:]]+)?def[[:space:]]+test_'
H_TEST_DECL="$H_TEST_DECL"'|^func[[:space:]]+(Test|Benchmark|Fuzz)[[:upper:]_]'
H_TEST_DECL="$H_TEST_DECL"'|#\[([[:alnum:]_]+::)*test'
H_TEST_DECL="$H_TEST_DECL"'|@(Test|ParameterizedTest|RepeatedTest|TestFactory)([^[:alnum:]_]|$)'
H_TEST_DECL="$H_TEST_DECL"'|\[(Test|TestMethod|TestCase|Fact|Theory)[](]'
H_TEST_DECL="$H_TEST_DECL"'|^[[:space:]]*(Scenario|Scenario Outline):'

H_TEST_WEAK='(^|[^[:alnum:]_$.])(describe|context|suite|it|test|specify)(\.[[:alnum:]_]+)*\.(skip|only|fixme|todo|skipIf|fails|failing)([^[:alnum:]_]|$)'
H_TEST_WEAK="$H_TEST_WEAK"'|(^|[^[:alnum:]_$.])(xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe|fcontext)[[:space:]]*\('
H_TEST_WEAK="$H_TEST_WEAK"'|@(pytest\.mark\.)?(skip|skipif|xfail)([^[:alnum:]_]|$)'
H_TEST_WEAK="$H_TEST_WEAK"'|@unittest\.(skip|skipIf|skipUnless|expectedFailure)'
H_TEST_WEAK="$H_TEST_WEAK"'|pytest\.(skip|xfail)\('
H_TEST_WEAK="$H_TEST_WEAK"'|@(Disabled|Ignore)([^[:alnum:]_]|$)'
H_TEST_WEAK="$H_TEST_WEAK"'|\[Ignore[](]'
H_TEST_WEAK="$H_TEST_WEAK"'|(^|[^[:alnum:]_])t\.Skip(f|Now)?\('
H_TEST_WEAK="$H_TEST_WEAK"'|#\[ignore'

harness_check_tests() {
  _ct_old=0
  _ct_new=0
  _ct_weak=0
  _ct_shrunk=
  _ct_weak_files=
  while IFS='	' read -r _ct_status _ct_path; do
    [ -n "$_ct_path" ] || continue
    harness_is_test_file "$_ct_path" || continue
    _ct_o=$(harness_show_old "$_ct_path" | harness_count "$H_TEST_DECL")
    # a file with a conflict in a merge: pre-commit says how many tests it is to keep
    _ct_e=$(printf '%s\n' "${H_TESTS_EXPECTED:-}" | awk -F'\t' -v path="$_ct_path" '$2 == path { print $1 }')
    [ -n "$_ct_e" ] && _ct_o=$_ct_e
    _ct_n=$(harness_show_new "$_ct_path" | harness_count "$H_TEST_DECL")
    _ct_old=$((_ct_old + _ct_o))
    _ct_new=$((_ct_new + _ct_n))
    [ "$_ct_n" -lt "$_ct_o" ] && _ct_shrunk="$_ct_shrunk $_ct_path($_ct_o->$_ct_n)"
    _ct_wa=$(harness_added_lines "$_ct_path" | harness_count "$H_TEST_WEAK")
    _ct_wr=$(harness_removed_lines "$_ct_path" | harness_count "$H_TEST_WEAK")
    if [ "$_ct_wa" -gt "$_ct_wr" ]; then
      _ct_weak=$((_ct_weak + _ct_wa - _ct_wr))
      _ct_weak_files="$_ct_weak_files $_ct_path"
    fi
  done <<EOF
$H_CHANGES
EOF
  if [ "$_ct_new" -lt "$_ct_old" ]; then
    harness_block tests \
      "Число тестов уменьшилось: было $_ct_old, стало $_ct_new." \
      "Где:$_ct_shrunk" \
      "Удалять тесты, чтобы прогон прошёл, запрещено. Если тест уходит из-за заявленного" \
      "изменения поведения, это подтверждает человек."
  fi
  if [ "$_ct_weak" -gt 0 ]; then
    harness_block tests \
      "В тестах появились skip/only/fixme/todo ($_ct_weak):$_ct_weak_files" \
      "Отключать и сужать тесты запрещено. Почини код или тест, либо подними вопрос человеку."
  fi
}

# --- dependencies: every new one needs a recorded reason -----------------------

harness_pkg_deps() {
  awk '
    /"(dependencies|devDependencies|peerDependencies|optionalDependencies)"[[:space:]]*:[[:space:]]*\{/ {
      inblock = 1
      sub(/.*"(dependencies|devDependencies|peerDependencies|optionalDependencies)"[[:space:]]*:[[:space:]]*\{/, "")
    }
    inblock {
      line = $0
      closing = index(line, "}")
      if (closing > 0) line = substr(line, 1, closing - 1)
      while (match(line, /"[^"]+"[[:space:]]*:/)) {
        key = substr(line, RSTART + 1)
        sub(/".*/, "", key)
        print key
        line = substr(line, RSTART + RLENGTH)
      }
      if (closing > 0) inblock = 0
    }
  ' | sort -u
}

harness_deps_file() {
  printf '%s/harness/deps\n' "$(git rev-parse --git-common-dir)"
}

harness_dep_has_reason() {
  [ -f "$2" ] || return 1
  awk -v name="$1" '
    {
      sep = index($0, ":")
      if (sep == 0) next
      key = substr($0, 1, sep - 1)
      reason = substr($0, sep + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      gsub(/[ \t]/, "", reason)
      if (key == name && length(reason) >= 10) found = 1
    }
    END { exit found ? 0 : 1 }
  ' "$2"
}

harness_check_deps() {
  # The first commit of a repository has nothing to compare with: no dependency in it is
  # "new". This is also every fixture repository a project's own tests create.
  [ "$H_OLD" = "$HARNESS_EMPTY_TREE" ] && return 0
  _cd_file=$(harness_deps_file)
  _cd_missing=
  _cd_manifest_changed=no
  _cd_locks=
  while IFS='	' read -r _cd_status _cd_path; do
    [ -n "$_cd_path" ] || continue
    case "$_cd_path" in
      node_modules/* | */node_modules/*) continue ;;
      package-lock.json | */package-lock.json | yarn.lock | */yarn.lock | pnpm-lock.yaml | */pnpm-lock.yaml | bun.lock | */bun.lock | bun.lockb | */bun.lockb)
        _cd_locks="$_cd_locks $_cd_path"
        continue
        ;;
      package.json | */package.json) ;;
      *) continue ;;
    esac
    _cd_manifest_changed=yes
    _cd_old=$(harness_show_old "$_cd_path" | harness_pkg_deps)
    for _cd_name in $(harness_show_new "$_cd_path" | harness_pkg_deps); do
      printf '%s\n' "$_cd_old" | grep -qxF -e "$_cd_name" && continue
      harness_dep_has_reason "$_cd_name" "$_cd_file" && continue
      _cd_missing="$_cd_missing $_cd_name"
    done
  done <<EOF
$H_CHANGES
EOF
  if [ -n "$_cd_missing" ]; then
    harness_block deps \
      "Новые зависимости без записанной причины:$_cd_missing" \
      "Сначала проверь, нет ли в проекте библиотеки с тем же назначением." \
      "Если зависимость нужна, запиши причину (она пойдёт в отчёт), по строке на пакет:" \
      "  mkdir -p \"\$(dirname '$_cd_file')\" && echo '<пакет>: <зачем и почему не подходит то, что уже есть>' >> '$_cd_file'"
  fi
  if [ -n "$_cd_locks" ] && [ "$_cd_manifest_changed" = no ]; then
    printf 'harness: внимание — lock-файл изменён без изменения package.json:%s\n' "$_cd_locks" >&2
    printf 'harness: если это не цель задачи, верни lock-файл как был.\n' >&2
  fi
}

# --- protected paths: CI, quality gates, deploy, secrets -----------------------

harness_path_matches() {
  # $1 path, $2 "!" to test the exception patterns, "" for the normal ones
  while IFS= read -r _pm_pat; do
    case "$_pm_pat" in
      '') continue ;;
      '!'*)
        [ "$2" = '!' ] || continue
        _pm_pat=${_pm_pat#!}
        ;;
      *) [ "$2" = '!' ] && continue ;;
    esac
    # shellcheck disable=SC2254 # the pattern is meant to be a glob
    case "$1" in
      $_pm_pat) return 0 ;;
    esac
  done <<EOF
$H_PROTECTED
EOF
  return 1
}

harness_check_protected() {
  H_PROTECTED=$(
    harness_patterns protected-paths.txt
    git config --get-all harness.protected 2>/dev/null
  )
  _cp_hits=
  while IFS='	' read -r _cp_status _cp_path; do
    [ -n "$_cp_path" ] || continue
    harness_path_matches "$_cp_path" '!' && continue
    harness_path_matches "$_cp_path" '' && _cp_hits="$_cp_hits $_cp_path"
  done <<EOF
$H_CHANGES
EOF
  if [ -n "$_cp_hits" ]; then
    harness_block protected \
      "Изменены защищённые файлы (CI, проверки, деплой, секреты):$_cp_hits" \
      "Такие изменения делаются только вместе с человеком. Убери их из коммита и задай вопрос."
  fi
}

# --- secrets in the added lines ------------------------------------------------

H_SECRET_KNOWN='AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|-----BEGIN [A-Z ]*PRIVATE KEY-----'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|glpat-[A-Za-z0-9_-]{20}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|xox[baprs]-[A-Za-z0-9-]{10}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|sk-ant-[A-Za-z0-9_-]{20}|sk-(proj-)?[A-Za-z0-9_-]{40}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|AIza[0-9A-Za-z_-]{35}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|[sr]k_live_[0-9a-zA-Z]{24}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|npm_[A-Za-z0-9]{36}'
H_SECRET_KNOWN="$H_SECRET_KNOWN"'|eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10}'
# name = "long opaque value": needs a digit and no placeholder word to count
H_SECRET_ASSIGN='(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9+/_=.-]{20,}["'"'"']'
H_SECRET_PLACEHOLDER='example|sample|dummy|fake|mock|placeholder|changeme|test|xxxx|your[_-]'

harness_check_secrets() {
  _cs_hits=
  while IFS='	' read -r _cs_status _cs_path; do
    [ -n "$_cs_path" ] || continue
    [ "$_cs_status" = D ] && continue
    case "$_cs_path" in
      *.lock | *-lock.json | *-lock.yaml | *.lockb | *.min.js | *.map | *.snap | *.svg | *.png | *.jpg | *.jpeg | *.gif | *.ico | *.pdf | *.woff | *.woff2) continue ;;
    esac
    _cs_added=$(harness_added_lines "$_cs_path")
    [ -n "$_cs_added" ] || continue
    if printf '%s\n' "$_cs_added" | grep -qE -e "$H_SECRET_KNOWN"; then
      _cs_hits="$_cs_hits $_cs_path"
    elif printf '%s\n' "$_cs_added" | grep -iE -e "$H_SECRET_ASSIGN" | grep -viE -e "$H_SECRET_PLACEHOLDER" | grep -qE '[0-9]'; then
      _cs_hits="$_cs_hits $_cs_path"
    fi
  done <<EOF
$H_CHANGES
EOF
  if [ -n "$_cs_hits" ]; then
    harness_block secrets \
      "Похоже на секрет в добавленных строках:$_cs_hits" \
      "Ключи, токены и пароли живут в локальном файле вне репозитория, не в коде." \
      "Убери значение из файла. Если ключ уже попал в историю или логи, скажи человеку: его надо перевыпустить."
  fi
}

# --- AI signatures -------------------------------------------------------------

# stdin: message text; prints the offending lines, succeeds when there are any
harness_ai_signature() {
  grep -iE -e "$(harness_patterns ai-signature.txt)"
}

# --- default branch of a remote -------------------------------------------------

harness_default_branch() {
  _db_ref=$(git symbolic-ref -q "refs/remotes/$1/HEAD" 2>/dev/null)
  if [ -n "$_db_ref" ]; then
    printf '%s\n' "${_db_ref#refs/remotes/"$1"/}"
    return 0
  fi
  # Not recorded locally: ask the remote and remember the answer.
  _db_ref=$(GIT_TERMINAL_PROMPT=0 git ls-remote --symref "$1" HEAD 2>/dev/null </dev/null | awk '$1 == "ref:" { print $2; exit }')
  [ -n "$_db_ref" ] || return 1
  _db_ref=${_db_ref#refs/heads/}
  git symbolic-ref "refs/remotes/$1/HEAD" "refs/remotes/$1/$_db_ref" 2>/dev/null || true
  printf '%s\n' "$_db_ref"
}
