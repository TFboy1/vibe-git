FROM node:24-bookworm-slim AS build
WORKDIR /srv/vibe-git
COPY package*.json ./
COPY apps/cli/package.json apps/cli/
COPY apps/host/package.json apps/host/
COPY apps/web/package.json apps/web/
COPY packages/protocol/package.json packages/protocol/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/vibe-git
ENV NODE_ENV=production VIBE_GIT_DATA_DIR=/var/lib/vibe-git HOST=0.0.0.0 PORT=8787
COPY --from=build /srv/vibe-git/node_modules ./node_modules
COPY --from=build /srv/vibe-git/packages/protocol ./packages/protocol
COPY --from=build /srv/vibe-git/apps/host/dist ./apps/host/dist
COPY --from=build /srv/vibe-git/apps/host/package.json ./apps/host/package.json
COPY --from=build /srv/vibe-git/apps/web/dist-agile ./apps/web/dist-agile
RUN mkdir -p /var/lib/vibe-git && chown node:node /var/lib/vibe-git
USER node
EXPOSE 8787
CMD ["node","apps/host/dist/index.js"]
