#!/usr/bin/env bash
# Build RS Print and publish it. Reasoning School deploys to its own server:
#   RS_PRINT_TARGET=user@host:path/ RS_PRINT_SSH="ssh -i ~/.ssh/key" ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
: "${RS_PRINT_TARGET:?set RS_PRINT_TARGET=user@host:path/ (where the built site goes)}"
npx vite build
# the Strength test panel RS Workshop loads (MAKE › Strength test): dist/strength/strength.js
npx vite build -c vite.strength.config.js
# gzip copies of the big files, for servers that hand them to browsers that take gzip
find dist -type f \( -name "*.wasm" -o -name "*.js" \) -size +20k -exec gzip -9 -k -f {} \;
du -sh dist
rsync -a --delete -e "${RS_PRINT_SSH:-ssh}" dist/ "$RS_PRINT_TARGET"
echo "published to $RS_PRINT_TARGET"
