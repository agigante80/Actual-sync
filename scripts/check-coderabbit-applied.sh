#!/usr/bin/env bash
# check-coderabbit-applied-version: 3
# check-coderabbit-applied.sh: did the CodeRabbit app apply .coderabbit.yaml on this pull request (#612)?
#
# check-coderabbit-config.sh reads the file. This script reads what the app says it applied: the
# Run configuration block it prints in its review bodies and in its Walkthrough summary comment.
# A pass is the vendor's own statement; the script acts on nothing else and posts nothing.
#
# Needs gh (logged in) and jq. GitHub only: CodeRabbit lists no Forgejo or Gitea host.
#
# Usage: check-coderabbit-applied.sh --pr <N> [--repo <owner/repo>] [--head <sha>] [--file <path>]
#
#   --pr     the pull request number
#   --repo   default: the current repository (gh repo view)
#   --head   the full 40-character head SHA (default: the pull request's head.sha)
#   --file   the config file the block must name (default: .coderabbit.yaml)
#
# Exit 0: the block names the file, the head commit, Layers exactly `Repository YAML`, no Enforced
#         overrides line, and no parsing warning; one line on stdout.
# Exit 1: one line per finding on stderr, `PR N: <field>: <what is wrong>`.
# Exit 2: a usage error, or jq missing.
# Exit 3: gh missing, or a gh call failed.
# Exit 4: coderabbitai[bot] (type Bot) authored no review and no issue comment yet. Exit 1 with
#         `no Run configuration block` means it authored something, but no text it reads holds one.
#
# Which text is read (the trust rule, the coderabbit-config skill's "When the config file changes"):
#   - only items whose user.login is coderabbitai[bot] AND whose user.type is Bot;
#   - its review bodies, and its Walkthrough: the issue comment carrying the hidden marker
#     `summarize by coderabbit.ai`, the earliest such comment if several do. Every other bot issue
#     comment, a reply to a mention included, is never read: the bot answers mentions, so an
#     outsider can steer such a reply into carrying a forged block. The marker is undocumented;
#     it is a dated constant (observed 2026-11-29: one bot issue comment per pull request, with it).
#   - of those, the newest (the Walkthrough by updated_at, because it is edited in place on each
#     push; a review by submitted_at; ties by id) whose Commit link targets the head's full SHA;
#     else the newest holding a block, reported as the Commit finding. With incremental review off,
#     the review's block names the first commit and the Walkthrough's follows the head (observed
#     2026-11-29), so after a fix push it is the Walkthrough that passes.
#   - in each text, fields are read only inside its one Run configuration section (its <summary>
#     line to the next </details>), after every HTML comment is removed from the whole body. Bot
#     text that echoes the diff can carry a forged `- **File**:` line elsewhere; two sections in one
#     text, or a field repeated inside it, fails closed. Headers are counted with comments left in
#     too, and a comment covering one (an unclosed <!-- in echoed text) fails closed.
#   - Layers must read exactly `Repository YAML` (observed 2026-11-29 on three pull requests). The
#     vendor page's `Path: <file>` form was never seen on a real review, so it fails closed.
#
# Bot text is data: it reaches jq through --arg and stdin only, and nothing here evaluates it.
# Every call is a GET. The script never prints the token.
set -u
me="check-coderabbit-applied"
BOT='coderabbitai[bot]'
MARKER='summarize by coderabbit.ai'
LAYERS='Repository YAML'
# Whole-value matches: [[ =~ ]] anchors the whole value, not one line of it, so a newline fails.
REPO_RE='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
SHA_RE='^[0-9a-f]{40}$'

usage() { sed -n '11,16p' "$0" | sed 's/^# \{0,1\}//'; }
die() { echo "$me: $2" >&2; exit "$1"; }

pr="" repo="" head="" file=".coderabbit.yaml"
while [ $# -gt 0 ]; do
  case "$1" in
    --pr) [ $# -ge 2 ] || die 2 "--pr needs a number"; pr="$2"; shift 2 ;;
    --repo) [ $# -ge 2 ] || die 2 "--repo needs owner/repo"; repo="$2"; shift 2 ;;
    --head) [ $# -ge 2 ] || die 2 "--head needs a 40-character SHA"; head="$2"; shift 2 ;;
    --file) [ $# -ge 2 ] || die 2 "--file needs a path"; file="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die 2 "unknown option: $1" ;;
  esac
done
case "$pr" in ''|*[!0-9]*) die 2 "--pr needs a number" ;; esac
if [ -n "$repo" ] && ! [[ $repo =~ $REPO_RE ]]; then
  die 2 "--repo needs owner/repo"
fi
if [ -n "$head" ] && ! [[ $head =~ $SHA_RE ]]; then
  die 2 "--head needs a 40-character SHA"
fi
[ -n "$file" ] || die 2 "--file needs a path"
command -v jq >/dev/null 2>&1 || die 2 "jq is required"
command -v gh >/dev/null 2>&1 || die 3 "gh is required"

if [ -z "$repo" ]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null) || die 3 "gh could not name the current repository; pass --repo"
  [[ $repo =~ $REPO_RE ]] || die 3 "gh named no repository; pass --repo"
fi
if [ -z "$head" ]; then
  head=$(gh api "repos/$repo/pulls/$pr" --jq .head.sha 2>/dev/null) || die 3 "gh could not read pull request $pr"
  [[ $head =~ $SHA_RE ]] || die 3 "pull request $pr has no head SHA"
fi
# --paginate prints one array per page; jq -s joins them (no gh minimum version, as forge-lib).
comments=$(gh api --paginate "repos/$repo/issues/$pr/comments?per_page=100" 2>/dev/null) || die 3 "gh could not read the comments of pull request $pr"
reviews=$(gh api --paginate "repos/$repo/pulls/$pr/reviews?per_page=100" 2>/dev/null) || die 3 "gh could not read the reviews of pull request $pr"

prog='
def bot: (.user.login? == $bot) and (.user.type? == "Bot");
def clean: gsub("[\u0000-\u0008\u000b-\u001f\u007f]"; "");
# Comments go first, over the whole body, so a multi-line comment cannot hide or fake a line.
# Then one line per text line with > quoting removed.
def rawlines: (.body // "") | gsub("<!--[\\s\\S]*?-->"; "") | split("\n")
  | map(gsub("\r"; "") | gsub("^(\\s*>\\s?)+"; ""));
# HTML tags removed. An autolink such as <https://...> is no tag (a colon follows the name), so
# the Commit link target survives.
def untag: gsub("</?[A-Za-z][A-Za-z0-9]*(\\s[^>]*)?/?>"; "") | sub("^\\s+"; "");
# Fields are read only inside the Run configuration section: from its <summary> line to the next
# </details>. Text elsewhere in the body (a summary of the diff, say) can never supply one.
def is_head: test("<summary[\\s>]") and test("Run configuration\\s*(</[A-Za-z]+>\\s*)*</summary>");
def section: . as $l
  | [ range(0; $l | length) | select($l[.] | is_head) ] as $st
  | { n: ($st | length),
      lines: (if ($st | length) != 1 then [] else
                ($l[($st[0] + 1):]) as $rest
                | ([ $rest[] | test("</details>") ] | index(true)) as $e
                | (if $e == null then $rest else $rest[:$e] end) | map(untag) end) };
def fields($n): [ .[] | select(startswith("- **\($n)**:")) | sub("^- \\*\\*\($n)\\*\\*:\\s*"; "") ];
# The header is also counted with comments left in: a comment that swallows the real section (an
# unclosed <!-- in echoed text, say) leaves a different count, and any count but 1 fails closed.
def parse: (rawlines | section) as $sec | $sec.lines as $l
  | ([ (.body // "") | split("\n")[] | select(is_head) ] | length) as $raw
  | { blocks: ([$sec.n, $raw] | max), comment_split: ($raw != $sec.n),
      dups: [ "File", "Commit", "Layers" | . as $nm | select(($l | fields($nm) | length) > 1) ],
      file: ($l | fields("File") | first), commit: ($l | fields("Commit") | first),
      layers: ($l | fields("Layers") | first),
      enforced: ($l | any(.[]; test("^- \\*\\*Enforced overrides\\*\\*"))) }
  | .has = (.blocks > 0)
  | .file_name = (if .file == null then null else ((.file | capture("^\\[(?<t>[^\\]]*)\\]") | .t) // .file) end)
  | .sha = (if .commit == null then null else ((.commit | capture("/commit/(?<s>[0-9a-fA-F]+)") | .s) // null) end);
(.c | add // []) as $cs | (.r | add // []) as $rs
| (([ $cs[] | select(bot) ] | length) + ([ $rs[] | select(bot) ] | length)) as $nbot
| ( [ $cs[] | select(bot) | select((.body // "") | contains($marker)) ]
    | sort_by(.created_at, .id) | first ) as $walk
| ( [ ($walk | select(. != null) | {key: .updated_at, id, body, where: "Walkthrough"}),
      ( $rs[] | select(bot) | {key: .submitted_at, id, body, where: "review"} ) ]
    | map(. + (. | parse)) | map(select(.has)) | sort_by(.key, .id) | reverse ) as $cands
| if $nbot == 0 then "NOBOT"
  else
    ( ([ $cands[] | select(.sha == $head) ] | first) // ($cands | first) ) as $s
    | if $s == null then "F\tno Run configuration block: no CodeRabbit review or Walkthrough summary holds one"
      else
        ( [ ($s.body // ""), ($walk.body // "") ] | any(.[]; test("has a parsing error")) ) as $perr
        | ( (if $s.comment_split then "F\tRun configuration: an HTML comment covers a Run configuration header in the \($s.where), so none is trusted" else empty end),
            (if $s.blocks > 1 then "F\tRun configuration: the \($s.where) holds \($s.blocks) blocks, so none is trusted" else empty end),
            ($s.dups[] | "F\t\(.): the line appears more than once in the \($s.where) block, so it is not trusted"),
            (if $s.file == null then "F\tFile: the line is missing"
             elif $s.file_name != $file then "F\tFile: the \($s.where) names \($s.file_name | clean | tojson), not \($file)" else empty end),
            (if $s.commit == null then "F\tCommit: the line is missing"
             elif $s.sha == null then "F\tCommit: the line has no commit link"
             elif $s.sha != $head then "F\tCommit: the \($s.where) names \($s.sha | clean), not the head \($head)" else empty end),
            (if $s.layers == null then "F\tLayers: the line is missing"
             elif $s.layers != $layers then "F\tLayers: reads \($s.layers | clean | tojson), and it must be exactly \($layers)" else empty end),
            (if $s.enforced then "F\tEnforced overrides: the block has the line, so an override replaced part of the file" else empty end),
            (if $perr then "F\tparsing error: the summary says the file has a parsing error, so the app dropped it" else empty end)
          ) // "OK\t\($s.where)"
      end
  end
'
# Both lists reach jq on stdin, never as an argument, so a long pull request cannot overflow ARG_MAX.
c=$(printf '%s' "$comments" | jq -cs '{c: .}' 2>/dev/null) || die 3 "the comments gh returned are not JSON"
r=$(printf '%s' "$reviews" | jq -cs '{r: .}' 2>/dev/null) || die 3 "the reviews gh returned are not JSON"
if ! result=$(printf '%s\n%s\n' "$c" "$r" | jq -rs --arg bot "$BOT" --arg marker "$MARKER" \
      --arg layers "$LAYERS" --arg head "$head" --arg file "$file" "add | $prog" 2>&1); then
  die 3 "the replies of gh could not be read ($result)"
fi

case "$result" in
  NOBOT) die 4 "no CodeRabbit text on pull request $pr yet" ;;
  OK*) echo "$me: PR $pr: CodeRabbit applied $file at ${head:0:7} (${result#OK?}, $LAYERS)"; exit 0 ;;
esac
printf '%s\n' "$result" | while IFS= read -r line; do
  [ -n "$line" ] && echo "PR $pr: ${line#F?}" >&2
done
exit 1
