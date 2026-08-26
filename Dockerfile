FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY prisma ./prisma/
RUN npx prisma generate
COPY src ./src/
EXPOSE 3000
CMD ["node", "src/index.js"]
