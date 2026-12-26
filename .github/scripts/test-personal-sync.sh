#!/usr/bin/env bash
set -eu
script=$(realpath "$(dirname "$0")/personal-sync.sh")
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
cd "$d"; git init -qb main upstream; cd upstream
touch base; git add base; git commit -qm base
git clone -q . ../personal; touch upstream; git add upstream; git commit -qm upstream
git switch -qc topic; touch feature; git add feature; git commit -qm feature
head=$(git rev-parse HEAD); git update-ref refs/pull/1/head "$head"
cd ../personal; touch personal; git add personal; git commit -qm personal
printf '1\t%s\n' "$head" > ../prs
bash "$script" ../upstream ../prs ../skipped
test -f upstream && test -f personal && test -f feature || exit 1
test ! -s ../skipped
before=$(git rev-parse HEAD); bash "$script" ../upstream ../prs ../skipped; test "$(git rev-parse HEAD)" = "$before"
printf '1\t%s\n' "$before" > ../stale
if bash "$script" ../upstream ../stale ../skipped; then exit 1; fi
# A conflicting PR is skipped and reported; the PR after it still merges.
echo ours > shared; git add shared; git commit -qm shared
(cd ../upstream; for n in 2 3; do git switch -qc "pr$n" main; printf '%s\n' "$n" > "file$n"; [ "$n" = 3 ] || echo theirs > shared; git add .; git commit -qm "pr$n"; git update-ref "refs/pull/$n/head" HEAD; done)
for n in 2 3; do printf '%s\t%s\n' "$n" "$(git -C ../upstream rev-parse "pr$n")"; done > ../mixed
bash "$script" ../upstream ../mixed ../skipped
test "$(cat ../skipped)" = "$(printf '2\tshared')"
test ! -e file2 && test -f file3 && test -z "$(git status --porcelain)" || exit 1
printf 'local\n' > collision; git add collision; git commit -qm local
(cd ../upstream; git switch -q main; printf 'upstream\n' > collision; git add collision; git commit -qm conflict)
before=$(git rev-parse HEAD); if bash "$script" ../upstream ../prs ../skipped; then exit 1; fi
test "$(git rev-parse HEAD)" = "$before"
