#!/bin/sh
# Both scenes have a lit backdrop all the way to the bottom, even in dark mode.
# A frame with missing lower rows can still decode and play at 30 fps.
set -eu
if [ "$#" -eq 0 ]; then
  echo "Usage: sh pages/artwork/verify.sh <film.mp4> ..." >&2
  exit 2
fi

failed=0
for file do
  stats=$(ffmpeg -nostdin -v error -xerror -i "$file" -an \
    -vf 'crop=iw:8:0:ih-8,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-' \
    -f null -)
  # In limited-range BT.709 black is 16. The dimmest intact night shot is > 30.
  printf '%s\n' "$stats" | awk -F= -v file="$file" '
    /^lavfi\.signalstats\.YAVG=/ {
      count++
      if ($2 + 0 < 20) {
        bad++
        printf "%s: black bottom edge at frame %d (%.3f s)\n", file, count, (count-1)/30
      }
    }
    END {
      printf "%s: %d/480 frames, %d black edges\n", file, count, bad
      exit (count != 480 || bad > 0)
    }
  ' || failed=1
done
exit "$failed"
