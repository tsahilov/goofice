# Run manually in PowerShell 7.1 or later, after publishing the Worker.
# Values are entered interactively and never passed as command-line arguments.
if ($PSVersionTable.PSVersion -lt [version]'7.1') {
  Write-Host 'PowerShell 7.1 or later is required for masked input. Run: pwsh -NoProfile -File .\set-webhook.ps1'
  exit 1
}
$ErrorActionPreference = 'Stop'
$workerWebhook = 'https://gooffice-bot.kipyatok06.workers.dev/webhook'
$token = Read-Host -MaskInput 'TELEGRAM_BOT_TOKEN'
$webhookSecret = Read-Host -MaskInput 'TELEGRAM_WEBHOOK_SECRET (the value configured in Cloudflare)'

try {
  if ($token -cnotmatch '^\d+:[A-Za-z0-9_-]+$' -or $webhookSecret -cnotmatch '^[A-Za-z0-9_-]{1,256}$') {
    Write-Host 'Invalid token or webhook secret format. Nothing changed.'
    exit 1
  }
  $api = 'https://api.telegram.org/bot' + $token
  $me = Invoke-RestMethod -Uri ($api + '/getMe') -Method Post -MaximumRedirection 0 -TimeoutSec 15
  if (-not $me.ok -or $me.result.username -ne 'gooffice_updates_bot') {
    Write-Host 'The token does not belong to @gooffice_updates_bot. Nothing changed.'
    exit 1
  }
  $before = Invoke-RestMethod -Uri ($api + '/getWebhookInfo') -Method Post -MaximumRedirection 0 -TimeoutSec 15
  if (-not $before.ok -or ($before.result.url -and $before.result.url -ne $workerWebhook)) {
    Write-Host 'An unexpected webhook is configured or could not be verified. Nothing changed.'
    exit 1
  }
  $payload = @{ url = $workerWebhook; secret_token = $webhookSecret; allowed_updates = @('message', 'callback_query')
    max_connections = 1; drop_pending_updates = $false } | ConvertTo-Json -Compress
  $result = Invoke-RestMethod -Uri ($api + '/setWebhook') -Method Post -ContentType 'application/json' -Body $payload -MaximumRedirection 0 -TimeoutSec 15
  $info = Invoke-RestMethod -Uri ($api + '/getWebhookInfo') -Method Post -MaximumRedirection 0 -TimeoutSec 15
  if (-not $result.ok -or -not $info.ok -or $info.result.url -ne $workerWebhook) {
    Write-Host 'Could not confirm webhook registration.'
    exit 1
  }
  Write-Host ('Webhook confirmed: ' + $workerWebhook)
  Write-Host ('Pending updates: ' + $info.result.pending_update_count)
} catch {
  # The exception or HTTP request URL may contain the bot token.
  Write-Host 'Telegram API request failed. Check the credentials and connectivity; the webhook may already have been set.'
  exit 1
} finally {
  Remove-Variable token, webhookSecret, api, payload -ErrorAction SilentlyContinue
}
