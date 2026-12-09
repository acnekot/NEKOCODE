# Build from the repository root: docker build -f infra/relay/Dockerfile .
FROM node:26.13.1-slim AS deps
WORKDIR /repo
# Node 26 no longer ships corepack.
RUN npm install -g pnpm@12.14.0
COPY . .
# Only the relay and the workspace packages it imports; scripts belong to the desktop and mobile apps.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter t3code-relay...

FROM node:26.13.1-slim
ENV NODE_ENV=production \
    RELAY_DATA_DIR=/data \
    PORT=8080
WORKDIR /repo
COPY --from=deps /repo /repo
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080 8081 8082
WORKDIR /repo/infra/relay
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
