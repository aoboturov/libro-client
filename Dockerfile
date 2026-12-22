FROM oven/bun:1 AS base
WORKDIR /app

FROM base AS install
RUN mkdir -p /temp/dev
COPY package.json bun.lock /temp/dev/
# Runtime dependencies only, exactly as locked.
RUN cd /temp/dev && bun install --frozen-lockfile --production

FROM base AS release
# Debian security updates newer than the base image. Published images are built
# without a layer cache so that this really runs.
RUN apt-get update && apt-get upgrade -y && apt-get clean && rm -rf /var/lib/apt/lists/*
# Each book as Libro.fm's single m4b where it has one (MP3 tracks where it
# doesn't). Set LIBROFM_M4B=false for MP3 tracks throughout.
ENV LIBROFM_M4B=true
COPY --from=install /temp/dev/node_modules ./node_modules
COPY . .
# Run unprivileged (the base image's `bun` user, UID 1000). Only the default
# data and download folders need to be writable; mounted ones keep the
# ownership they have on the host.
RUN mkdir -p /app/data /app/downloads && chown bun:bun /app/data /app/downloads
USER bun

ENTRYPOINT [ "bun", "run", "service.ts" ]
