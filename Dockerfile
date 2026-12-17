FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.mjs chat.mjs prewarm.mjs ./
COPY public ./public

# Cache Scramjet/Wisp client packages in the image so startup doesn't need npm.
RUN node prewarm.mjs

ENV HOST=0.0.0.0 PORT=8080 AUTO_OPEN=0
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1

CMD ["node", "server.mjs"]
