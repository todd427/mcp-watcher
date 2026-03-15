FROM node:22-alpine

WORKDIR /app
COPY watcher.js .

# No npm dependencies — pure Node stdlib only

CMD ["node", "watcher.js"]
