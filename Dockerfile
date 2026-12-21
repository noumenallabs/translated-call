# Production container for translated-call (SPEC v1.2 section 5)
# Requires Node.js >= 22.18 (executes TypeScript directly, no build step).
FROM node:22-slim

ENV NODE_ENV=production \
    PORT=8080 \
    METRICS_DIR=/app/metrics

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy only runtime files (never .env, results/, metrics/, .git/, test/, docs/)
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node config ./config
COPY --chown=node:node test-set ./test-set

RUN mkdir -p /app/metrics && chown -R node:node /app/metrics

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.ts"]
