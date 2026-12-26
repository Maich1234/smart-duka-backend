# Phase 4 certification environment

This is a test-only environment. Do not point it at production MongoDB, real
provider accounts, or real customer data.

## Backend

Create a fresh local database named `duqana_phase4_certification`, then copy
`.env.phase4.example` to an untracked local environment file and replace only
the three placeholders with generated test values. The validation script never
prints those values and refuses non-local or production-looking database names.

Run the checks before starting the API:

```powershell
nvm use 22.24.0
node scripts/validatePhase4Env.mjs
node scripts/seedPhase4Fixtures.mjs
node src/server.js
```

The fixture process is idempotent. It uses stable ObjectIds and the requested
`PH4-*` identifiers, creates two shops, and can be rerun without duplicating
the fixture records. It must only be run after the environment check succeeds.

## Web

Use a separate untracked web environment with:

```text
NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:5104/api/v1
NEXT_PUBLIC_SITE_URL=http://127.0.0.1:3104
```

The web dependency tree must be installed with `npm ci` before launching.

## Mobile

Set `EXPO_PUBLIC_API_BASE_URL` to the same local API. Android emulators need a
host alias such as `http://10.0.2.2:5104/api/v1` instead of `127.0.0.1`.

## Offline scenarios

Use browser DevTools offline mode for web. For Android, use the emulator's
network controls or an ADB network toggle after an emulator is installed. Use
only the seeded fixture accounts. Restore connectivity before checking queued
operation reconciliation.
