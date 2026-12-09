FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY db ./db
COPY public ./public
COPY scripts ./scripts
USER node
EXPOSE 3000
CMD ["sh", "-c", "node src/migrate.js && node src/server.js"]
