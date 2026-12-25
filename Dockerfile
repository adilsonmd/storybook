FROM node:24-alpine

WORKDIR /app

# Sem dependências externas (usa node:sqlite nativo) — build instantâneo e leve
COPY package.json server.js db.js ./
COPY public ./public

# Pasta persistente para o SQLite3 e os arquivos .graph.json
RUN mkdir -p /app/data/stories

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data

EXPOSE 3000

# Limite de heap enxuto para instâncias com pouca RAM
CMD ["node", "--max-old-space-size=64", "server.js"]
