FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/web ./apps/web
COPY packages/contracts ./packages/contracts
COPY packages/domain/publishing/writing-presets.ts packages/domain/publishing/writing-preset-schema.ts ./packages/domain/publishing/
RUN npm run build:web

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production APP_HOST=0.0.0.0 PORT=7476 ASSET_OBJECT_DIRECTORY=/var/lib/jaryn/objects
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && install -d -m 700 -o node -g node /var/lib/jaryn/objects
COPY --chown=node:node packages ./packages
COPY --chown=node:node scripts/migrate.ts ./scripts/migrate.ts
COPY --chown=node:node apps/api ./apps/api
COPY --chown=node:node apps/worker ./apps/worker
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
USER node
EXPOSE 7476
CMD ["node", "apps/api/index.ts"]

FROM postgres:18-bookworm AS recovery
WORKDIR /app
ENV NODE_ENV=production ASSET_OBJECT_DIRECTORY=/var/lib/jaryn/objects
RUN install -d -m 700 -o 1000 -g 1000 /var/lib/jaryn/objects
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime --chown=1000:1000 /app/node_modules ./node_modules
COPY --chown=1000:1000 package.json ./
COPY --chown=1000:1000 packages ./packages
COPY --chown=1000:1000 scripts/deployment-recovery.ts ./scripts/deployment-recovery.ts
USER 1000:1000
ENTRYPOINT ["node", "scripts/deployment-recovery.ts"]
CMD ["--help"]

FROM runtime AS app
