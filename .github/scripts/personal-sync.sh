#!/usr/bin/env bash
# Run only in a disposable checkout. Never pushes or rewrites a branch.
set -euo pipefail
upstream=$1
prs=$2
merge_ref() {
    local ref=$1 label=$2
    echo "Integrating $label ($ref)"
    if ! git merge --no-edit "$ref"; then
        echo "Cannot merge $label; conflicting paths:" >&2
        git diff --name-only --diff-filter=U >&2
        return 1
    fi
}
git fetch --no-tags "$upstream" refs/heads/main
merge_ref "$(git rev-parse FETCH_HEAD)" upstream/main
while IFS=$'\t' read -r number sha; do
    [[ $number =~ ^[0-9]+$ && $sha =~ ^[0-9a-f]{40}$ ]] || exit 1
    git fetch --no-tags "$upstream" "refs/pull/$number/head"
    [[ $(git rev-parse FETCH_HEAD) == "$sha" ]] || { echo "PR #$number moved; retry next run" >&2; exit 1; }
    merge_ref "$sha" "PR #$number"
done < "$prs"
