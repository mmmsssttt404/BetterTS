FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY *.js ./
RUN mkdir -p /var/lib/ts3aibot /opt/ts3aibot/avatars && chown -R node:node /app /var/lib/ts3aibot /opt/ts3aibot

USER node
CMD ["node", "index.js"]
