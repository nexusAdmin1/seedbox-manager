# Crée un raccourci « Seedbox Manager » sur le bureau (et, en option, au démarrage de Windows).
#
#   npm run raccourci                       -> raccourci sur le bureau
#   npm run raccourci -- -Demarrage         -> + lancement automatique à l'ouverture de session
#   npm run raccourci -- -Supprimer         -> retire les raccourcis créés
#
# Le raccourci lance l'app dans une petite fenêtre réduite et ouvre le navigateur.
param(
  [switch]$Demarrage,
  [switch]$Supprimer
)

$ErrorActionPreference = 'Stop'
$projet = Split-Path -Parent $PSScriptRoot
$nom = 'Seedbox Manager.lnk'
$bureau = [Environment]::GetFolderPath('Desktop')
$startup = [Environment]::GetFolderPath('Startup')
$cibles = @((Join-Path $bureau $nom), (Join-Path $startup $nom))

if ($Supprimer) {
  foreach ($c in $cibles) { if (Test-Path $c) { Remove-Item $c; Write-Host "Supprimé : $c" } }
  return
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js est introuvable. Installe-le (winget install OpenJS.NodeJS.LTS) puis relance." }

$shell = New-Object -ComObject WScript.Shell
function New-Raccourci([string]$chemin) {
  $lnk = $shell.CreateShortcut($chemin)
  $lnk.TargetPath = $node
  $lnk.Arguments = 'server.js --open'
  $lnk.WorkingDirectory = $projet
  $lnk.WindowStyle = 7 # fenêtre réduite
  $lnk.Description = 'Gestion de la seedbox'
  $lnk.IconLocation = "$env:SystemRoot\System32\imageres.dll,-1023"
  $lnk.Save()
  Write-Host "Raccourci créé : $chemin"
}

New-Raccourci (Join-Path $bureau $nom)
if ($Demarrage) { New-Raccourci (Join-Path $startup $nom) }
Write-Host "`nPour fermer l'app : ferme sa fenêtre (réduite dans la barre des tâches)."
