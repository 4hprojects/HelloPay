# One image for the web server, the receipt worker and the notifier. compose.staging.yml picks the command.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts/create-admin.js scripts/grant-role.js scripts/reset-sign-in.js scripts/rekey.js scripts/check-integrity.js scripts/hold-restored.js scripts/local-database.js ./scripts/
# A new named volume copies this owner, so the app can write without running as root.
RUN mkdir -p /data/evidence && chown -R node:node /data && chmod 700 /data/evidence
USER node
EXPOSE 4100
CMD ["node", "src/server.js"]
