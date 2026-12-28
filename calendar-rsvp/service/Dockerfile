# Calendar RSVP fixer for Executor: resends Apple Calendar meeting replies in the
# format Outlook/Exchange processes, puts outside invitations into iCloud Calendar and
# emails the answers given on any device. Only reachable on the compose network.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY server.mjs caldav.mjs invites.mjs ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8000
CMD ["node", "server.mjs"]
