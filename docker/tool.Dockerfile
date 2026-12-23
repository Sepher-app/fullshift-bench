FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pip bubblewrap socat \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /bin/sh fullshift \
 && mkdir -p /work && chown fullshift /work
ARG PACKAGES=""
RUN if [ -n "$PACKAGES" ]; then npm install -g --no-fund --no-audit $PACKAGES; fi
ARG DOWNLOADS=""
COPY docker/fetch.mjs /fullshift-build/fetch.mjs
RUN if [ -n "$DOWNLOADS" ]; then node /fullshift-build/fetch.mjs; fi
USER fullshift
WORKDIR /work
