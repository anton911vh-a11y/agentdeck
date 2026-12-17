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
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/data \
    APK_PATH=/app/dist/agentdeck-debug.apk
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=build /app/node_modules/ws/ ./node_modules/ws/
COPY --from=build /app/packages/relay/dist/relay.mjs ./relay.mjs
# Public installers/host bundles/version metadata and the auth-gated APK.
# Prepare dist/ first: bash scripts/build-apk.sh (or node scripts/build-windows-bundle.mjs + APK copy).
# Missing artifacts simply stay unavailable (404) while the relay still starts.
COPY dist/ ./dist/
RUN chown -R node:node /app/dist
USER node
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "/app/relay.mjs"]
