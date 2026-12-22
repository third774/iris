#!/bin/sh
set -eu
headers=${NODE_INCLUDE:-$(node -p 'require("node:path").resolve(process.execPath,"../../include/node")')}
mkdir -p build
cc -std=c11 -O2 -Wall -Wextra -Werror -I"$headers" -shared -fPIC src/peer.c -o build/peer.node
