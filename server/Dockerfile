# Server image for Railway. It fixes the Node.js version and the install step in the repository, so a change in the
# hosting provider's builder cannot change them. The server needs no service variables to build; they are read at run time.
FROM node:24.24.0-bookworm-slim

# The previous builder set production mode; keep it (database TLS, CORS and error detail depend on it).
ENV NODE_ENV=production

# Uploads are held in /app/uploads only until the picture is saved to the database. The production volume is mounted
# elsewhere (/app/server/uploads) and is not used by the server.
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

CMD ["node", "server.js"]
