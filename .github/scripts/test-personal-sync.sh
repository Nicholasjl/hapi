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
bash "$script" ../upstream ../prs
test -f upstream && test -f personal && test -f feature || exit 1
before=$(git rev-parse HEAD); bash "$script" ../upstream ../prs; test "$(git rev-parse HEAD)" = "$before"
printf '1\t%s\n' "$before" > ../stale
if bash "$script" ../upstream ../stale; then exit 1; fi
printf 'local\n' > collision; git add collision; git commit -qm local
(cd ../upstream; git switch -q main; printf 'upstream\n' > collision; git add collision; git commit -qm conflict)
before=$(git rev-parse HEAD); if bash "$script" ../upstream ../prs; then exit 1; fi
test "$(git rev-parse HEAD)" = "$before"
