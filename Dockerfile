# syntax=docker/dockerfile:1
FROM ghcr.io/astral-sh/uv:0.13.13 AS uv

FROM node:24-alpine3.22
ARG SOULSEEK_RS_VERSION=21.0.0
ARG MUSIC_AGENT_REF=30156cdaf822fa1ab659169d262d6ae69603095c
# Must match the vendor/loudness_normalizer submodule commit at MUSIC_AGENT_REF.
ARG LOUDNESS_NORMALIZER_REF=16e2bc517751dae13c167598ed82dea72eb4b204
ARG SPOGO_VERSION=0.13.3
ARG MUSIC_TAGGER_REF=119e843bd4c8d1260a6dcefef563c841012a31b0

# Real lsof: BusyBox's ignores -i/-t, and music-agent's port check then reads every open file as a port holder.
RUN apk add --no-cache ca-certificates curl ffmpeg chromaprint lsof

# uname, not TARGETARCH: the classic builder (Compose on the VM) leaves TARGETARCH empty.
RUN arch=$(uname -m) \
 && curl -fsSL "https://github.com/michel/soulseek-rs/releases/download/v${SOULSEEK_RS_VERSION}/soulseek-rs-v${SOULSEEK_RS_VERSION}-${arch}-unknown-linux-musl.tar.gz" \
  | tar -xz -C /usr/local/bin soulseek-rs

RUN go_arch=$([ "$(uname -m)" = aarch64 ] && echo arm64 || echo amd64) \
 && curl -fsSL "https://github.com/openclaw/spogo/releases/download/v${SPOGO_VERSION}/spogo_${SPOGO_VERSION}_linux_${go_arch}.tar.gz" \
  | tar -xz -C /usr/local/bin ./spogo
ADD "https://raw.githubusercontent.com/alchimestre/music-tagger/${MUSIC_TAGGER_REF}/skills/music-tagger/taxonomy.json" /opt/music-tagger/taxonomy.json

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/python UV_PROJECT_ENVIRONMENT=/opt/music-agent/.venv PATH=/opt/music-agent/.venv/bin:$PATH
# A tarball, not ADD of a git URL: the classic builder (Compose on the VM) cannot ADD from git.
# GitHub archives leave submodules empty: the normalizer comes separately, at music-agent's pinned submodule commit.
RUN mkdir -p /opt/music-agent/vendor/loudness_normalizer \
 && curl -fsSL "https://github.com/alchimestre/music-agent/archive/${MUSIC_AGENT_REF}.tar.gz" \
  | tar -xz --strip-components=1 -C /opt/music-agent \
 && curl -fsSL "https://github.com/alchimestre/loudness_normalizer/archive/${LOUDNESS_NORMALIZER_REF}.tar.gz" \
  | tar -xz --strip-components=1 -C /opt/music-agent/vendor/loudness_normalizer \
 && test -f /opt/music-agent/vendor/loudness_normalizer/loudness_normalizer.py
# frida ships glibc wheels only; pyrekordbox needs it just to extract rekordbox's key, which never runs here.
RUN cd /opt/music-agent \
 && uv sync --locked --no-dev --no-editable --python 3.13 --no-install-package frida --no-install-package frida-tools \
 && music-agent --help >/dev/null

COPY vm/music-agent.toml /etc/music-agent/config.toml
COPY vm/spogo.toml /etc/spogo/config.toml
ENV MUSIC_AGENT_CONFIG=/etc/music-agent/config.toml SPOGO_CONFIG=/etc/spogo/config.toml \
    STATE_DB=/data/agent.sqlite CROSSROADS_PICKS=/data/crossroads-picks.jsonl

WORKDIR /app
COPY harness/package.json harness/package-lock.json ./
RUN npm ci --omit=dev
COPY harness/src ./src
CMD ["node", "src/main.ts"]
