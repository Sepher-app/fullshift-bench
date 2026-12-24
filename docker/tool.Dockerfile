FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-pip bubblewrap socat \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --gid 64001 fullshift \
 && useradd --uid 64001 --gid 64001 --create-home --shell /bin/sh fullshift \
 && mkdir -p /work && chown fullshift /work
# The tool is installed by a user of its own, only under /opt. So no program of the tool, and no script it runs while
# it is installed, can change a program of the system: the box program starts as root from this image's node.
RUN groupadd --gid 64002 fullshift-build \
 && useradd --uid 64002 --gid 64002 --create-home --shell /bin/sh fullshift-build \
 && mkdir -p /opt/fullshift-tools && chown -R fullshift-build:fullshift-build /opt
COPY docker/fetch.mjs /fullshift-build/fetch.mjs
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/fullshift-tools/bin
USER fullshift-build
ARG PACKAGES=""
RUN if [ -n "$PACKAGES" ]; then npm install -g --prefix /opt/fullshift-tools --no-fund --no-audit $PACKAGES; fi
ARG DOWNLOADS=""
RUN if [ -n "$DOWNLOADS" ]; then node /fullshift-build/fetch.mjs; fi
USER fullshift
WORKDIR /work
