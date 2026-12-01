# Copy luci-app-modemctl straight onto a router over SSH (no SDK build needed).
# Usage: .\install.ps1 [-Router root@192.168.1.1]
# Uses a single SSH connection: one archive in, post-install steps run on the router.
param(
	[string]$Router = 'root@192.168.1.1'
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

$tmp = Join-Path ([IO.Path]::GetTempPath()) "modemctl-$PID"
$stage = Join-Path $tmp 'stage'
New-Item -ItemType Directory -Force $stage | Out-Null

try {
	# Lay files out at their final paths under /
	Copy-Item -Recurse (Join-Path $here 'root\usr') $stage
	New-Item -ItemType Directory -Force (Join-Path $stage 'etc') | Out-Null
	Copy-Item -Recurse (Join-Path $here 'root\etc\init.d') (Join-Path $stage 'etc')
	Copy-Item -Recurse (Join-Path $here 'root\etc\uci-defaults') (Join-Path $stage 'etc')
	New-Item -ItemType Directory -Force (Join-Path $stage 'www') | Out-Null
	Copy-Item -Recurse (Join-Path $here 'htdocs\*') (Join-Path $stage 'www')
	# Default config goes to a staging path; it only replaces a missing /etc/config/modemctl.
	Copy-Item (Join-Path $here 'root\etc\config\modemctl') (Join-Path $stage 'usr\share\modemctl-default.conf')

	# Archives made on Windows carry 0666 modes and may carry CRLF; rpcd refuses world-writable plugins.
	$post = @'
set -e
cd /
S="usr/libexec/modemctl/sim-switch.sh usr/libexec/modemctl/scan.sh usr/libexec/modemctl/qscan.lua etc/init.d/modemctl etc/uci-defaults/90-luci-app-modemctl"
for f in $S; do sed -i 's/\r$//' "/$f"; chmod 0755 "/$f"; done
chmod 0755 /usr/libexec/modemctl /www/luci-static/resources/view/modemctl
chmod 0644 /usr/share/rpcd/ucode/modemctl.uc /usr/share/rpcd/acl.d/luci-app-modemctl.json \
	/usr/share/luci/menu.d/luci-app-modemctl.json /usr/share/ucitrack/luci-app-modemctl.json \
	/usr/share/modemctl-default.conf /www/luci-static/resources/view/modemctl/*.js
rm -f /www/luci-static/resources/view/modemctl/ttl.js
[ -f /etc/config/modemctl ] || cp /usr/share/modemctl-default.conf /etc/config/modemctl
/etc/uci-defaults/90-luci-app-modemctl && rm -f /etc/uci-defaults/90-luci-app-modemctl
/etc/init.d/modemctl enable
/etc/init.d/modemctl start
rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/* 2>/dev/null || true
/etc/init.d/rpcd restart
sleep 2
ubus -v list modemctl
rm -f /usr/share/modemctl-post.sh
'@ -replace "`r`n", "`n"
	[IO.File]::WriteAllText((Join-Path $stage 'usr\share\modemctl-post.sh'), $post)

	# Archive files only, no directory entries: tar on Windows records directories
	# as 0777, and extracting them would make /usr, /www etc. world-writable.
	# Missing directories are created by the router's tar with normal permissions.
	$list = Join-Path $tmp 'files.txt'
	$files = Get-ChildItem -Recurse -File $stage | ForEach-Object {
		$_.FullName.Substring($stage.Length + 1).Replace('\', '/')
	}
	[IO.File]::WriteAllText($list, ($files -join "`n") + "`n")

	$tarFile = Join-Path $tmp 'modemctl.tar'
	tar -cf $tarFile -n -C $stage -T $list
	if ($LASTEXITCODE) { throw 'Creating the archive failed' }

	# The archive (which carries the post-install script) goes in over stdin.
	# Windows PowerShell mangles binary pipes between native programs, so let cmd.exe redirect.
	$remote = 'tar -xf - -C / && sh /usr/share/modemctl-post.sh'

	Write-Host "Installing on $Router ..."
	cmd /c "ssh -o ServerAliveInterval=10 $Router `"$remote`" < `"$tarFile`""
	if ($LASTEXITCODE) { throw "Install failed (ssh exit code $LASTEXITCODE)" }
}
finally {
	Remove-Item -Recurse -Force $tmp
}

Write-Host 'Done. Reload LuCI and open the Modem menu.'
