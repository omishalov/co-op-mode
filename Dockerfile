# The relay, in a container: docker build -t co-op-mode-relay .
#   docker run -d -p 8787:8787 -v co-op-mode-relay-data:/data co-op-mode-relay
# Rooms are saved in /data, so keep that on a volume or they are lost with the container.
#
# Two settings, passed with -e:
#   CO_OP_MODE_RELAY_PASSWORD  a password that making a room needs. Joining needs only the room's code.
#                              Without it, anyone who can reach the relay can make rooms on it.
#   CO_OP_MODE_TRUST_PROXY     how many proxies sit in front of the relay, for counting wrong room codes by
#                              the visitor's address. Leave it out when people reach the container directly.
#                              Behind a proxy, the relay's log says what to set it to.
#   CO_OP_MODE_CLOUD_SECRET    the secret a cloud service shows to connect, for rooms hosted in the cloud. See
#                              "Hosting rooms in the cloud" in README.md. The relay holds no model key either way.

# Build stage: the dev dependencies are needed to build the single file, and not after.
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY scripts ./scripts
COPY src ./src
COPY tsconfig.json ./
# There is no .git here, so the build is stamped "unknown" with the time it was made.
RUN npm run build

# Run stage: Node and the one built file, nothing else.
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8787
WORKDIR /app
COPY --from=build /src/dist/co-op-mode.cjs /app/co-op-mode.cjs
RUN mkdir /data && chown node:node /data
# The relay hands out the file it runs, so the file stays owned by root and only readable by the relay.
USER node
VOLUME ["/data"]
EXPOSE 8787
# With $PORT set the relay listens on 0.0.0.0 at that port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "/app/co-op-mode.cjs", "relay", "--data", "/data"]
