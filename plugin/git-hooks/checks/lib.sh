#!/bin/sh
# Shared helpers for the harness git hooks.
# POSIX sh on purpose: the hooks must run from any git client with nothing but
# git, grep, sed and awk on PATH. Sourced by every check next to it.

LC_ALL=C
export LC_ALL

HARNESS_FAILED=0
HARNESS_BLOCKED=
# "yes": violations are only told, nothing is stopped. A check sets it itself; what the
# environment says does not count, or an agent would switch the blocks off with it.
HARNESS_NOTICE=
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

# harness_block <rule> <fact>... [-- <what the agent does next>...]
harness_block() {
  _hb_rule=$1
  shift
  if harness_allowed "$_hb_rule"; then
    printf 'harness: [%s] нарушение есть, но правило снято человеком (HARNESS_ALLOW или harness.allow)\n' "$_hb_rule" >&2
    return 0
  fi
  if [ "$HARNESS_NOTICE" = yes ]; then
    printf '\nharness: внимание [%s]\n' "$_hb_rule" >&2
  else
    HARNESS_FAILED=1
    case " $HARNESS_BLOCKED " in
      *" $_hb_rule "*) ;;
      *) HARNESS_BLOCKED="${HARNESS_BLOCKED:+$HARNESS_BLOCKED }$_hb_rule" ;;
    esac
    printf '\nharness: ЗАПРЕТ [%s]\n' "$_hb_rule" >&2
  fi
  for _hb_line in "$@"; do
    if [ "$_hb_line" = -- ]; then
      [ "$HARNESS_NOTICE" = yes ] && return 0
      continue
    fi
    printf '  %s\n' "$_hb_line" >&2
  done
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
# H_OLD is a commit or a tree, H_NEW is a commit, a tree or the word INDEX.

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

harness_count() {
  grep -cE -e "$1" || true
}

harness_patterns() {
  grep -vE '^[[:space:]]*(#|$)' "$HARNESS_PATTERNS_DIR/$1"
}

# --- two sides of a merge ------------------------------------------------------
# What a merged branch brought is its authors' work, checked where it was made. The one who
# merges answers for what differs from the merge git would make by itself: a side thrown away
# by hand is seen, a change both sides made to one file is not blamed.

_hm_blob() {
  if [ "$1" = INDEX ]; then
    git rev-parse -q --verify ":$2" 2>/dev/null
  else
    git rev-parse -q --verify "$1:$2" 2>/dev/null
  fi
}
_hm_tests() { git show "$1:$2" 2>/dev/null | harness_count "$H_TEST_DECL"; }
_hm_decls() { git show "$1:$2" 2>/dev/null | grep -E -e "$H_TEST_DECL" | sed 's/^[[:space:]]*//'; }

# A conflicted file stands in that merge with the markers and both sides in it: nobody's
# version, but every line of either side is there, so a line the branch brought is not new.
# A file left as one of the sides has it is not a change of this work; prints that side.
# A test file stays compared even when our version was taken whole: it can lose tests
# added on the other side. Keep the old add/add rule for independently created files.
_hm_side() {
  _hs_new=$(_hm_blob "$H_NEW" "$1")
  if [ "$_hs_new" = "$(_hm_blob "$_hm_ours" "$1")" ]; then
    if [ "$H_NEW" != INDEX ] && harness_is_test_file "$1" && _hm_blob "$_hm_base" "$1" >/dev/null; then
      return 0
    fi
    printf '%s\n' "$_hm_ours"
  elif [ "$_hs_new" = "$(_hm_blob "$_hm_theirs" "$1")" ] && ! harness_is_test_file "$1"; then
    printf '%s\n' "$_hm_theirs"
  fi
}

# harness_merge_sides <ours> <theirs>: H_OLD becomes the tree of their merge, H_CONFLICTS its
# conflicted files. Fails and leaves H_OLD alone when git cannot make such a tree (before 2.38).
harness_merge_sides() {
  _hm_ours=$1
  _hm_theirs=$2
  _hm_base=$(git merge-base --all "$1" "$2") || return 1
  [ "$(printf '%s\n' "$_hm_base" | grep -c .)" -eq 1 ] || return 1
  _hm_merge=$(git -c core.quotePath=false merge-tree --write-tree --name-only --no-messages "$1" "$2" 2>/dev/null)
  _hm_status=$?
  [ "$_hm_status" -le 1 ] || return 1
  _hm_tree=$(printf '%s\n' "$_hm_merge" | head -n 1)
  git rev-parse -q --verify "$_hm_tree^{tree}" >/dev/null 2>&1 || return 1
  H_CONFLICTS=$(printf '%s\n' "$_hm_merge" | sed 1d | grep -v '^$')
  if [ "$_hm_status" -eq 1 ]; then
    [ -n "$H_CONFLICTS" ] || return 1
    _hm_tree=$(_hm_resolve_conflicts) || return 1
  fi
  H_OLD=$_hm_tree
}

_hm_resolve_conflicts() {
  _hm_index=$(git rev-parse --git-path index) || return 1
  _hm_index="$_hm_index.harness-merge.$$"
  trap 'rm -f "$_hm_index" "$_hm_index.lock"' EXIT
  GIT_INDEX_FILE=$_hm_index git read-tree "$_hm_tree" || return 1
  while IFS= read -r _hm_path; do
    _hm_from=$(_hm_side "$_hm_path")
    [ -n "$_hm_from" ] || continue
    GIT_INDEX_FILE=$_hm_index git update-index --force-remove -- "$_hm_path" || return 1
    _hm_entry=$(git --literal-pathspecs ls-tree --format='%(objectmode),%(objectname)' "$_hm_from" -- "$_hm_path") || return 1
    [ -z "$_hm_entry" ] || GIT_INDEX_FILE=$_hm_index git update-index --add --cacheinfo "$_hm_entry,$_hm_path" || return 1
  done <<EOF
$H_CONFLICTS
EOF
  GIT_INDEX_FILE=$_hm_index git write-tree
}

# How many tests every conflicted test file is to keep, after harness_merge_sides: what each
# side has, less what they share from the base - a test both sides changed counts once, a test
# the branch removed is not asked back. Not more than the different tests of the two sides:
# the same test added on both is one test. Prints the number and the path.
harness_expected_tests() {
  while IFS= read -r _he_path; do
    [ -n "$_he_path" ] || continue
    harness_is_test_file "$_he_path" || continue
    _he_sum=$(($(_hm_tests "$_hm_ours" "$_he_path") + $(_hm_tests "$_hm_theirs" "$_he_path") - $(_hm_tests "$_hm_base" "$_he_path")))
    _he_named=$(($({ _hm_decls "$_hm_ours" "$_he_path"; _hm_decls "$_hm_theirs" "$_he_path"; } | sort -u | wc -l)))
    [ "$_he_named" -lt "$_he_sum" ] && _he_sum=$_he_named
    printf '%s\t%s\n' "$_he_sum" "$_he_path"
  done <<EOF
$H_CONFLICTS
EOF
}

# --- what the server already has -----------------------------------------------

# harness_server_state <remote> [offline]: only this server's branches count.
#   known    its heads are here (tracking refs only for an offline report)
#   empty    it has no branches
#   partial  some heads are unknown: H_SERVER_SHAS holds only the ones available here
harness_server_state() {
  H_SERVER=partial
  H_SERVER_SHAS=
  if [ "${2:-}" = offline ]; then
    H_SERVER_SHAS=$(git for-each-ref --format='%(objectname)' "refs/remotes/$1/" 2>/dev/null) || return 1
    [ -z "$H_SERVER_SHAS" ] || H_SERVER=known
    return 0
  fi
  # A tracking ref may still exist here after the branch was deleted on the server.
  _ss_heads=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads -- "$1" 2>/dev/null </dev/null) || return 1
  if [ -z "$_ss_heads" ]; then
    H_SERVER=empty
    return 0
  fi
  _ss_objects=$(printf '%s\n' "$_ss_heads" | cut -f 1 | git cat-file --batch-check 2>/dev/null) || return 1
  H_SERVER_SHAS=$(printf '%s\n' "$_ss_objects" | awk '$2 == "commit" { print $1 }')
  if [ "$H_SERVER_SHAS" = "$(printf '%s\n' "$_ss_heads" | cut -f 1)" ]; then
    H_SERVER=known
  fi
}

# harness_push_base <commit> [<what the pushed ref holds on the server>]: sets H_OLD, what the
# work up to <commit> is compared with, and H_TESTS_EXPECTED. H_NEW and H_SERVER are set before.
# The work is everything the server does not have, so it starts at the edge of what the server
# has. The edge is one commit, or two when the main branch was merged into a branch already
# on the server: there the start is the merge of the two, so that what others did on the main
# branch is not blamed on this work. Fails when the start cannot be found.
harness_push_base() {
  H_TESTS_EXPECTED=
  _pb_there=
  if [ -n "${2:-}" ]; then
    _pb_there=$(git rev-parse -q --verify "$2^{commit}" 2>/dev/null) || return 1
  fi
  _pb_list=$(printf '%s\n' "$_pb_there" "$H_SERVER_SHAS" | sed -n 's/^./^&/p' |
    git rev-list --boundary --stdin "$1" 2>/dev/null) || return 1
  if [ "$(printf '%s\n' "$_pb_list" | grep -c '^[^-]')" -eq 0 ]; then
    H_OLD=$1
    return 0
  fi
  # An unfetched head may have a closer boundary than any known branch,
  # including the one being updated. An older boundary can hide a lost test.
  [ "$H_SERVER" != partial ] || return 1
  _pb_tips=$(printf '%s\n' "$_pb_list" | sed -n 's/^-//p')
  if [ -z "$_pb_tips" ]; then
    H_OLD=$HARNESS_EMPTY_TREE
    return 0
  fi
  # shellcheck disable=SC2086 # a list of commits
  _pb_tips=$(git merge-base --independent $_pb_tips) || return 1
  _pb_count=$(printf '%s\n' "$_pb_tips" | grep -c .)
  if [ "$_pb_count" -eq 1 ]; then
    H_OLD=$_pb_tips
    return 0
  fi
  [ "$_pb_count" -eq 2 ] || return 1
  # This side is what the pushed ref holds, or else what the branch grew from.
  _pb_ours=$(printf '%s\n' "$_pb_tips" | grep -xF -e "${_pb_there:-none}")
  if [ -z "$_pb_ours" ]; then
    _pb_line=$(git rev-list --first-parent "$1") || return 1
    _pb_ours=$(printf '%s\n' "$_pb_line" | grep -xF -e "$_pb_tips") || return 1
  fi
  harness_merge_sides "$_pb_ours" "$(printf '%s\n' "$_pb_tips" | grep -vxF -e "$_pb_ours")" || return 1
  H_TESTS_EXPECTED=$(harness_expected_tests)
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

# Match each marker to the test it applies to. A move within the file cancels
# out, but enabling one test cannot pay for switching off a different one.
harness_new_test_markers() {
  _tm_old=$(printf '%s\n' "$_ct_before" | wc -l)
  printf '%s\n' "$_ct_before" "$_ct_after" | weak="$H_TEST_WEAK" awk -v old="$_tm_old" '
    function record(key) { delta[groups[depth] SUBSEP key] += side }
    function flush(declaration) {
      while (count > 0) record(pending[count--] declaration)
    }
    # Quoted strings are one token even if they contain commas or brackets.
    function scan(text) {
      return match(text, /[][{},()]|"([^"\\]|\\.)*"|\047([^\047\\]|\\.)*\047|`([^`\\]|\\.)*`|\/\/|#/)
    }
    # Read a JS title or a whole pytest decorator, never crossing into the
    # next snapshot. Only a top-level reason is explanatory, not a condition.
    function header(text, open, py,    name, arg, args, token, level) {
      name = substr(text, 1, open - 1)
      sub(/[[:space:]]+$/, "", name)
      text = substr(text, open + 1)
      for (;;) {
        if (!scan(text)) {
          arg = arg text
          if ((side < 0 && NR >= old) || (getline text) <= 0) return name "(" args arg
          sub(/^[[:space:]]+/, "", text)
          continue
        }
        arg = arg substr(text, 1, RSTART - 1)
        token = substr(text, RSTART, RLENGTH)
        text = substr(text, RSTART + RLENGTH)
        if (token == (py ? "#" : "//")) {
          text = ""
          continue
        }
        if (!level && (token == "," || token == ")")) {
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", arg)
          if (!py) return name "(" arg token text
          if (arg != "" && name !~ /skip$/ && arg !~ /^reason[[:space:]]*=[^=]/)
            args = args (args == "" ? "" : ",") arg
          if (token == ")") return name (args == "" ? "" : "(" args ")")
          arg = ""
          continue
        }
        if (index("([{", token)) level++
        if (index(")]}", token)) level--
        arg = arg token
      }
    }
    function title(line) {
      if (match(line, /"([^"\\]|\\.)*"|\047([^\047\\]|\\.)*\047|`([^`\\]|\\.)*`/))
        return substr(line, 1, RSTART + RLENGTH - 1)
      return line
    }
    # Follow nested suite calls up to each marker, ignoring parentheses in titles.
    function advance(text,    token, call) {
      while (scan(text)) {
        call = substr(text, 1, RSTART - 1)
        token = substr(text, RSTART, RLENGTH)
        text = substr(text, RSTART + RLENGTH)
        if (token == "//") break
        if (token == "(") {
          groups[depth + 1] = groups[depth]
          depth++
          if (call ~ /(^|[^[:alnum:]_])[xf]?(describe|context|suite)(\.[[:alnum:]_]+)*[[:space:]]*$/)
            groups[depth] = groups[depth] SUBSEP title(text)
        } else if (token == ")" && depth) depth--
      }
    }
    BEGIN { side = -1; depth = 0 }
    NR == old + 1 {
      flush("")
      owner = ""
      depth = 0
      side = 1
    }
    {
      sub(/^[[:space:]]+/, "")
      if ($0 == "") next
      if (match($0, /^@(pytest\.mark\.)?(skip|skipif|xfail)[[:space:]]*\(/))
        $0 = header($0, RLENGTH, 1)
      else if (match($0, /^[xf]?(describe|context|suite|it|test|specify)(\.[[:alnum:]_]+)*[[:space:]]*\(/))
        $0 = header($0, RLENGTH, 0)
      if (count && !/^(@|#|\[|\/\/)/) flush(title($0))
      if (/^((async[[:space:]]+)?def[[:space:]]+test_|func[[:space:]]+(Test|Benchmark|Fuzz))/) owner = $0
      line = $0
      start = 1
      while (match(line, ENVIRON["weak"])) {
        key = substr(line, RSTART)
        sub(/^[^[:alnum:]_@#\[]/, "", key)
        line = substr(line, RSTART + RLENGTH - 1)
        at = length($0) - length(key) + 1
        advance(substr($0, start, at - start))
        start = at
        if (key ~ /^(pytest\.|t\.Skip)/) {
          record(owner SUBSEP key)
        } else if (key ~ /^(@|#|\[)/ || key ~ /\([[:space:]]*$/) {
          # Decorators, attributes and calls with the title on the next line.
          pending[++count] = key
        } else {
          record(title(key))
        }
      }
      advance(substr($0, start))
    }
    END {
      flush("")
      for (key in delta) if (delta[key] > 0) added += delta[key]
      print added + 0
    }
  '
}

# What an agent does with a change that only a human sends to the server.
H_LEAVE_TO_HUMAN='Если так и задумано, на сервер это отправляет человек: закончи работу локально и назови это в отчёте.'

harness_check_tests() {
  _ct_old=0
  _ct_new=0
  _ct_weak=0
  _ct_shrunk=
  _ct_weak_files=
  while IFS='	' read -r _ct_status _ct_path; do
    [ -n "$_ct_path" ] || continue
    harness_is_test_file "$_ct_path" || continue
    _ct_before=
    _ct_after=
    [ "$_ct_status" = A ] || _ct_before=$(harness_show_old "$_ct_path") || return 1
    [ "$_ct_status" = D ] || _ct_after=$(harness_show_new "$_ct_path") || return 1
    _ct_o=$(printf '%s\n' "$_ct_before" | harness_count "$H_TEST_DECL")
    # a file with a conflict in a merge: harness_push_base says how many tests it is to keep
    _ct_e=$(printf '%s\n' "${H_TESTS_EXPECTED:-}" | awk -F'\t' -v path="$_ct_path" '$2 == path { print $1 }')
    [ -n "$_ct_e" ] && _ct_o=$_ct_e
    _ct_n=$(printf '%s\n' "$_ct_after" | harness_count "$H_TEST_DECL")
    _ct_old=$((_ct_old + _ct_o))
    _ct_new=$((_ct_new + _ct_n))
    [ "$_ct_n" -lt "$_ct_o" ] && _ct_shrunk="$_ct_shrunk $_ct_path($_ct_o->$_ct_n)"
    _ct_added=$(harness_new_test_markers) || return 1
    if [ "$_ct_added" -gt 0 ]; then
      _ct_weak=$((_ct_weak + _ct_added))
      _ct_weak_files="$_ct_weak_files $_ct_path"
    fi
  done <<EOF
$H_CHANGES
EOF
  if [ "$_ct_new" -lt "$_ct_old" ]; then
    harness_block tests \
      "Число тестов уменьшилось: было $_ct_old, стало $_ct_new." \
      "Где:$_ct_shrunk" \
      -- "Убрал ради зелёного прогона — верни. $H_LEAVE_TO_HUMAN"
  fi
  if [ "$_ct_weak" -gt 0 ]; then
    harness_block tests \
      "В тестах появились skip/only/fixme/todo ($_ct_weak):$_ct_weak_files" \
      -- "Отключил ради зелёного прогона — почини код или тест. $H_LEAVE_TO_HUMAN"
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
      -- \
      "Сначала проверь, нет ли в проекте библиотеки с тем же назначением." \
      "Если зависимость нужна, запиши причину (она пойдёт в отчёт), по строке на пакет:" \
      "  mkdir -p \"\$(dirname '$_cd_file')\" && echo '<пакет>: <зачем и почему не подходит то, что уже есть>' >> '$_cd_file'"
  fi
  if [ -n "$_cd_locks" ] && [ "$_cd_manifest_changed" = no ]; then
    printf 'harness: внимание — lock-файл изменён без изменения package.json:%s\n' "$_cd_locks" >&2
    printf 'harness: если это не цель задачи, верни lock-файл как был.\n' >&2
  fi
}

# --- protected paths: gates (CI, quality checks, deploy) and files with secrets ----

# $1 path, $2 globs, one per line
harness_path_matches() {
  while IFS= read -r _pm_pat; do
    [ -n "$_pm_pat" ] || continue
    # shellcheck disable=SC2254 # the pattern is meant to be a glob
    case "$1" in
      $_pm_pat) return 0 ;;
    esac
  done <<EOF
$2
EOF
  return 1
}

# harness_protected_section <gates|secrets>: the globs of one part of protected-paths.txt
harness_protected_section() {
  awk -v want="$1" '
    BEGIN { part = "gates" }
    $0 == "# [secrets]" { part = "secrets" }
    part == want && !/^[[:space:]]*(#|!|$)/
  ' "$HARNESS_PATTERNS_DIR/protected-paths.txt"
}

# harness_check_protected <gates|secrets>. The globs of harness.protected are gates, the
# exceptions work for both parts, a path that is in both is a secret.
harness_check_protected() {
  _cp_config=$(git config --get-all harness.protected 2>/dev/null)
  _cp_except=$({ harness_patterns protected-paths.txt; printf '%s\n' "$_cp_config"; } | sed -n 's/^!//p')
  _cp_secrets=$(harness_protected_section secrets)
  _cp_gates=$(harness_protected_section gates; printf '%s\n' "$_cp_config" | grep -v '^!')
  _cp_hits=
  while IFS='	' read -r _cp_status _cp_path; do
    [ -n "$_cp_path" ] || continue
    harness_path_matches "$_cp_path" "$_cp_except" && continue
    if harness_path_matches "$_cp_path" "$_cp_secrets"; then
      _cp_part=secrets
    elif harness_path_matches "$_cp_path" "$_cp_gates"; then
      _cp_part=gates
    else
      continue
    fi
    [ "$_cp_part" = "$1" ] && _cp_hits="$_cp_hits $_cp_path"
  done <<EOF
$H_CHANGES
EOF
  [ -n "$_cp_hits" ] || return 0
  if [ "$1" = secrets ]; then
    harness_block protected \
      "Файлы с секретами:$_cp_hits" \
      -- "Такой файл не коммитят и не отправляют: убери его из коммита и добавь в .gitignore." \
      "Если он нужен в репозитории, спроси человека."
  else
    harness_block protected \
      "Изменены защищённые файлы (CI, проверки, деплой):$_cp_hits" \
      -- "$H_LEAVE_TO_HUMAN"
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
      -- \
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
  # A push URL may lead to a different server, even for the same remote name.
  _db_ref=$(GIT_TERMINAL_PROMPT=0 git ls-remote --symref -- "$2" HEAD 2>/dev/null </dev/null | awk '$1 == "ref:" { print $2; exit }')
  if [ -n "$_db_ref" ]; then
    printf '%s\n' "${_db_ref#refs/heads/}"
    return 0
  fi
  _db_ref=$(git symbolic-ref -q "refs/remotes/$1/HEAD" 2>/dev/null) || return 1
  printf '%s\n' "${_db_ref#refs/remotes/"$1"/}"
}
