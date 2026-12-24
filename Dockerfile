# One image for the web server, the receipt worker and the notifier. compose.staging.yml picks the command.
FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts/create-admin.js scripts/grant-role.js scripts/check-integrity.js scripts/hold-restored.js scripts/local-database.js ./scripts/
# A new named volume copies this owner, so the app can write without running as root.
RUN mkdir -p /data/evidence && chown -R node:node /data && chmod 700 /data/evidence
USER node
EXPOSE 4100
CMD ["node", "src/server.js"]
