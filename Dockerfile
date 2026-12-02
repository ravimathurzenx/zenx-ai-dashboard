FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV HOST=0.0.0.0
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "server/index.js"]
