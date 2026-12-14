#!/usr/bin/env bash
# tools/courses/dist 의 골프장 자료를 공개 데이터 저장소의 GitHub Releases 에 새 릴리스로 올립니다.
# 사용: (tools/courses 에서) node build-courses.mjs --refresh 로 만든 뒤 → scripts/publish-course-data.sh
# 앱은 releases/latest/download/ 에서 받으므로, 새 릴리스를 "Latest" 로 올리면 바로 반영됩니다.
# 환경변수: DATA_REPO (기본 <로그인 계정>/golfjg-data), KEEP (남길 릴리스 수, 기본 8)
set -euo pipefail
cd "$(dirname "$0")/.."
GH="${GH:-gh}"
command -v "$GH" >/dev/null 2>&1 || GH="/c/Program Files/GitHub CLI/gh.exe"
REPO="${DATA_REPO:-$("$GH" api user -q .login)/golfjg-data}"
KEEP="${KEEP:-8}"
OUT=tools/courses/dist

version=$(grep -o '"version": *[0-9]*' $OUT/manifest.json | grep -o '[0-9]*$')
count=$(grep -o '"courseCount": *[0-9]*' $OUT/manifest.json | grep -o '[0-9]*$')
tag="courses-$version"
if "$GH" release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
  echo "이미 있는 릴리스: $tag — 건너뜀"
  exit 0
fi
echo "올릴 릴리스: $REPO $tag (${count}곳)"

# manifest 는 본문 파일이 다 올라간 뒤 마지막에 올려, 받는 쪽이 반쯤 올라간 파일을 보지 않게 합니다.
"$GH" release create "$tag" $OUT/courses.json.gz --repo "$REPO" \
  --title "골프장 자료 ${version:0:4}.${version:4:2}.${version:6:2} (${count}곳)" \
  --notes "행정안전부 「생활_골프장 조회서비스」·문화체육관광부 「전국 골프장 현황」(공공데이터포털)과 OpenStreetMap(© OpenStreetMap 기여자, ODbL)을 가공한 자료입니다." --latest
"$GH" release upload "$tag" $OUT/manifest.json --repo "$REPO"

# 오래된 릴리스 정리 (최근 KEEP 개만 남김)
"$GH" release list --repo "$REPO" --limit 100 --json tagName -q '.[].tagName' | grep '^courses-' | sort -r | tail -n +$((KEEP + 1)) |
  while read -r old; do "$GH" release delete "$old" --repo "$REPO" --yes --cleanup-tag; done
echo "완료: https://github.com/$REPO/releases/tag/$tag"
