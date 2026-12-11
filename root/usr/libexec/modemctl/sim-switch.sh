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

# Number of bands ModemManager knows the modem supports; empty when it
# loaded none (mmcli then prints no length at all).
modem_bands() {
	mmcli -K -m "$1" 2>/dev/null | sed -n 's/^modem\.generic\.supported-bands\.length[[:space:]]*:[[:space:]]*//p' | head -n1
}

# Wait for ModemManager to export the modem again, under a new D-Bus
# path, and set M2 to it and M2_STATE to its state. Returns non-zero if
# it does not come back.
wait_modem() {
	local n=0 ST
	M2=
	M2_STATE=
	while [ $n -lt 120 ]; do
		sleep 3
		n=$((n + 3))
		M2="$(modem_path)"
		[ -n "$M2" ] || continue
		ST="$(modem_state "$M2")"
		case "$ST" in
			disabled|enabling|enabled|searching|registered|connecting|connected)
				log "modem $M2 is $ST"
				M2_STATE="$ST"
				return 0 ;;
			locked)
				log "modem $M2 is locked: the SIM in slot $SLOT needs a PIN; unlock it before connecting"
				M2_STATE="$ST"
				return 0 ;;
			failed)
				log "modem $M2 failed: $(mmcli -K -m "$M2" | sed -n 's/^modem\.generic\.state-failed-reason[[:space:]]*:[[:space:]]*//p') (is there a SIM in slot $SLOT?)"
				M2_STATE="$ST"
				return 0 ;;
		esac
	done
	log "modem did not come back within ${n}s"
	return 1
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

log "waiting for the modem to come back"
if wait_modem; then
	# ModemManager re-probes the modem right after the switch, while the
	# modem is still restarting its own services (MBIM and AT requests
	# time out for a few seconds). It can then come up without the
	# modem's band list, and nothing reloads it: band locking stays
	# broken until ModemManager restarts. Seen on a Quectel RM520N-GL,
	# once in two switches.
	# Only for a modem that came back usable: in "locked" or "failed"
	# (no SIM, SIM PIN) an empty band list is not evidence of that race,
	# and a restart fixes neither state. The next switch reprobes anyway.
	case "$M2_STATE" in
		disabled|enabling|enabled|searching|registered|connecting|connected)
			if [ -z "$(modem_bands "$M2")" ] || [ "$(modem_bands "$M2")" = 0 ]; then
				log "ModemManager did not load the modem's bands; restarting it"
				/etc/init.d/modemmanager restart
				wait_modem
			fi ;;
	esac
fi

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

# A SIM switch also drops the modem's cell lock (Quectel AT+QNWLOCK).
# quectel-5g-tools re-applies its band and cell locks at boot through
# 5g-cell-lock: run it now too, when it has locks to apply (the same test
# as its start_service). It waits lock_boot_wait for the AT port, which is
# mute for a minute or two after a switch, then applies them and clears a
# cell lock that leaves the modem without service.
# Only for a modem that came back usable: with no SIM, a SIM that needs
# its PIN, or no modem at all, every lock would find no service and the
# cell lock would be rolled back for a reason that is not its own.
case "$M2_STATE" in
	disabled|enabling|enabled|searching|registered|connecting|connected) USABLE=1 ;;
	*) USABLE=0 ;;
esac
if [ $USABLE = 1 ] && [ -x /etc/init.d/5g-cell-lock ] && /etc/init.d/5g-cell-lock enabled &&
   [ "$(uci -q get quectel.modem.lock_at_boot)" != 0 ] &&
   { [ -n "$(uci -q get quectel.modem.lte_cells)" ] ||
     [ -n "$(uci -q get quectel.modem.nr5g_cells)" ] ||
     [ -n "$(uci -q get quectel.modem.lte_bands)" ] ||
     [ -n "$(uci -q get quectel.modem.nr5g_bands)" ]; }; then
	WAIT="$(uci -q get quectel.modem.lock_boot_wait || echo 150)"
	log "quectel-5g-tools will re-apply its band and cell locks in about ${WAIT}s (5g-cell-lock; logread -e 5g-lock)"
	/etc/init.d/5g-cell-lock restart
elif [ $USABLE = 0 ] && [ -x /etc/init.d/5g-cell-lock ]; then
	log "modem not usable: quectel-5g-tools' locks were not re-applied; they will be at the next boot or SIM switch"
fi

log "done"
