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
        ffmpeg python3 python3-venv libopus0 ca-certificates \
    && python3 -m venv /opt/ts3speakbot/venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt ./
RUN /opt/ts3speakbot/venv/bin/pip install --no-cache-dir -r requirements.txt

COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY *.js ./
RUN mkdir -p /var/lib/ts3speakbot && chown -R node:node /app /var/lib/ts3speakbot /opt/ts3speakbot/venv

USER node
CMD ["node", "index.js"]
