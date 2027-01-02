#!/usr/bin/env bash
# Regenerate the hermetic HLS/MP4 media fixtures used by scripts/verify-player.mjs.
# Requires ffmpeg with libx264 + aac. Output is committed under tests/fixtures/player/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/tests/fixtures/player"
HLS="$OUT/hls"

rm -rf "$OUT"
mkdir -p "$HLS"

DURATION=12
GOP=48

# Video-only variants (audio is delivered as separate renditions, like HDPlay4u).
for spec in "360:640x360:220k" "720:1280x720:480k"; do
  IFS=: read -r height size bitrate <<<"$spec"
  ffmpeg -y -loglevel error \
    -f lavfi -i "testsrc2=size=${size}:rate=24" -t "$DURATION" -an \
    -c:v libx264 -preset veryfast -profile:v main -pix_fmt yuv420p \
    -g "$GOP" -keyint_min "$GOP" -sc_threshold 0 \
    -b:v "$bitrate" -maxrate "$bitrate" -bufsize "$bitrate" \
    -f hls -hls_time 4 -hls_playlist_type vod \
    -hls_segment_filename "$HLS/video_${height}_%03d.ts" \
    "$HLS/video_${height}.m3u8"
done

# Audio-only renditions (ADTS AAC in MPEG-TS), distinct tones per language.
for spec in "en:440" "hi:660"; do
  IFS=: read -r lang freq <<<"$spec"
  ffmpeg -y -loglevel error \
    -f lavfi -i "sine=frequency=${freq}:sample_rate=48000:duration=${DURATION}" -vn \
    -c:a aac -b:a 64k -ac 2 \
    -f hls -hls_time 4 -hls_playlist_type vod \
    -hls_segment_filename "$HLS/audio_${lang}_%03d.ts" \
    "$HLS/audio_${lang}.m3u8"
done

cat > "$HLS/subs_en.vtt" <<'EOF'
WEBVTT

00:00:00.000 --> 00:00:04.000
English cue one: hello from the fixture stream

00:00:04.000 --> 00:00:08.000
English cue two: subtitles are working

00:00:08.000 --> 00:00:12.000
English cue three: end of fixture
EOF

cat > "$HLS/subs_es.vtt" <<'EOF'
WEBVTT

00:00:00.000 --> 00:00:04.000
Cue español uno: hola desde el fixture

00:00:04.000 --> 00:00:08.000
Cue español dos: los subtítulos funcionan

00:00:08.000 --> 00:00:12.000
Cue español tres: fin del fixture
EOF

for lang in en es; do
  cat > "$HLS/subs_${lang}.m3u8" <<EOF
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:12
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:12.000,
subs_${lang}.vtt
#EXT-X-ENDLIST
EOF
done

cat > "$HLS/master.m3u8" <<'EOF'
#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio_en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2",URI="audio_hi.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="subs_en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Spanish",LANGUAGE="es",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,URI="subs_es.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=280000,RESOLUTION=640x360,CODECS="avc1.42e01e",AUDIO="audio",SUBTITLES="subs",CLOSED-CAPTIONS=NONE
video_360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=540000,RESOLUTION=1280x720,CODECS="avc1.64001f",AUDIO="audio",SUBTITLES="subs",CLOSED-CAPTIONS=NONE
video_720.m3u8
EOF

# Direct (non-HLS) MP4 with muxed audio.
ffmpeg -y -loglevel error \
  -f lavfi -i "testsrc2=size=640x360:rate=24" \
  -f lavfi -i "sine=frequency=330:sample_rate=48000:duration=6" \
  -t 6 -c:v libx264 -preset veryfast -profile:v main -pix_fmt yuv420p -b:v 220k \
  -c:a aac -b:a 64k -ac 2 -movflags +faststart "$OUT/direct.mp4"

echo "Fixtures written to $OUT"
du -sh "$OUT"
ls -la "$OUT" "$HLS"
