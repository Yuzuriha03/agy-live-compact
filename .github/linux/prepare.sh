#!/usr/bin/env bash
set -euo pipefail

download() {
  curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 180 --proto '=https' "$1" -o "$2"
}

base="$RUNNER_TEMP/agy-dist"
mkdir -p "$base"
cli=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz
sha=2de21550d8eebf98b21e7c5bbb430dadece3dc66a1ae021cab3feeab2fe42b76fc5729f446f4d7158f645225034b78465dcbdbcda4b7cab20500744de58fba6b
if [[ ! -f "$base/cli.tar.gz" ]] || ! printf '%s  %s\n' "$sha" "$base/cli.tar.gz" | sha512sum --check --status; then
  download "$cli" "$base/cli.tar.gz"
  printf '%s  %s\n' "$sha" "$base/cli.tar.gz" | sha512sum --check
fi
if [[ ${1:-} == cli ]]; then exit 0; fi

if ! command -v bwrap >/dev/null; then
  sudo apt-get -qq update
  sudo apt-get install -y --no-install-recommends bubblewrap
fi

mkdir -p "$base/root" "$base/repo" "$base/tools"
git archive HEAD | tar -xf - -C "$base/repo"
cp "$(command -v node)" "$base/tools/node"
cd "$base"

mkdir -m 700 tools/certificate
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=inventory.invalid \
  -addext subjectAltName=DNS:inventory.invalid,IP:127.0.0.1 \
  -keyout tools/certificate/key.pem -out tools/certificate/cert.pem

server=https://images.linuxcontainers.org
download "$server/streams/v1/images.json" index.json
jq -e --arg name "$DISTRIBUTION:amd64:default" '
  .products[$name].versions | .[keys[-1]].items["root.tar.xz"]
' index.json > image.json
image=$(jq -er .path image.json)
[[ "$image" == "images/${DISTRIBUTION/:/\/}/amd64/default/"*/rootfs.tar.xz ]]
printf '%s\n' "$image"
download "$server/$image" rootfs.tar.xz
printf '%s  rootfs.tar.xz\n' "$(jq -er .sha256 image.json)" | sha256sum --check
tar -xJf rootfs.tar.xz -C root --no-same-owner --no-same-permissions --no-xattrs --no-acls \
  --exclude='./dev/*' --exclude='dev/*' --exclude='./proc/*' --exclude='proc/*' --exclude='./sys/*' --exclude='sys/*'

tar -xzf cli.tar.gz -C tools antigravity
ln -s antigravity tools/agy

# The host user maps to an empty home in the isolated filesystem.
uid=$(id -u)
gid=$(id -g)
login=$(getent passwd "$uid")
group=$(getent group "$gid")
profile=$(cut -d: -f6 <<< "$login")
[[ $profile == /home/* ]]
for folder in root/home root/opt root/etc; do
  [[ -d "$folder" && ! -L "$folder" ]]
  chmod u+w "$folder"
done
mkdir -p "root$profile" root/opt/{repo,tools} repo/node_modules
awk -F: -v id="$uid" '$3 != id' root/etc/passwd > passwd
awk -F: -v id="$gid" '$3 != id' root/etc/group > group
printf '%s\n' "$login" >> passwd
printf '%s\n' "$group" >> group
tr -d '-' < /proc/sys/kernel/random/uuid > machine-id
