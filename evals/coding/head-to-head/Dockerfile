# One image per third-party coding agent for the head-to-head eval (see README.md).
#
# Build with an EMPTY folder as the context, so nothing of the machine can reach a layer:
#   docker build -f evals/coding/head-to-head/Dockerfile --target claude   -t neore-h2h-claude   "$(mktemp -d)"
#   docker build -f evals/coding/head-to-head/Dockerfile --target opencode -t neore-h2h-opencode "$(mktemp -d)"
#
# Both agents are the linux-aarch64 binaries the ACP registry lists (cdn.agentclientprotocol.com/registry/v1/latest/registry.json,
# read 2026-12-23), downloaded here and refused unless their sha256 is the registry's. The toolchains are the same kinds the first-party
# tasks and the polyglot slice run: node, python3, cargo and go, copied from the official images (no installer runs in this build), and the test tools of the check image
# (pytest and the TypeScript compiler at the same pinned versions: the pilot's first run showed an agent without pytest losing minutes to a closed network). The runs have no network,
# so everything an agent may need is installed here, at build time, which may use one. `images.sh probe` checks the tools of both images against the check image's.
# No key, no login and no config of any person is in an image: the launcher gives the agent an empty home and a placeholder key.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM golang:1.27.3-bookworm@sha256:dc0963f32053e4bc451d24d87e3892d42d01021b61f093e98eb95c0352bb84b0 AS go
FROM rust:1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS rust

FROM ${NODE_IMAGE} AS typescript
ARG TYPESCRIPT_VERSION=6.0.3
RUN npm install --prefix /opt/typescript --no-audit --no-fund --ignore-scripts "typescript@${TYPESCRIPT_VERSION}"

FROM ${NODE_IMAGE} AS fetch
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*

FROM fetch AS fetch-claude
ARG CLAUDE_ACP_VERSION=0.119.2
ARG CLAUDE_ACP_SHA256=aabd21e155e23adcc9ee79eb832ea5da3f7a5abf163638472b762c7c2a47cf64
RUN curl -fsSL --retry 3 -o /tmp/agent.tar.gz "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v${CLAUDE_ACP_VERSION}/claude-agent-acp-linux-arm64.tar.gz" \
 && echo "${CLAUDE_ACP_SHA256}  /tmp/agent.tar.gz" | sha256sum -c - \
 && mkdir /opt/agent && tar -xzf /tmp/agent.tar.gz -C /opt/agent --no-same-owner

FROM fetch AS fetch-opencode
ARG OPENCODE_VERSION=2.6.7
ARG OPENCODE_SHA256=0dfa90d9c80b232d017b6d14432306e47ed491eb9e99efdf2a8c2b4e261ee184
RUN curl -fsSL --retry 3 -o /tmp/agent.tar.gz "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-arm64.tar.gz" \
 && echo "${OPENCODE_SHA256}  /tmp/agent.tar.gz" | sha256sum -c - \
 && mkdir /opt/agent && tar -xzf /tmp/agent.tar.gz -C /opt/agent --no-same-owner

FROM ${NODE_IMAGE} AS base
# gcc is the linker cargo needs; git is what an agent expects of a repository; python3 runs the Python tasks, with pytest installed beside it (the same version as the check image's).
ARG PYTEST_VERSION=9.0.3
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git python3 python3-pip gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --break-system-packages --no-cache-dir "pytest==${PYTEST_VERSION}"
COPY --from=typescript /opt/typescript /opt/typescript
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=go /usr/local/go /usr/local/go
# The host user of the Mac (uid 501, gid 20) writes the task folder; it needs a passwd entry or Node's os.userInfo() throws.
ARG AGENT_UID=501
ARG AGENT_GID=20
RUN (getent group ${AGENT_GID} >/dev/null || groupadd -g ${AGENT_GID} agentgrp) \
 && useradd -u ${AGENT_UID} -g ${AGENT_GID} -d /home/agent -s /bin/bash agent
# The home, the caches and the cargo/go state are tmpfs at run time: the image is read-only.
ENV HOME=/home/agent \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/tmp/cargo-home \
    GOCACHE=/tmp/go-cache \
    GOPATH=/tmp/go \
    GOTOOLCHAIN=local \
    GOFLAGS=-mod=mod \
    GOPROXY=off \
    PATH=/opt/typescript/node_modules/.bin:/usr/local/cargo/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
USER agent

FROM base AS claude
COPY --from=fetch-claude /opt/agent /opt/agent
ENTRYPOINT ["/opt/agent/claude-agent-acp"]

FROM base AS opencode
COPY --from=fetch-opencode /opt/agent /opt/agent
ENTRYPOINT ["/opt/agent/opencode", "acp"]
