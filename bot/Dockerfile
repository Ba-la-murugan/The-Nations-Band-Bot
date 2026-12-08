# Nations BAND Bot image (PLAN R23, ROADMAP T-P1-13).
# Node is pinned to bot/.node-version; the runtime image carries no build tools and runs
# as the non-root "node" user. The browser is a separate shared container (BROWSER_URL).

FROM node:24.22.1-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# No lifecycle scripts from dependencies, and no dev dependencies in the image.
RUN npm ci --omit=dev --ignore-scripts

FROM node:24.22.1-bookworm-slim
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app

# curl is only for the internal /live check (SPECS S14); nothing else is installed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY content ./content
COPY migrations ./migrations
COPY scripts/save-session.js scripts/migrate.js ./scripts/

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/live" || exit 1

CMD ["node", "src/index.js"]
