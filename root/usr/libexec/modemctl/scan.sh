#!/bin/sh
# Run a full network scan (AT+QSCAN) in the background for the Cell Info page.
# Uses the quectel Lua tools' AT port lock, and pauses the other services
# that poll the port (LED bars, watchdog) so they neither talk over the scan
# nor mistake the scan's silence for an outage.

OUT=/tmp/modemctl-scan.out
LOG=/tmp/modemctl-scan.log
PIDFILE=/var/run/modemctl-scan.pid
TIMEOUT=240

log() {
	echo "$(date '+%F %T') $*" >> "$LOG"
}

PAUSED=
resume() {
	for s in $PAUSED; do
		/etc/init.d/$s start
		log "resumed $s"
	done
	rm -f "$PIDFILE"
}

: > "$LOG"
: > "$OUT"
echo $$ > "$PIDFILE"
trap resume EXIT
trap 'exit 1' INT TERM

if [ ! -f /usr/lib/lua/quectel/init.lua ]; then
	log "error: the scan needs the quectel Lua tools (/usr/lib/lua/quectel), which are not installed"
	exit 1
fi

for s in 5g-led-bars 5g-watchdog; do
	if [ -x /etc/init.d/$s ] && /etc/init.d/$s running >/dev/null 2>&1; then
		/etc/init.d/$s stop
		PAUSED="$PAUSED $s"
		log "paused $s"
	fi
done

log "scanning LTE and 5G NR (usually 1-3 minutes)"
if lua /usr/libexec/modemctl/qscan.lua "$TIMEOUT" 'AT+QSCAN=3,1' > "$OUT" 2>> "$LOG"; then
	log "scan finished: $(grep -c '+QSCAN' "$OUT") cells found"
else
	log "scan failed"
fi
