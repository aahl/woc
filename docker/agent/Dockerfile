# ACP agent 的基础运行镜像（doc/agent.md §9.1）。
# 镜像只放 Node 运行时和通用工具，不预装 agent；agent 由 profile 的 preinstall
# 装到 /opt/agents，会话容器只读复用。
FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN useradd -u 10001 -m -d /home/agent -s /usr/sbin/nologin agent \
 && mkdir -p /opt/agents \
 && chown -R agent:agent /opt/agents

USER agent

ENV HOME=/home/agent \
    NPM_CONFIG_PREFIX=/opt/agents \
    PATH=/opt/agents/bin:/opt/agents/node_modules/.bin:$PATH

WORKDIR /home/agent

CMD ["node", "--version"]
