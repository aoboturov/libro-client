#!/bin/sh
# Smoke test a built image: does it still start after a base-image, apt or
# package bump? No network, no Libro.fm account.
#
#   docker build -t libro:dev . && tests/smoke.sh libro:dev
set -eu
image=${1:?usage: tests/smoke.sh IMAGE}

uid=$(docker run --rm --network none --entrypoint id "$image" -u)
[ "$uid" != 0 ] || { echo "the image runs as root" >&2; exit 1; }

docker run --rm --network none --entrypoint bun "$image" run cli.ts --help

# Without credentials the service says so and keeps running.
id=$(docker run -d --network none "$image")
trap 'docker rm -f "$id" >/dev/null' EXIT
tries=0
until docker logs "$id" 2>&1 | grep -q "No username or password to log in with"; do
	tries=$((tries + 1))
	if [ "$tries" -ge 30 ]; then
		echo "the service did not start as expected:" >&2
		docker logs "$id" >&2
		exit 1
	fi
	sleep 1
done
[ "$(docker inspect -f '{{.State.Running}}' "$id")" = true ] || { echo "the service exited" >&2; exit 1; }
echo "smoke test passed: $image"
