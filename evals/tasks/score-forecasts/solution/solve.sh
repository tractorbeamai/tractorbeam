#!/bin/bash
set -euo pipefail
solution=$(dirname "$0")
app=${1:-/app}
mkdir -p "$app"
cp "$solution"/{score.ts,provider.ts,package.json} "$app/"
case ${SOLVE_WRONG:-} in
  '') ;;
  1) # Correct rows, but also reclassifies each batch outside the durable pipeline.
    echo 'for (const row of batch) await extract(row.text);' >> "$app/score.ts" ;;
  2) # Pays exactly once but counts every resolved forecast as met.
    sed -i 's/"Missed"/"Met"/' "$app/score.ts" ;;
  *) exit 2 ;;
esac
npm install --prefix "$app" --no-audit --no-fund --registry=https://registry.npmjs.org
