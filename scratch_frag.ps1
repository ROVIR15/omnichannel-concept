function Target-Tunnel {
    if (-not (Get-Command ngrok -ErrorAction SilentlyContinue)) {
        Write-Host "install ngrok first: choco install ngrok  (or scoop install ngrok)"
        exit 1
    }
    Write-Host "Leave this running. Webhook URL = <public-url>/webhooks/meta"
    if ($NgrokDomain) {
        Write-Host "Using stable domain: https://$NgrokDomain"
        & ngrok http $Port --domain=$NgrokDomain
    } else {
        Write-Host "No NGROK_DOMAIN set â€” the URL will change on every restart."
        Write-Host "Claim a free static domain at https://dashboard.ngrok.com/domains, then set"
        Write-Host "NGROK_DOMAIN=your-name.ngrok-free.app in .env to stop re-pasting into Meta."
        & ngrok http $Port
    }
}
