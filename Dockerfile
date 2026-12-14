FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json server.ts adminUi.ts ./
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["bun", "run", "server.ts"]
