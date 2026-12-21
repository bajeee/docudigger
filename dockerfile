# Build the modified source rather than downloading the upstream release.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json npm-shrinkwrap.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    DOCUDIGGER_DOCKER=true \
    DOCUDIGGER_STATE_DIR=/data/state \
    AMAZON_PROFILE_DIR=/data/state/browser \
    AMAZON_OTP_FILE=/data/state/amazon-otp \
    FILE_DESTINATION_FOLDER=/data/invoices \
    LOG_PATH=/data/logs \
    RECURRING=true \
    RECURRING_PATTERN="0 8,20 * * *" \
    ONLY_NEW=true \
    DEBUG=false \
    TZ=Europe/Berlin
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation dumb-init util-linux tzdata xvfb x11vnc novnc websockify && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node bin/run ./bin/run
COPY --chown=node:node docker-entrypoint.sh /app/docker-entrypoint.sh
RUN mkdir -p /data/invoices /data/state /data/logs && chown -R node:node /data
USER node
ENTRYPOINT ["dumb-init", "--", "/app/docker-entrypoint.sh"]
CMD ["node", "bin/run", "scrape", "all"]
