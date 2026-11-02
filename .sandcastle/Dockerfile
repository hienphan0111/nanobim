FROM node:22-bookworm

# Install system dependencies
RUN apt-get update && apt-get install -y \
  git \
  curl \
  jq \
  python3 \
  python3-pip \
  && rm -rf /var/lib/apt/lists/*

# Contract package validator (docs/prd/validation/validate_package.py); pins match
# docs/prd/validation/requirements.txt so agents can run it inside the sandbox.
RUN pip3 install --no-cache-dir --break-system-packages \
  "jsonschema>=4.26,<5" "openapi-spec-validator>=0.8,<1" "PyYAML>=6,<7" "rfc3986-validator>=0.1.1,<1"

# Extra root CAs from certs/*.crt (host-local, gitignored): this host's antivirus
# HTTPS scanning (Kaspersky/Bkav) re-signs API traffic and broke agents with
# SELF_SIGNED_CERT_IN_CHAIN. The system bundle then covers curl/git/gh/python,
# and NODE_EXTRA_CA_CERTS covers the Claude Code and Node clients.
COPY certs/ /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Install GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# Backend (apps/backend): uv installs the pinned Python and the locked deps per project.
RUN pip3 install --no-cache-dir --break-system-packages "uv>=0.9,<1"
# Keep the venv out of the bind-mounted worktree: its Linux symlinks (lib64) cannot be
# deleted from Windows and break host `uv sync` and worktree cleanup.
ENV UV_PROJECT_ENVIRONMENT=/home/agent/.venvs/backend

# PostgreSQL server binaries so backend integration tests can start a throwaway
# cluster (initdb/pg_ctl) as the agent user; no service runs in the image.
RUN apt-get update && apt-get install -y postgresql \
  && rm -rf /var/lib/apt/lists/*
ENV PATH="/usr/lib/postgresql/15/bin:$PATH"

# Agent and Revit add-in (agent/, revit-addin/): .NET 8 SDK, plus the .NET 10 SDK for the
# Revit 2027 lane (net10.0-windows). Windows-only targets build with
# EnableWindowsTargeting; Revit itself never runs here.
RUN curl -fsSL https://packages.microsoft.com/config/debian/12/packages-microsoft-prod.deb -o /tmp/ms.deb \
  && dpkg -i /tmp/ms.deb && rm /tmp/ms.deb \
  && apt-get update && apt-get install -y dotnet-sdk-8.0 dotnet-sdk-10.0 \
  && rm -rf /var/lib/apt/lists/*
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1

# Install Codex CLI. Pinned, and must stay >= 0.153.0 (the floor for
# gpt-6-astra) and in step with the host CLI that writes the auth.json this
# image reads through the bind-mounted CODEX_HOME.
RUN npm install -g @openai/codex@0.162.1

# Build-args for UID/GID alignment: sandcastle docker build-image
# defaults these to the host user's UID/GID so image-built files
# and bind-mounted files share an owner without runtime chown.
ARG AGENT_UID=1000
ARG AGENT_GID=1000

# Rename the base image's "node" user to "agent" and align UID/GID.
RUN groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node
USER ${AGENT_UID}:${AGENT_GID}

# Install Claude Code CLI
RUN curl -fsSL https://claude.ai/install.sh | bash

# Add Claude to PATH
ENV PATH="/home/agent/.local/bin:$PATH"

WORKDIR /home/agent

# In worktree sandbox mode, Sandcastle bind-mounts the git worktree at /home/agent/workspace
# and overrides the working directory to /home/agent/workspace at container start.
# Structure your Dockerfile so that /home/agent/workspace can serve as the project root.
ENTRYPOINT ["sleep", "infinity"]
