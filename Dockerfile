FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Mount a persistent volume at /data so links and expert modules survive redeploys.
ENV PLACEPREP_DB=/data/placeprep.db PORT=8787
EXPOSE 8787
CMD ["node", "server/server.js"]
