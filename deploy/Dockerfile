FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/relay/package.json packages/relay/package.json
RUN npm ci --no-audit --no-fund
COPY packages/protocol/src/ packages/protocol/src/
COPY packages/relay/src/ packages/relay/src/
RUN npm run build --workspace @agentdeck/relay \
    && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=build /app/node_modules/ws/ ./node_modules/ws/
COPY --from=build /app/packages/relay/dist/relay.mjs ./relay.mjs
USER node
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "/app/relay.mjs"]
