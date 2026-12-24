FROM node:24.23.0-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc
COPY --from=ghcr.io/astral-sh/uv:0.12.9 /uv /usr/local/bin/
RUN UV_PYTHON_INSTALL_DIR=/opt/python uv venv --python 3.13 /opt/verifier \
    && uv pip install --python /opt/verifier/bin/python harbor-rewardkit==0.2.4
RUN mkdir /app && chown node:node /app
USER node
WORKDIR /app
RUN /opt/verifier/bin/rewardkit --help > /dev/null
