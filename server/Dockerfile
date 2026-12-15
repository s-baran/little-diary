FROM node:24-alpine

# Zero zależności z npm — cały backend stoi na module node:sqlite z rdzenia Node 24.
# tzdata jest tylko po to, żeby TZ w logach miało sens; dane trzymamy w epoch ms,
# a całą arytmetykę dat robi przeglądarka w strefie telefonu.
RUN apk add --no-cache tzdata

# Budowany z kontekstem calego repo: `docker build -f server/Dockerfile .`
# Uklad w kontenerze jest taki sam jak przed podzialem repo na web/ i server/
# (/app/server.js, /app/public/), wiec istniejace instalacje dzialaja bez zmian.
WORKDIR /app
COPY server/server.js ./
COPY web ./public

RUN mkdir -p /data && chown -R node:node /data /app
USER node

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
