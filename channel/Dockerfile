# Self-host image: the channel server on Node + SQLite. The server has no dependencies, so nothing to install.
# Build from channel/:  docker build -t tacit-channels .
# Run behind Caddy, nginx or a Cloudflare Tunnel (see docker-compose.yml); TLS is not handled in this container.
FROM node:22-alpine
WORKDIR /app
COPY package.json LICENSE ./
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 CHANNEL_DB=/data/channels.sqlite
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/node/server.js"]
