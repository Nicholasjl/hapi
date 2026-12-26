#!/usr/bin/env bash
# Keep one open issue describing the PRs the sync skipped; close it once none are.
# Reads "number<TAB>path" lines from SKIPPED. Needs GH_TOKEN and GITHUB_REPOSITORY.
set -euo pipefail
repo=$GITHUB_REPOSITORY
title='Sync skipped conflicting PRs'
issue=$(gh api --paginate "repos/$repo/issues?state=open&per_page=100" \
    --jq '.[] | select(.pull_request == null and .user.login == "github-actions[bot]" and .title == "'"$title"'") | .number' | sort -n | head -1)
if [[ -z ${SKIPPED:-} ]]; then
    [[ -z $issue ]] || gh issue close "$issue" --repo "$repo" --comment 'All selected PRs merge cleanly again.'
    exit 0
fi
body=$(mktemp); trap 'rm -f "$body"' EXIT
{
    echo 'These PRs conflict with this fork'"'"'s `main` or with a PR merged before them. The sync leaves them at their previously merged version and keeps updating everything else.'
    last=
    while IFS=$'\t' read -r number path; do
        [[ $number == "$last" ]] || printf '\n**[tiann/hapi #%s](https://github.com/tiann/hapi/pull/%s)**\n' "$number" "$number"
        last=$number
        printf -- '- `%s`\n' "$path"
    done <<< "$SKIPPED"
    printf '\nMerge the PR into `main` by hand to resolve this. The issue closes itself after the next clean sync.\n'
} > "$body"
if [[ -z $issue ]]; then
    gh issue create --repo "$repo" --title "$title" --body-file "$body" --assignee "$GITHUB_REPOSITORY_OWNER"
elif [[ $(gh issue view "$issue" --repo "$repo" --json body --jq .body | tr -d '\r') != "$(cat "$body")" ]]; then
    gh issue edit "$issue" --repo "$repo" --body-file "$body"
    gh issue comment "$issue" --repo "$repo" --body 'The skipped PRs or their conflicting files changed; the description is updated.'
fi
