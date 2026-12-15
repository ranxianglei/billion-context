# billion-context benchmark — 可复现运行环境
#
# 容器内跑 A/B(opencode2 + billion-context native plugin),模型在宿主 :8399,
# 用 --network host 让容器摸到 127.0.0.1:8399。
#
# 构建:  docker build -t bilibentmark .
#   国内加速(可选,默认官方源保证公开镜像可移植):
#   docker build -t bilibentmark \
#     --build-arg APT_MIRROR=mirrors.tuna.tsinghua.edu.cn \
#     --build-arg NPM_REGISTRY=https://registry.npmmirror.com .
# 跑 smoke: docker run --rm --network host bilibentmark
# 跑指定任务: docker run --rm --network host bilibentmark node run.mjs --task mincraft --arm both --runs 1
FROM node:22-slim

# 镜像加速 ARG(默认空/官方=可移植;国内构建传 --build-arg 提速)
ARG APT_MIRROR=
ARG NPM_REGISTRY=https://registry.npmjs.org

# Java(MC 任务:agent 用 Java 从零写 Minecraft 克隆,判分器要 javac/java)+ git + curl
# 用 openjdk-17:Debian bookworm(node:22-slim 基底)默认源只有 17,无 21;迷你 MC 用 17 足够,agent 代码 target 17。
RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org|http://$APT_MIRROR|g; s|https://deb.debian.org|https://$APT_MIRROR|g" \
        /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    fi; \
    apt-get update && \
    apt-get install -y --no-install-recommends openjdk-17-jdk-headless git curl ca-certificates && \
    rm -rf /var/lib/apt/lists/*

# 固定版本保证可复现:
#   @opencode/cli   -> opencode / opencode2 二进制(平台二进制走 optionalDependencies @opencode/cli-linux-x64)
#   billion-context -> bili + native plugin(dist/agent/opencode-native.js)
# 发版前 benchmark 可传 --build-arg BILI_VERSION=<候选版本> 测待发布版本(默认钉住已知良好版本)。
ARG BILI_VERSION=0.1.219
RUN npm config set registry "$NPM_REGISTRY" \
 && npm install -g @opencode/cli@2.4.5 billion-context@$BILI_VERSION
LABEL bili.version="${BILI_VERSION}"

# harness 的 findBiliNative 读这个 env 定位 native plugin(node 官方镜像 npm 全局根 = /usr/local/lib/node_modules)
ENV BENCH_BILI_NATIVE=/usr/local/lib/node_modules/billion-context/dist/agent/opencode-native.js
# 默认模型端点(容器内 --network host,127.0.0.1 = 宿主)
ENV BENCH_MODEL_ENDPOINT=http://127.0.0.1:8399
ENV BENCH_MODEL=qwen4-35b-a3b
ENV BENCH_OPENCODE_BIN=opencode

WORKDIR /bench
COPY . .

# 默认:smoke 两臂(验证管线)。生产跑法见 README / docker-run.sh。
CMD ["node", "run.mjs", "--task", "smoke", "--arm", "both"]