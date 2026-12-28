#!/usr/bin/env bash
set -euo pipefail
tools=$(mktemp -d)
export RUNNER_TEMP="$tools" GITHUB_PATH="$tools/paths"
ln -s /usr/bin/python3 "$tools/python3"
export PATH="$tools:$tools/go/bin:$PATH"
fetch() {
  curl -fsSL --retry 4 --retry-all-errors --connect-timeout 20 "$1" -o "$tools/$2"
  echo "$3  $tools/$2" | sha256sum -c -
}
sudo apt-get -o Acquire::Retries=4 update -qq
sudo apt-get -o Acquire::Retries=4 install -y --no-install-recommends libarchive-tools jq skopeo
fetch https://github.com/cli/cli/releases/download/v2.104.0/gh_2.104.0_linux_amd64.tar.gz gh.tgz 98cb101ad87dbbd3f6b2f2bfcbd43197ccd07643140121d8a9cfaa91eadbc24e
tar xzf "$tools/gh.tgz" -C "$tools" --strip-components=2 gh_2.104.0_linux_amd64/bin/gh
if [[ "$CIRCLE_JOB" = publish || "$CIRCLE_JOB" = acceptance ]]; then
  printf 'export PATH=%q:$PATH\n' "$tools/bin:$tools/edgeweir-cosign:$tools:$tools/go/bin" >> "$BASH_ENV"
  exit 0
fi
docker buildx create --name edgeweir-ci --driver docker-container --use
docker buildx inspect --bootstrap
git fetch --tags origin
fetch https://github.com/anchore/syft/releases/download/v1.52.0/syft_1.52.0_linux_amd64.tar.gz syft.tgz caeedb81fb0491615f1ebd1761e4145d41ee86dd2cc7bf80669f9f5ad9d6133d
tar xzf "$tools/syft.tgz" -C "$tools" syft
fetch https://go.dev/dl/go1.27.2.linux-amd64.tar.gz go.tgz ecbadb99091a3f46e31f5f934b068b1864eafa7995211b39eaddf76996045fe5
tar xzf "$tools/go.tgz" -C "$tools"
fetch https://github.com/goreleaser/goreleaser/releases/download/v2.18.2/goreleaser_Linux_x86_64.tar.gz goreleaser.tgz 0a96edc9d9bc594e4a41cc4d59467c182062910ab24d9d1f6dd7b667d32606d3
tar xzf "$tools/goreleaser.tgz" -C "$tools" goreleaser
test "$(go version | awk '{print $3}')" = go1.27.2
fetch https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz node.tar.xz "$(curl -fsSL --retry 4 https://nodejs.org/dist/v24.22.1/SHASUMS256.txt | awk '$2=="node-v24.22.1-linux-x64.tar.xz"{print $1}')"
tar xJf "$tools/node.tar.xz" -C "$tools" --strip-components=1
export PATH="$tools/bin:$PATH"
npm install -g pnpm@12.6.0
pnpm --version
bash scripts/ci-cosign.sh
export PATH="$(cat "$GITHUB_PATH"):$PATH"
docker run --privileged --rm tonistiigi/binfmt@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0 --install arm64
git clone --quiet https://github.com/marvinli001/edgeweir-node.git ../edgeweir-node
git -C ../edgeweir-node checkout --detach "$(cat .github/node-revision)"
printf 'export PATH=%q:$PATH\n' "$tools/bin:$tools/edgeweir-cosign:$tools:$tools/go/bin" >> "$BASH_ENV"
