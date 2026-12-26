#!/usr/bin/env bash
# Run only in a disposable checkout. Never pushes or rewrites a branch.
# A PR with content conflicts is skipped and listed in the third argument as
# "number<TAB>path"; every other failure, including an upstream conflict, is fatal.
set -euo pipefail
upstream=$1
prs=$2
skipped=$3
: > "$skipped"
conflicts=
merge_ref() {
    local ref=$1 label=$2
    echo "Integrating $label ($ref)"
    if ! git merge --no-edit "$ref"; then
        conflicts=$(git diff --name-only --diff-filter=U)
        printf 'Cannot merge %s; conflicting paths:\n%s\n' "$label" "$conflicts" >&2
        return 1
    fi
}
git fetch --no-tags "$upstream" refs/heads/main
merge_ref "$(git rev-parse FETCH_HEAD)" upstream/main
while IFS=$'\t' read -r number sha; do
    [[ $number =~ ^[0-9]+$ && $sha =~ ^[0-9a-f]{40}$ ]] || exit 1
    git fetch --no-tags "$upstream" "refs/pull/$number/head"
    [[ $(git rev-parse FETCH_HEAD) == "$sha" ]] || { echo "PR #$number moved; retry next run" >&2; exit 1; }
    if ! merge_ref "$sha" "PR #$number"; then
        [[ -n $conflicts ]] || exit 1
        git merge --abort
        while IFS= read -r path; do printf '%s\t%s\n' "$number" "$path"; done <<< "$conflicts" >> "$skipped"
        echo "Skipped PR #$number; continuing" >&2
    fi
done < "$prs"
