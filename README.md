# MCP Watcher

Monitors GitHub repos and the Anthropic changelog for updates.
Sends email via SMTP2GO when something new is found.
Runs as a daily Fly.io cron machine — no cost when idle.

## What it watches

- `modelcontextprotocol/specification` — the MCP spec
- `modelcontextprotocol/typescript-sdk`
- `modelcontextprotocol/python-sdk`
- `modelcontextprotocol/servers`
- `anthropics/anthropic-quickstarts`
- `anthropics/claude-code`
- Anthropic release notes page

Add more repos via the `WATCH_REPOS` env var (comma-separated).

## Deploy

```bash
# 1. Install Fly CLI if needed
curl -L https://fly.io/install.sh | sh

# 2. From this directory
fly launch --no-deploy --name mcp-watcher

# 3. Create the persistent volume for state storage
fly volumes create mcp_watcher_data --size 1 --region lhr

# 4. Set secrets (SMTP2GO API key, not your password)
fly secrets set \
  SMTP_USER="your-smtp2go-username" \
  SMTP_PASS="your-smtp2go-api-key" \
  NOTIFY_TO="todd@foxxelabs.ie" \
  NOTIFY_FROM="mcp-watcher@foxxelabs.ie"

# Optional: GitHub token for higher rate limits (60 → 5000 req/hr)
# fly secrets set GITHUB_TOKEN="ghp_..."

# 5. Deploy
fly deploy

# 6. Set up the daily cron schedule (runs at 08:00 UTC)
fly machine update --schedule daily $(fly machine list --json | jq -r '.[0].id')
```

## Test it

```bash
# Run once manually and see output
fly machine run . --env DRY_RUN=1 --restart-policy no

# Or force a run of the deployed machine
fly machine start $(fly machine list --json | jq -r '.[0].id')
```

## Force a notification (test email)

```bash
# Delete state so everything looks new
fly ssh console -C "rm /data/state.json"
fly machine start $(fly machine list --json | jq -r '.[0].id')
```

## Add a repo

```bash
fly secrets set WATCH_REPOS="modelcontextprotocol/specification,modelcontextprotocol/typescript-sdk,modelcontextprotocol/python-sdk,modelcontextprotocol/servers,anthropics/anthropic-quickstarts,anthropics/claude-code,your/repo"
```

## View logs

```bash
fly logs
```

## Notes

- State is stored in `/data/state.json` on a persistent Fly volume
- If email fails, state is NOT saved — so it retries next run
- The script uses zero npm dependencies (pure Node stdlib)
- SMTP2GO API key goes in SMTP_PASS (not your account password)
  Get it from: https://app.smtp2go.com/settings/apikeys
