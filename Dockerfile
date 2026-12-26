FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json server.ts router.ts store.ts console.html ./
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["bun", "run", "server.ts"]
