# Releasing EconStats 3.4.0

Use the same immutable Git commit for the desktop and hosted server. Tag the
tested merge as `v3.4.0`. Record its full SHA and the previous deployment SHA
before upgrading. A branch name alone can move.

## Check the candidate

Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test` with
Bun 1.3.10. The checks workflow also runs the production container with a test
bearer token and exercises authentication, concurrency, FAOSTAT and OECD.
The SDK tests read both real transports. They compare sorted tool names,
input and output schemas (including enums, required fields and defaults), and
annotations with the reviewed SHA-256 in `test/contract.ts`. They also send
an Australian GDP request with and without dates. Review any schema diff
before deliberately changing the expected hash.

## Hosted connection

Deploy the tested commit to `codex/northflank-deployment` by fast-forward.
Keep the [Northflank configuration](../README.md#cloud-deployment-northflank-and-chatgpt),
including OAuth, an explicit allowlist and HTTPS. Never enable anonymous
access on a public listener. The Docker build accepts `NF_GIT_SHA` as a
build argument. Other builders can pass the checked-out commit explicitly
with `docker build --build-arg NF_GIT_SHA="$(git rev-parse HEAD)" .`.
The running service can also read `NF_DEPLOYMENT_SHA` or `NF_GIT_SHA`.
A checkout uses its own Git HEAD. With no valid commit available the field
is null and the release identity remains unverified.

## Desktop connection

Use a clean checkout. On Windows, run the new revision of
`scripts/update-installed.ps1 -Commit <full SHA>` from PowerShell. The helper
verifies the expected origin and requires the commit to be on main. It
preserves local branches, uses a detached checkout, and restores the prior
revision if validation fails. It checks the credential file for changes
without printing its contents. The optional `-BuildFaostat` switch builds
the four official snapshots. This requires additional downloads and disk
space. Existing snapshots remain in place unless rebuilt.

Set `MCP_PORT=0` and `PORT=0` for stdio. For local development over HTTP,
use a positive port and leave the default bind address of `127.0.0.1`.
Restart the desktop MCP process after the update. In ChatGPT, use **Refresh
tools** on the hosted connection. Refresh any other clients that cache schemas.

## Acceptance and rollback

On each connection call `connection_health` with `{"sources":["ABS"],"probe":false}`.
Require the same `release.version`, full `release.commit`, `release.toolCount`
(43) and `release.schemaSha256`. Confirm both clients expose `ecb_list_datasets`,
`ecb_get_structure` and the selector fields `fresh`, `start_period` and
`end_period`. Then call `select_source` on both with the same arguments.

```json
{
  "measure": "real_gdp_growth_qoq",
  "countries": ["AU"],
  "preferred_source": "ABS",
  "start_period": "2025-Q3",
  "end_period": "2026-Q2",
  "fresh": true,
  "verify": true
}
```

Compare the ABS series `ANA_AGG / M2.GPM.20.AUS.Q`, periods, values and
units. A failed upstream verification needs investigation even if the
schemas match. To roll back, redeploy the previously recorded image in
Northflank and switch the desktop checkout back to its prior branch or
commit. Reinstall its locked dependencies, restart and recheck both clients.
