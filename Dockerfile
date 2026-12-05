# syntax=docker/dockerfile:1
FROM ghcr.io/astral-sh/uv:0.13.13 AS uv

FROM node:24-alpine3.22
ARG TARGETARCH
ARG SOULSEEK_RS_VERSION=21.0.0
ARG MUSIC_AGENT_REF=b60c08aea47141301a1d50604c5fdaf94f6accf8

# Real lsof: BusyBox's ignores -i/-t, and music-agent's port check then reads every open file as a port holder.
RUN apk add --no-cache ca-certificates curl ffmpeg chromaprint lsof

RUN arch=$([ "$TARGETARCH" = arm64 ] && echo aarch64 || echo x86_64) \
 && curl -fsSL "https://github.com/michel/soulseek-rs/releases/download/v${SOULSEEK_RS_VERSION}/soulseek-rs-v${SOULSEEK_RS_VERSION}-${arch}-unknown-linux-musl.tar.gz" \
  | tar -xz -C /usr/local/bin soulseek-rs

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/python UV_PROJECT_ENVIRONMENT=/opt/music-agent/.venv PATH=/opt/music-agent/.venv/bin:$PATH
ADD --keep-git-dir=false "https://github.com/alchimestre/music-agent.git#${MUSIC_AGENT_REF}" /opt/music-agent
# frida ships glibc wheels only; pyrekordbox needs it just to extract rekordbox's key, which never runs in the pod.
RUN cd /opt/music-agent \
 && uv sync --locked --no-dev --no-editable --python 3.13 --no-install-package frida --no-install-package frida-tools \
 && music-agent --help >/dev/null

WORKDIR /app
COPY harness/package.json harness/package-lock.json ./
RUN npm ci --omit=dev
COPY harness/src ./src
CMD ["node", "src/main.ts"]
