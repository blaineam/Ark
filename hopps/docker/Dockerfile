# Hopps as a mesh node in Docker (e.g. on a NAS). Build from the ARK root (Hopps imports
# Rocket's App Store Connect client):
#   docker build -f hopps/docker/Dockerfile -t hopps:local .
# This node collects, keeps a full copy of the data and serves the dashboard. Claude jobs and
# Xcode builds stay on the Mac (a "worker"); actions here are forwarded to it.
FROM node:26-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-color-emoji fonts-noto-cjk ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown node:node /data

WORKDIR /opt/ark
COPY --chown=node:node hopps/ ./hopps/
COPY --chown=node:node rocket/lib/ ./rocket/lib/
COPY --chown=node:node rocket/package.json ./rocket/package.json
COPY --chown=node:node release/channel.mjs ./release/channel.mjs

# Safe whatever sits in front: no typed Tailscale header, and no "it's local, skip the password".
#
# --no-sandbox: Chromium's sandbox needs user namespaces, which Docker's default seccomp profile
# blocks, so the renderer is NOT sandboxed here. It renders public social pages in the same
# container that holds this node's secrets and data. If you don't need that, leave the social
# handles unset on this node. To keep the sandbox, set HOPPS_CHROME_FLAGS="" and run the container
# with a seccomp profile that allows Chromium's namespaces (check that PDF reports still render).
ENV HOPPS_HOME=/data \
    ROCKET_CONFIG_DIR=/data/rocket \
    HOPPS_HOST=0.0.0.0 \
    HOPPS_PORT=8787 \
    HOPPS_TRUST_TAILSCALE_HEADERS=0 \
    HOPPS_TRUST_LOOPBACK=0 \
    HOPPS_CHROME=/usr/bin/chromium \
    HOPPS_CHROME_FLAGS=--no-sandbox \
    NODE_ENV=production

USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.HOPPS_PORT||8787)+'/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--no-warnings=ExperimentalWarning", "hopps/hopps.mjs", "serve"]
