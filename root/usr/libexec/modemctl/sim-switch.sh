#!/bin/sh
# Switch the modem's primary SIM slot through ModemManager, apply the
# per-slot APN from /etc/config/modemctl, and bring the cellular interface back up.
# Started in the background by the modemctl rpcd backend: sim-switch.sh <1|2>

SLOT="$1"
LOG=/tmp/modemctl-sim-switch.log
PIDFILE=/var/run/modemctl-sim-switch.pid

log() {
	echo "$(date '+%F %T') $*" >> "$LOG"
	logger -t modemctl "$*"
}

modem_path() {
	mmcli -L 2>/dev/null | grep -o '/org/freedesktop/ModemManager1/Modem/[0-9]*' | head -n1
}

modem_state() {
	mmcli -K -m "$1" 2>/dev/null | sed -n 's/^modem\.generic\.state[[:space:]]*:[[:space:]]*//p' | head -n1
}

: > "$LOG"
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

case "$SLOT" in
	1|2) ;;
	*) log "invalid slot '$SLOT'"; exit 1 ;;
esac

M="$(modem_path)"
[ -n "$M" ] || { log "no modem found"; exit 1; }

IFACES="$(uci -q show network | sed -n "s/^network\.\([^.]*\)\.proto='modemmanager'$/\1/p")"

for i in $IFACES; do
	log "bringing down interface $i"
	ifdown "$i"
done

log "switching $M to SIM slot $SLOT"
if ! OUT="$(mmcli -m "$M" --set-primary-sim-slot="$SLOT" 2>&1)"; then
	log "switch failed: $OUT"
	for i in $IFACES; do ifup "$i"; done
	exit 1
fi
log "$OUT"

# The modem re-probes and comes back under a new D-Bus path.
log "waiting for the modem to come back"
n=0
M2=
while [ $n -lt 120 ]; do
	sleep 3
	n=$((n + 3))
	M2="$(modem_path)"
	[ -n "$M2" ] || continue
	ST="$(modem_state "$M2")"
	case "$ST" in
		disabled|enabling|enabled|searching|registered|connecting|connected)
			log "modem $M2 is $ST"
			break ;;
		locked)
			log "modem $M2 is locked: the SIM in slot $SLOT needs a PIN; unlock it before connecting"
			break ;;
		failed)
			log "modem $M2 failed: $(mmcli -K -m "$M2" | sed -n 's/^modem\.generic\.state-failed-reason[[:space:]]*:[[:space:]]*//p') (is there a SIM in slot $SLOT?)"
			break ;;
	esac
done
[ -n "$M2" ] || log "modem did not come back within ${n}s"

APN="$(uci -q get modemctl.slot$SLOT.apn)"
if [ -n "$APN" ]; then
	CHANGED=0
	for i in $IFACES; do
		if [ "$(uci -q get network.$i.apn)" != "$APN" ]; then
			log "setting APN of $i to '$APN'"
			uci set network.$i.apn="$APN"
			CHANGED=1
		fi
	done
	if [ $CHANGED = 1 ]; then
		uci commit network
		ubus call network reload
	fi
fi

if [ -x /etc/init.d/modemctl ]; then
	log "applying slot $SLOT TTL / hop-limit settings"
	/etc/init.d/modemctl reload
fi

for i in $IFACES; do
	log "bringing up interface $i"
	ifup "$i"
done

log "done"
