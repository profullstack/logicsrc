# LogicSRC connectors

These are development packages for OpenAI and Claude Code. They are not listed in either catalog. Deploy the PWA with both database migrations available before connecting. The canonical connector URL is https://app.logicsrc.com/api/plugin/mcp.

## Connect

- ChatGPT and Claude web clients with custom connectors enabled can use the URL above and choose OAuth.
- Codex CLI runs `codex mcp add logicsrc --url https://app.logicsrc.com/api/plugin/mcp` followed by `codex mcp login logicsrc`.
- Claude Code runs `claude mcp add --transport http logicsrc https://app.logicsrc.com/api/plugin/mcp` and authenticates from /mcp. Alternatively use `claude --plugin-dir ./integrations/claude-plugin`.
- LogicSRC itself uses `logicsrc login` for browser or device login. Keep its CLI keys local. The existing `logicsrc mcp` standards server is separate.

## Verify before release

Use a test account with one active team and one inactive membership. Ask which teams you belong to. Only the active slug should appear. Ask for the count, then request a vault value. No tool can retrieve it. Verify denial, expiry and revocation. Run `node --test apps/pwa/test/plugin.test.mjs` after installing workspace dependencies.

Only teams:read is granted. Public clients register one allowed redirect, then use authorization code + S256 PKCE. The grant lasts one hour with no refresh. Existing CLI credentials are rejected by the plugin. Confirm the current client callback URLs and cross-client interoperability in staging. Review Postgres migration and CSRF integration, rate limits, product icons, privacy documentation and submission metadata before publishing.
