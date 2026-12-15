# The image for run_python and run_shell. Omni runs every container from it
# with no network, a read-only root, every capability dropped, as uid 65534,
# with memory, CPU, process and file-size limits (tools/sandbox.mjs).
#
#   docker build -t omni-sandbox:tools stacks/sandbox
#
# Adapted from Fraymus Ultimate install/sandbox/Dockerfile stages 1-3
# (Apache-2.0, Copyright 2026 Vaughn Scott). Left out: the GitHub and Vercel
# stage and its token wrappers. Publishing is a floor here: an agent asks the
# owner and the owner publishes, never a sandbox with a token in it.
FROM node:22.23.5-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS nodesrc

FROM python:3.12-slim-bookworm
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl procps libatomic1 \
       ffmpeg fonts-dejavu-core fontconfig git \
    && pip install playwright Pillow \
    && playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*
COPY --from=nodesrc /usr/local/bin/node /usr/local/bin/node
COPY --from=nodesrc /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && node --version && npm --version
ENV HOME=/work PATH=/work/tools/bin:/usr/local/bin:/usr/bin:/bin NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /work
USER 65534:65534
