$ErrorActionPreference = 'Stop'
$pcIp = '192.168.25.229'
$localIps = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
  $_.OperationalStatus -eq [System.Net.NetworkInformation.OperationalStatus]::Up
} | ForEach-Object { $_.GetIPProperties().UnicastAddresses } | Where-Object {
  $_.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork
} | ForEach-Object { $_.Address.IPAddressToString }

if ($pcIp -notin $localIps) {
  Write-Host "L'indirizzo $pcIp non è assegnato a questo PC. Verifica la rete locale." -ForegroundColor Red
  exit 2
}

Write-Host 'Giacenze sarà disponibile sulla rete locale del PC.' -ForegroundColor Green
Write-Host "Indirizzo tablet: http://$pcIp`:8765/" -ForegroundColor Cyan
Write-Host 'Lascia aperta questa finestra per mantenere attivo il server. Premi Ctrl+C per fermarlo.'
& (Join-Path $PSScriptRoot 'server_giacenze.ps1') -NoBrowser -ListenAddress $pcIp
exit $LASTEXITCODE
