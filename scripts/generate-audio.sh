#!/usr/bin/env bash
# macOS 전용: public/ 폴더에 필요한 8개 고정 음성 파일을 TTS로 생성합니다.
# 실행: bash scripts/generate-audio.sh
# 목소리를 바꾸려면 VOICE 값을 수정하세요 (say -v '?' 로 설치된 목록 확인).

set -e

VOICE="Samantha"
RATE=180 # 말 속도 (기본 175~200 정도)
OUT_DIR="$(dirname "$0")/../public"

mkdir -p "$OUT_DIR"

declare -a WORDS=(i l o v e so much love)
declare -a TEXTS=(I L O V E so much love)

for i in "${!WORDS[@]}"; do
  word="${WORDS[$i]}"
  text="${TEXTS[$i]}"
  out="$OUT_DIR/$word.m4a"
  echo "생성 중: $out (\"$text\")"
  say -v "$VOICE" -r "$RATE" -o "$out" "$text"
done

echo "완료! public/ 폴더에 8개 파일이 생성되었습니다."
