FROM node:22-slim AS deps

RUN apt-get update \
    && apt-get install -y --no-install-recommends -o Acquire::Retries=3 \
        build-essential python3 pkg-config libopus-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends -o Acquire::Retries=3 \
        ffmpeg python3 libopus0 ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN curl --http1.1 --retry 5 --retry-delay 2 --retry-all-errors -fsSL \
        https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod 755 /usr/local/bin/yt-dlp

WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY dist ./dist
RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 3311
CMD ["node", "dist/index.js"]
