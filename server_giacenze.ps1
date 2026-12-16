param([switch]$NoBrowser, [switch]$Tailscale, [string]$ListenAddress)

$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
$allowedFiles = @('index.html', 'app.js', 'styles.css', 'scan.css', 'manifest.json', 'icon.svg', 'sw.js', 'vendor/tesseract/tesseract.min.js', 'vendor/tesseract/worker.min.js', 'vendor/tesseract/tesseract-core-lstm.js', 'vendor/tesseract/tesseract-core-lstm.wasm', 'vendor/tessdata/ita.traineddata')
$mimeTypes = @{
  '.html' = 'text/html; charset=utf-8'
  '.js' = 'text/javascript; charset=utf-8'
  '.css' = 'text/css; charset=utf-8'
  '.json' = 'application/manifest+json; charset=utf-8'
  '.svg' = 'image/svg+xml'
  '.wasm' = 'application/wasm'
  '.traineddata' = 'application/octet-stream'
}

function Get-ArcaCatalogJson {
  $settings = @{}
  $envDirectory = Join-Path $root 'env'
  if (-not (Test-Path -LiteralPath $envDirectory -PathType Container)) { throw 'Configurazione Arca mancante.' }
  foreach ($envFile in Get-ChildItem -LiteralPath $envDirectory -File | Where-Object { $_.Name -like '.env*' }) {
    foreach ($line in Get-Content -LiteralPath $envFile.FullName) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $name = $matches[1]
        $value = $matches[2].Trim()
        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) { $value = $value.Substring(1, $value.Length - 2) }
        $settings[$name] = $value
      }
    }
  }
  foreach ($required in @('ARCA_DRIVER', 'ARCA_SERVER', 'ARCA_DATABASE', 'ARCA_TRUSTED_CONNECTION')) {
    if ([string]::IsNullOrWhiteSpace($settings[$required])) { throw 'Configurazione Arca incompleta.' }
  }

  $builder = [System.Data.Odbc.OdbcConnectionStringBuilder]::new()
  $builder['Driver'] = $settings['ARCA_DRIVER']
  $builder['Server'] = $settings['ARCA_SERVER']
  $builder['Database'] = $settings['ARCA_DATABASE']
  # Le query del catalogo sono SELECT; il vecchio driver {SQL Server} non
  # supporta ApplicationIntent nella stringa di connessione.
  $builder['Connection Timeout'] = 8
  $trusted = $settings['ARCA_TRUSTED_CONNECTION'].ToLowerInvariant() -in @('true', 'yes', '1')
  $builder['Trusted_Connection'] = $trusted
  if (-not $trusted) {
    if ([string]::IsNullOrWhiteSpace($settings['ARCA_USER']) -or [string]::IsNullOrWhiteSpace($settings['ARCA_PASSWORD'])) { throw 'Credenziali Arca mancanti.' }
    $builder['Uid'] = $settings['ARCA_USER']
    $builder['Pwd'] = $settings['ARCA_PASSWORD']
  }

  $connection = [System.Data.Odbc.OdbcConnection]::new($builder.ConnectionString)
  try {
    $connection.Open()
    $command = $connection.CreateCommand()
    $command.CommandTimeout = 12
    $command.CommandText = "SELECT a.Cd_AR, a.Descrizione, ISNULL(a.Cd_ARMarca, '') AS Produttore, ISNULL(a.Cd_ARMisura, '') AS Unita, g.Descrizione AS Famiglia FROM dbo.AR AS a LEFT JOIN dbo.ARGruppo1 AS g ON g.Cd_ARGruppo1 = a.Cd_ARGruppo1 WHERE a.Cd_ARGruppo1 = 'MAT' ORDER BY a.Cd_AR"
    $reader = $command.ExecuteReader()
    $items = [System.Collections.Generic.List[object]]::new()
    try {
      while ($reader.Read()) {
        $items.Add([pscustomobject]@{
          code = ([string]$reader['Cd_AR']).Trim()
          description = ([string]$reader['Descrizione']).Trim()
          producer = ([string]$reader['Produttore']).Trim()
          unit = ([string]$reader['Unita']).Trim()
          family = 'MAT'
        })
      }
    } finally {
      $reader.Close()
    }
    if ($items.Count -eq 0) { throw 'Nessun articolo Arca del gruppo MAT.' }
    return ConvertTo-Json -InputObject ([object[]]$items.ToArray()) -Depth 4 -Compress
  } finally {
    $connection.Close()
  }
}

$port = 8765
$bindAddress = [System.Net.IPAddress]::Loopback
$displayHost = '127.0.0.1'
if (-not [string]::IsNullOrWhiteSpace($ListenAddress)) {
  try { $bindAddress = [System.Net.IPAddress]::Parse($ListenAddress) } catch { throw "Indirizzo IP non valido: $ListenAddress" }
  if ($bindAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { throw 'È richiesto un indirizzo IPv4.' }
  $displayHost = if ($bindAddress.Equals([System.Net.IPAddress]::Any)) { $null } else { $bindAddress.IPAddressToString }
} elseif ($Tailscale) {
  $tailscaleInterface = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.Name -match 'Tailscale' -or $_.Description -match 'Tailscale' } | Select-Object -First 1
  if (-not $tailscaleInterface) { throw 'Interfaccia Tailscale non trovata. Connetti prima questo PC al tailnet.' }
  $tailscaleAddress = $tailscaleInterface.GetIPProperties().UnicastAddresses | Where-Object { $_.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork } | Select-Object -First 1
  if (-not $tailscaleAddress) { throw 'Indirizzo IPv4 Tailscale non disponibile.' }
  $bindAddress = $tailscaleAddress.Address
  $displayHost = $bindAddress.IPAddressToString
}
$probe = [System.Net.Sockets.TcpListener]::new($bindAddress, $port)
try { $probe.Start(); $probe.Stop() } catch { try { $probe.Stop() } catch {}; throw "La porta locale 8765 è già occupata su $displayHost." }
$url = if ($displayHost) { "http://$displayHost`:$port/" } else { $null }
$server = [System.Net.Sockets.TcpListener]::new($bindAddress, $port)
try {
  $server.Start()
  if ($url) { Write-Host "Giacenze è disponibile su $url" -ForegroundColor Green }
  else { Write-Host "Giacenze è in ascolto su tutte le interfacce, porta $port." -ForegroundColor Green }
  Write-Host 'Lascia aperta questa finestra. Premi Ctrl+C per chiudere il server.'
  if (-not $NoBrowser -and $url) { try { Start-Process $url } catch { Write-Host "Apri questo indirizzo nel browser: $url" } }

  while ($true) {
    $client = $server.AcceptTcpClient()
    try {
      $stream = $client.GetStream()
      $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
      $requestLine = $reader.ReadLine()
      if ([string]::IsNullOrWhiteSpace($requestLine)) { $client.Close(); continue }
      $requestParts = $requestLine.Split(' ')
      $method = $requestParts[0]
      $target = if ($requestParts.Length -gt 1) { $requestParts[1] } else { '/' }
      while ($true) {
        $headerLine = $reader.ReadLine()
        if ([string]::IsNullOrEmpty($headerLine)) { break }
      }

      $status = '200 OK'
      $body = [byte[]]@()
      $contentType = 'text/plain; charset=utf-8'
      if ($method -ne 'GET' -and $method -ne 'HEAD') {
        $status = '405 Method Not Allowed'
        $body = [System.Text.Encoding]::UTF8.GetBytes('Method Not Allowed')
      } else {
        $path = ([System.Uri]::new("http://localhost$target")).AbsolutePath
        if ($path -eq '/api/articoli') {
          try {
            $json = Get-ArcaCatalogJson
            $body = [System.Text.Encoding]::UTF8.GetBytes($json)
            $contentType = 'application/json; charset=utf-8'
          } catch {
            $status = '503 Service Unavailable'
            $body = [System.Text.Encoding]::UTF8.GetBytes('{"error":"Arca non disponibile"}')
            $contentType = 'application/json; charset=utf-8'
            Write-Host 'Arca non disponibile. Il catalogo locale resta utilizzabile.' -ForegroundColor Yellow
            Write-Host "Dettaglio ODBC: $($_.Exception.Message)" -ForegroundColor DarkYellow
          }
        } else {
          $relativePath = [System.Uri]::UnescapeDataString($path.TrimStart('/')).Replace('\', '/')
          if ([string]::IsNullOrWhiteSpace($relativePath)) { $relativePath = 'index.html' }
          if ($relativePath -notin $allowedFiles) {
            $status = '404 Not Found'
            $body = [System.Text.Encoding]::UTF8.GetBytes('Not Found')
          } else {
            $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relativePath.Replace('/', '\')))
            if (-not $filePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
              $status = '404 Not Found'
              $body = [System.Text.Encoding]::UTF8.GetBytes('Not Found')
            } else {
              $contentType = $mimeTypes[[System.IO.Path]::GetExtension($filePath)]
              $body = [System.IO.File]::ReadAllBytes($filePath)
            }
          }
        }
      }

      $length = $body.Length
      $headers = "HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $length`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
      $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headers)
      $stream.Write($headerBytes, 0, $headerBytes.Length)
      if ($method -ne 'HEAD' -and $length -gt 0) { $stream.Write($body, 0, $length) }
      $stream.Flush()
      $client.Close()
    } catch {
      try { $client.Close() } catch {}
      Write-Host "Richiesta non riuscita: $($_.Exception.Message)" -ForegroundColor Red
    }
  }
} finally {
  $server.Stop()
  Write-Host 'Server Giacenze chiuso.'
}
