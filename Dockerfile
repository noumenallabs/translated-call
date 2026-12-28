# The hosted translator for several clients (docs/HOSTING.md). Not needed on the owner's own computer.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY config/store.example.json ./config/
USER node
ENV METRICS_DIR=/tmp/metrics
CMD ["node", "src/hosted/main.ts"]
