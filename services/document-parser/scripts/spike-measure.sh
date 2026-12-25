#!/usr/bin/env bash
# Spike harness: one extraction in a fresh standard-1-sized container, then its cgroup peak memory.
# usage: spike-measure.sh <image> <file> <query> [mime]
set -u
image=$1 file=$2 query=${3:-} mime=${4:-application/pdf}
name=dp-spike-$$
docker run -d --name "$name" --cpus 0.5 --memory 4g -p 18080:8080 "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1' EXIT
for _ in $(seq 50); do curl -sf localhost:18080/health >/dev/null && break; sleep 0.2; done
start=$(date +%s.%N)
code=$(curl -s -o /tmp/spike-out.$$ -w '%{http_code}' --data-binary @"$file" -H "content-type: $mime" "localhost:18080/extract$query")
end=$(date +%s.%N)
peak=$(docker exec "$name" cat /sys/fs/cgroup/memory.peak)
python3 -I -c "import sys;print('http=%s wall=%.1fs peak=%.0f MiB bytes_out=%s'%(sys.argv[1],float(sys.argv[3])-float(sys.argv[2]),int(sys.argv[4])/1048576,sys.argv[5]))" "$code" "$start" "$end" "$peak" "$(stat -c %s /tmp/spike-out.$$)"
tail -c 300 /tmp/spike-out.$$ | tail -n 2 | cut -c1-300
rm -f /tmp/spike-out.$$
