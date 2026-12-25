#!/usr/bin/env bash
# Packs RowRipple, installs that file in an empty folder and uses it there, as a user would.
set -euo pipefail
folder=$(mktemp -d)
file=$(npm pack --silent --pack-destination "$folder")
cd "$folder"
echo '{"private":true}' > package.json
npm install --ignore-scripts --no-audit --no-fund "./$file"
npx --no-install rowripple --version
node --no-warnings -e "new (require('node:sqlite').DatabaseSync)('app.db').exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT)')"
npx --no-install rowripple run --db ./app.db --json changes.json -- \
  node --no-warnings -e "new (require('node:sqlite').DatabaseSync)('app.db').exec(\"INSERT INTO orders (status) VALUES ('new')\")"
node -e "
  const { changes } = JSON.parse(require('node:fs').readFileSync('changes.json', 'utf8'));
  require('node:assert').deepEqual(changes.map((c) => [c.kind, c.after.status]), [['added', 'new']]);
  console.log('The installed package reports the one added row.');"
