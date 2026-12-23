FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY decision-service.mjs smoke.mjs ./
ENV NODE_ENV=production HOST=:: PORT=8080 ROLEBOOK_DECISION_SERVICE_CONFIG=/app/decision-service.mjs
USER node
EXPOSE 8080
CMD ["node", "node_modules/@rolebook/decision-service/dist/server/bin.js"]
