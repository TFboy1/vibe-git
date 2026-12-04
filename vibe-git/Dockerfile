FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY apps/cli/package.json apps/cli/
COPY apps/host/package.json apps/host/
COPY apps/web/package.json apps/web/
COPY packages/protocol/package.json packages/protocol/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps ./apps
COPY --from=build /app/scripts/serve-vnext.mjs /app/scripts/vnext-access.mjs ./scripts/
RUN mkdir -p /data && chown node:node /data
USER node
ENV VIBE_GIT_DATA_DIR=/data HOST=0.0.0.0 PORT=8787
EXPOSE 8787
CMD ["node", "scripts/serve-vnext.mjs"]
