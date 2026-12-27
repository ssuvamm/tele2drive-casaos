FROM node:22-bookworm-slim
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
# "telegram" pulls in two optional native speed-ups for websockets; plain JS stand-ins avoid a compiler.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/bufferutil node_modules/utf-8-validate && npm cache clean --force
COPY shims/ ./node_modules/
COPY server/ ./
COPY ui/ /app/ui/
COPY LICENSE LICENCA.txt /app/
ENV NODE_ENV=production
USER 1000:1000
EXPOSE 8978
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8978/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
