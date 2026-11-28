#!/usr/bin/env bash
# Første gangs oppsett på Cloudflare: D1-database, hemmeligheter og utrulling.
# Krever enten `npx wrangler login` eller CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID).
# Trygt å kjøre på nytt: eksisterende database og hemmeligheter beholdes med --keep.
set -euo pipefail
cd "$(dirname "$0")/.."

KEEP=${1:-}
W="npx wrangler"

# 1. Database
if grep -q '00000000-0000-0000-0000-000000000000' wrangler.toml; then
  echo "→ Oppretter D1-databasen «leaf»"
  ID=$($W d1 create leaf 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [ -n "$ID" ] || { echo "Fant ikke database-id"; exit 1; }
  sed -i.bak "s/00000000-0000-0000-0000-000000000000/$ID/" wrangler.toml && rm wrangler.toml.bak
fi
echo "→ Migrerer databasen"
$W d1 migrations apply leaf --remote

# 2. Hemmeligheter (genereres lokalt, sendes rett til Cloudflare, skrives ikke til disk)
if [ "$KEEP" != "--keep" ]; then
  SETUP_CODE=$(node -e 'console.log(require("crypto").randomBytes(12).toString("base64url"))')
  HOOK_SECRET=$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')
  VAPID=$(node scripts/gen-vapid.mjs)
  echo "$SETUP_CODE" | $W secret put SETUP_CODE
  echo "$HOOK_SECRET" | $W secret put HOOK_SECRET
  echo "$VAPID" | sed -n 's/^VAPID_PUBLIC_KEY=//p' | $W secret put VAPID_PUBLIC_KEY
  echo "$VAPID" | sed -n 's/^VAPID_PRIVATE_JWK=//p' | $W secret put VAPID_PRIVATE_JWK
fi

# 3. Utrulling
$W deploy

if [ "$KEEP" != "--keep" ]; then
  echo
  echo "================================================================"
  echo " Oppsettkode (første passkey):  $SETUP_CODE"
  echo " Webhook-hemmelighet (EMQX):    $HOOK_SECRET"
  echo " Ta vare på begge nå – de vises ikke igjen."
  echo "================================================================"
fi
