#!/bin/zsh -l
# Double-click to run Parley. The first time, this downloads what it needs.
cd "${0:A:h}" || exit 1
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh"
if ! command -v npm >/dev/null; then
  echo "Parley needs Node.js. Install it from https://nodejs.org, then open this again."
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "Parley needs Node.js 22.18 or newer; this is $(node -v). With nvm: nvm install 24"
  exit 1
fi
[ -d node_modules/electron ] || npm install || exit 1
npm start
