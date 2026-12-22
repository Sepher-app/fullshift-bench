FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /bin/sh fullshift \
 && mkdir -p /work && chown fullshift /work
USER fullshift
WORKDIR /work
