# syntax=docker/dockerfile:1
# No build step and no runtime dependencies: Node 26 runs the TypeScript
# sources directly (type stripping), so the image is the base image + src/.
FROM node:26-alpine

ENV NODE_ENV=production \
    ASG_SESSION_FILE=/data/asg-session.json \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8080 \
    TZ=Asia/Tbilisi

WORKDIR /app
COPY package.json ./
COPY src ./src
RUN mkdir -p /data && chown node:node /data && chmod 700 /data

USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.HTTP_PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "src/main.ts"]
