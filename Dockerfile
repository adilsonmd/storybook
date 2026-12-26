FROM node:24-alpine

WORKDIR /app

# Sem dependências externas (usa node:sqlite nativo) — build instantâneo e leve
COPY package.json server.js ./
COPY lib ./lib
COPY scripts ./scripts
COPY public ./public

# Pasta persistente: contas, bases dos usuários e arquivos .graph.json
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data
# APP_SECRET é obrigatória em produção e vem do ambiente, nunca da imagem

EXPOSE 3000

# Limite de heap enxuto para instâncias com pouca RAM
CMD ["node", "--max-old-space-size=256", "server.js"]
