#!/bin/sh
# Encode one Blender scene. Pass light or dark, then optionally the frames directory.
set -eu
case "${1:-}" in
  light) suffix='' ;;
  dark) suffix='-dark' ;;
  *) echo 'Choose light or dark.' >&2; exit 1 ;;
esac

frames=${2:-pages/artwork/frames}
input="$frames/banner-$1"
out="$frames/site"
if [ ! -s "$input/0480.bmp" ]; then
  echo "Wait for Blender to finish rendering all 480 frames in $input." >&2
  exit 1
fi
mkdir -p "$out"

# Use the same frames and soundtrack at every size. Keep digits and glyphs sharp
# when scaling down and place the MP4 index before the media for progressive playback.
ffmpeg -y -xerror -framerate 30 -start_number 1 -i "$input/%04d.bmp" -i "$frames/music.wav" \
  -filter_complex_threads 3 -filter_complex "
    [0:v]split=3[large][medium][small];
    [large]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,unsharp=5:5:0.45:3:3:0[uhd];
    [medium]scale=1920:1080:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p,unsharp=3:3:0.32:3:3:0[hd];
    [small]scale=1600:900:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p,unsharp=3:3:0.25:3:3:0[compact]" \
  -map '[uhd]' -map 1:a -c:v libx264 -threads 6 -preset medium -crf 18 -g 60 \
    -colorspace bt709 -color_trc bt709 -color_primaries bt709 \
    -c:a aac -b:a 192k -movflags +faststart "$out/dogeCalendar-4k$suffix.mp4" \
  -map '[hd]' -map 1:a -c:v libx264 -threads 3 -preset medium -crf 17 -g 30 \
    -colorspace bt709 -color_trc bt709 -color_primaries bt709 \
    -c:a aac -b:a 192k -movflags +faststart "$out/dogeCalendar$suffix.mp4" \
  -map '[compact]' -an -c:v libx264 -threads 3 -preset medium -crf 19 -g 60 \
    -colorspace bt709 -color_trc bt709 -color_primaries bt709 \
    -movflags +faststart "$out/banner$suffix.mp4"

sh "$(dirname "$0")/verify.sh" "$out/banner$suffix.mp4" "$out/dogeCalendar$suffix.mp4" "$out/dogeCalendar-4k$suffix.mp4"

ffmpeg -y -i "$out/dogeCalendar-4k$suffix.mp4" -frames:v 1 -update 1 "$input/first.png"
cwebp -q 95 "$input/first.png" -o "$out/banner$suffix.webp"
ffmpeg -y -i "$input/0017.bmp" -vf scale=1920:1080 -q:v 2 -frames:v 1 -update 1 "$out/poster$suffix.jpg"
