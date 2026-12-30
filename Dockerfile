FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json packages/core/
COPY packages/relay/package.json packages/relay/tsconfig.json packages/relay/
COPY packages/cli/package.json packages/cli/tsconfig.json packages/cli/
COPY packages/web/package.json packages/web/tsconfig.json packages/web/
RUN npm ci --ignore-scripts
COPY packages/core/src packages/core/src
COPY packages/relay/src packages/relay/src
RUN npm run build -w @directo/core && npm run build -w @directo/relay

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=7777
ENV DIRECTO_DATA=/data/relay.jsonl
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/relay/package.json ./packages/relay/package.json
COPY --from=builder /app/packages/relay/dist ./packages/relay/dist
VOLUME ["/data"]
EXPOSE 7777
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:7777/health || exit 1
CMD ["node", "packages/relay/dist/bin.js"]
