#!/usr/bin/env bash
# Downloads the real video file the video tests use (crates/pacs-core/tests/video.rs) into
# DIR, checks its digest, and prints PACS_TEST_VIDEO=<path>. A copy that is there and
# matches is kept. The file is OHIF's test data (MIT), a horse's eye filmed by an ESCAPE
# CX-PRIME at Freie Universität Berlin: H.264 in an MP4, 47 MB, too large to keep here.
#
#   scripts/fetch-video-sample.sh DIR
set -euo pipefail

dir=${1:?usage: fetch-video-sample.sh DIR}
commit=97b3d147505f65075cddaa5cbbc7b810c6656ece
name=OT.1.3.6.1.4.1.5962.99.3.434174349.6916.500660925.201.dcm
sha256=c2f5704d51e1d080c7edb8ac3e71801c529f34d50cbb13f3e7a4683545d891bb
url="https://raw.githubusercontent.com/OHIF/viewer-testdata/$commit/dcm/mixedVideo/video/$name"

mkdir -p "$dir"
file="$dir/$name"
matches() { echo "$sha256  $1" | sha256sum --check --status; }

if [ ! -f "$file" ] || ! matches "$file"; then
  curl -fsSL --retry 3 -o "$file.part" "$url"
  if ! matches "$file.part"; then
    echo "error: $url is not the file expected (sha256 $sha256)" >&2
    rm -f "$file.part"
    exit 1
  fi
  mv "$file.part" "$file"
fi
echo "PACS_TEST_VIDEO=$file"
