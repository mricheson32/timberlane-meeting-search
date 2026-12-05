#!/bin/bash
# Twice-weekly update for timberlanemeetingsearch.com. Runs on Michael's Mac.
# 1. Checks the newest videos on vimeo.com/trsd for new board, budget, hearing and deliberative meetings.
# 2. Downloads their captions (text only) using the Vimeo login saved in Chrome.
# 3. Rebuilds public/data.json and pushes to GitHub, which publishes the site through Cloudflare.
set -u
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="$HOME/TimberlaneSearch"
YTDLP="$HOME_DIR/yt-dlp"
BROWSER="chrome"
START=20241201          # archive start date; meetings before this are skipped
RETRY_DAYS=45           # keep retrying captions this long after a meeting
cd "$REPO" || exit 1
echo "=== $(date '+%Y-%m-%d %H:%M') ==="

"$YTDLP" -U >/dev/null 2>&1 || true            # stay current as Vimeo changes
git pull --rebase -q || { echo "ERROR: git pull failed"; exit 1; }

# Newest videos first; 150 covers several months of uploads.
"$YTDLP" --cookies-from-browser "$BROWSER" --flat-playlist --playlist-end 150 \
  --print "%(id)s	%(title)s" "https://vimeo.com/trsd" > "$HOME_DIR/recent.tsv" 2> "$HOME_DIR/list_errors.log"
if [ ! -s "$HOME_DIR/recent.tsv" ]; then
  echo "ERROR: could not list the channel. Is Chrome still logged into Vimeo?"; tail -3 "$HOME_DIR/list_errors.log"; exit 1
fi

TODAY=$(date +%Y%m%d)
RETRY_SINCE=$(date -v-${RETRY_DAYS}d +%Y%m%d)
title_date() {  # prints YYYYMMDD from a title, or the year + 0201, or nothing
  if [[ "$1" =~ ([0-9]{1,2})[/_]([0-9]{1,2})[/_]([0-9]{2,4}) ]]; then
    local y=${BASH_REMATCH[3]}; [ ${#y} -eq 2 ] && y=$((2000 + 10#$y))
    printf "%04d%02d%02d" "$y" "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))"
  elif [[ "$1" =~ (20[0-9]{2}) ]]; then printf "%s0201" "${BASH_REMATCH[1]}"; fi
}

added=0; fetched=0
while IFS=$'\t' read -r id title; do
  echo "$title" | grep -qiE "trsb|school board|budget comm|budcom|joint meeting|public hearing|deliberative session" || continue
  echo "$title" | grep -qiE "60 seconds|sixty seconds|district recap" && continue
  d=$(title_date "$title")
  [ -n "$d" ] && { [ "$d" -lt "$START" ] || [ "$d" -gt "$TODAY" ]; } && continue
  if ! cut -f1 captions/index.tsv | grep -qx "$id"; then
    printf "%s\t%s\n" "$id" "$title" >> captions/index.tsv; added=$((added+1)); echo "New meeting: $title"
  fi
  # Download captions if this meeting has none yet and is recent enough to retry.
  if ! ls captions/"$id".*.vtt >/dev/null 2>&1 && { [ -z "$d" ] || [ "$d" -ge "$RETRY_SINCE" ]; }; then
    "$YTDLP" --cookies-from-browser "$BROWSER" --skip-download --write-subs --write-auto-subs \
      --sub-langs "en.*" --sub-format vtt --sleep-requests 1 \
      -o "captions/%(id)s.%(ext)s" "https://vimeo.com/$id" >/dev/null 2>> "$HOME_DIR/download_errors.log" </dev/null
    if ls captions/"$id".*.vtt >/dev/null 2>&1; then fetched=$((fetched+1)); echo "Captions downloaded: $title"
    else echo "No captions yet: $title (will retry)"; fi
  fi
done < "$HOME_DIR/recent.tsv"

python3 pipeline/build.py || { echo "ERROR: build failed"; exit 1; }

if [ -n "$(git status --porcelain captions public corrections.tsv)" ]; then
  git add captions public corrections.tsv
  git commit -q -m "Weekly update: $added new meeting(s), $fetched caption file(s)"
  git push -q && echo "Pushed to GitHub. The site updates in about a minute." || echo "ERROR: git push failed"
else
  echo "No changes."
fi
