// SPDX-License-Identifier: Apache-2.0
// rpcd ucode backend for luci-app-modemctl.
// Exposes ubus object "modemctl" that drives ModemManager through mmcli:
// reading/sending/deleting SMS, switching the primary SIM slot, band/mode locking,
// cell/tower information, a full network scan, and TTL/HL status.

'use strict';

import { popen, writefile, unlink, access, readfile, mkdir, glob, stat } from 'fs';
import { cursor } from 'uci';

const HELPER = '/usr/libexec/modemctl/sim-switch.sh';
const SWITCH_PID = '/var/run/modemctl-sim-switch.pid';
const SWITCH_LOG = '/tmp/modemctl-sim-switch.log';

const OPS_DIR = '/etc/modemctl';
const OPS_FILE = OPS_DIR + '/operators.json';

const SCAN_HELPER = '/usr/libexec/modemctl/scan.sh';
const SCAN_PID = '/var/run/modemctl-scan.pid';
const SCAN_OUT = '/tmp/modemctl-scan.out';
const SCAN_LOG = '/tmp/modemctl-scan.log';

const QUECTEL_INFO = '/usr/bin/5g-info';
// quectel-5g-tools' lock tool: when installed, band locks go through it, so
// they live in /etc/config/quectel and are restored at boot with its cell
// locks, and a band list that leaves a locked cell out is refused.
const LOCK_TOOL = '/usr/bin/5g-lock';
// Written by 5g-lock when a cell lock left the modem without service and
// was rolled back.
const LOCK_FAILED = '/etc/5g-cell-lock.failed';
const TTL_FILE = '/usr/share/nftables.d/chain-pre/mangle_postrouting/10-modemctl-ttl.nft';
const SLOT_FILE = '/etc/modemctl/active_slot';
const INIT_SCRIPT = '/etc/init.d/modemctl';

const RE_SMS_PATH = /^\/org\/freedesktop\/ModemManager1\/SMS\/[0-9]+$/;
const RE_BAND = /^(utran|eutran|ngran)-[0-9]+$/;
const RE_MODE = /^(2g|3g|4g|5g)$/;

function q(s) {
	return "'" + replace(`${s}`, "'", "'\\''") + "'";
}

function mm(...args) {
	let p = popen('mmcli ' + join(' ', map(args, q)) + ' 2>&1', 'r');
	if (!p)
		return { rc: -1, out: 'cannot run mmcli' };

	let out = p.read('all');
	let rc = p.close();

	return { rc, out: trim(out ?? '') };
}

function mmj(...args) {
	let r = mm('-J', ...args);

	if (r.rc != 0)
		return null;

	try {
		return json(r.out);
	}
	catch (e) {
		return null;
	}
}

// mmcli prints "--" for unset values
function v(x) {
	return (x == null || x == '--' || x == '') ? null : x;
}

function arr(x) {
	return (type(x) == 'array') ? filter(x, e => v(e) != null) : [];
}

function modem_path() {
	let list = arr(mmj('-L')?.['modem-list']);
	return length(list) ? list[0] : null;
}

function modem_info(m) {
	return mmj('-m', m)?.modem;
}

function sim_info(path) {
	if (!v(path) || path == '/')
		return null;

	let p = mmj('-i', path)?.sim?.properties;

	if (!p)
		return { path };

	return {
		path,
		active: p.active == 'yes',
		iccid: v(p.iccid),
		imsi: v(p.imsi),
		eid: v(p.eid),
		operator: v(p['operator-name']),
		operator_code: v(p['operator-code']),
		sim_type: v(p['sim-type'])
	};
}

function signal_info(m) {
	let s = mmj('-m', m, '--signal-get')?.modem?.signal;

	if (!s)
		return null;

	// signal polling is off until someone enables it
	if (+(v(s.refresh?.rate) ?? 0) == 0)
		mm('-m', m, '--signal-setup=5');

	let clean = (o) => {
		if (type(o) != 'object')
			return null;

		let r = {}, any = false;

		for (let k, val in o) {
			if (v(val) != null) {
				r[k] = val;
				any = true;
			}
		}

		return any ? r : null;
	};

	return {
		umts: clean(s.umts),
		lte: clean(s.lte),
		nr: clean(s['5g'])
	};
}

function pid_running(pidfile) {
	let pid = trim(readfile(pidfile) ?? '');
	return (match(pid, /^[0-9]+$/) && access(`/proc/${pid}`)) ? true : false;
}

function switching() {
	return pid_running(SWITCH_PID);
}

function sh(cmd) {
	let p = popen(cmd + ' 2>/dev/null', 'r');
	if (!p)
		return null;

	let out = p.read('all');
	p.close();

	return out;
}

function load_json(path, fallback) {
	try {
		return json(readfile(path) ?? '') ?? fallback;
	}
	catch (e) {
		return fallback;
	}
}

// Fill in an operator for each slot. SIMs often carry no service provider
// name, and ModemManager only reads the active slot fully, so fall back to
// the network operator for the active SIM and remember it per ICCID, so the
// inactive slot can show the operator it had when it was last active.
function annotate_operators(slots, net_name, net_code) {
	let ops = load_json(OPS_FILE, {});
	let dirty = false;

	for (let s in slots) {
		let sim = s.sim;

		if (!sim)
			continue;

		let known = sim.iccid ? ops[sim.iccid] : null;

		if (sim.operator) {
			sim.operator_source = 'sim';
		}
		else if (s.primary && net_name) {
			sim.operator = net_name;
			sim.operator_source = 'network';
		}
		else if (known?.name) {
			sim.operator = known.name;
			sim.operator_source = 'remembered';
		}

		if (!sim.operator_code)
			sim.operator_code = (s.primary ? net_code : null) ?? known?.code;

		if (s.primary && sim.iccid && sim.operator &&
		    (known?.name != sim.operator || known?.code != sim.operator_code)) {
			ops[sim.iccid] = { name: sim.operator, code: sim.operator_code };
			dirty = true;
		}
	}

	if (dirty) {
		mkdir(OPS_DIR, 0755);
		writefile(OPS_FILE, sprintf('%J', ops));
	}
}

// "cell type: 5gnr, serving: yes, operator id: 31026, nrarfcn: 520110, ..." -> object
function parse_mm_cell(line) {
	let cell = {};

	for (let part in split(line, /,\s*/)) {
		let kv = match(part, /^\s*([^:]+):\s*(.*)$/);

		if (kv)
			cell[replace(trim(kv[1]), ' ', '_')] = trim(kv[2]);
	}

	return cell;
}

function ttl_status() {
	let foreign = [];

	for (let pattern in [ '/usr/share/nftables.d/*/*/*.nft', '/usr/share/nftables.d/*/*.nft', '/etc/nftables.d/*.nft' ]) {
		for (let f in glob(pattern) ?? []) {
			if (f == TTL_FILE)
				continue;

			let body = readfile(f) ?? '';
			let hit = false;

			for (let line in split(body, '\n'))
				if (!match(line, /^\s*#/) && match(line, /(ip ttl|ip6 hoplimit) set/))
					hit = true;

			if (hit)
				push(foreign, { file: f, content: trim(body) });
		}
	}

	let rules = [];

	for (let line in split(sh('nft list chain inet fw4 mangle_postrouting') ?? '', '\n'))
		if (match(line, /(ttl|hoplimit) set/))
			push(rules, trim(line));

	return {
		active_slot: +trim(readfile(SLOT_FILE) ?? '0'),
		managed_file: access(TTL_FILE) ? trim(readfile(TTL_FILE)) : null,
		foreign,
		active_rules: rules
	};
}

function uci_list(c, option) {
	let v = c.get('quectel', 'modem', option);
	if (v == null || v == '')
		return null;
	return (type(v) == 'array') ? v : [ v ];
}

// Whether LOCK_TOOL takes --lte-bands, by the file it was read from. The
// status call is polled every 5 s: the file is read again only when it
// changes, for instance after an upgrade.
let lock_tool_seen = null;

function lock_tool_usable() {
	let st = stat(LOCK_TOOL);

	if (!st || !access(LOCK_TOOL, 'x'))
		return false;

	let key = `${st.inode}:${st.size}:${st.mtime}`;

	if (lock_tool_seen?.key != key)
		lock_tool_seen = { key, ok: index(readfile(LOCK_TOOL) ?? '', '--lte-bands') >= 0 };

	return lock_tool_seen.ok;
}

// Band and cell locks as quectel-5g-tools keeps them, or null without it.
// A null band list means every band of that RAT. operator is the one the
// cell lock is applied on (quectel-5g-tools 1.12.0 and later), failed says
// that a cell lock was rolled back.
function band_lock() {
	// 5g-lock before 1.11.0 set bands over AT and has no --lte-bands: leave
	// bands to mmcli then, as without the tools.
	if (!lock_tool_usable())
		return null;

	let c = cursor();
	let op = c.get('quectel', 'modem', 'cell_lock_operator');

	return {
		lte_bands: uci_list(c, 'lte_bands'),
		nr5g_bands: uci_list(c, 'nr5g_bands'),
		lte_cells: uci_list(c, 'lte_cells'),
		nr5g_cells: uci_list(c, 'nr5g_cells'),
		operator: (type(op) == 'string' && op != '') ? op : null,
		failed: access(LOCK_FAILED) == true
	};
}

// Hand a band selection to 5g-lock. It sets the bands through ModemManager,
// stores them in UCI, and refuses a list that leaves a locked cell out.
function lock_tool_bands(bands, supported) {
	let arg = { lte: 'all', nr: 'all' };

	if (bands != 'any') {
		let picked = { lte: [], nr: [] };
		let all = { lte: [], nr: [] };

		for (let b in supported) {
			let m = match(b, /^(eutran|ngran)-([0-9]+)$/);
			if (m)
				push(all[m[1] == 'eutran' ? 'lte' : 'nr'], m[2]);
		}

		for (let b in split(bands, '|')) {
			let m = match(b, /^(eutran|ngran)-([0-9]+)$/);

			if (!m)
				return { error: `Band "${b}" is not managed here: quectel-5g-tools leaves 3G bands as they are` };

			push(picked[m[1] == 'eutran' ? 'lte' : 'nr'], m[2]);
		}

		// A RAT the modem has no bands of stays 'all', which 5g-lock maps
		// to no bands.
		if (length(all.lte) && !length(picked.lte))
			return { error: 'Select at least one LTE band. To stop using LTE, change the network mode instead.' };

		if (length(all.nr) && !length(picked.nr))
			return { error: 'Select at least one 5G NR band. To stop using 5G, change the network mode instead.' };

		for (let rat in [ 'lte', 'nr' ])
			if (length(picked[rat]) < length(all[rat]))
				arg[rat] = join(',', picked[rat]);
	}

	let p = popen(`${LOCK_TOOL} ${q('--lte-bands=' + arg.lte)} ${q('--nr-bands=' + arg.nr)} 2>&1`, 'r');
	if (!p)
		return { error: `Cannot run ${LOCK_TOOL}` };

	let out = trim(p.read('all') ?? '');
	let rc = p.close();

	if (rc != 0)
		return { error: replace(out, /^Error: /, '') || `${LOCK_TOOL} failed` };

	return { ok: true, output: out };
}

function no_modem() {
	return { error: 'No modem found. Is ModemManager running and the modem detected (mmcli -L)?' };
}

const methods = {
	status: {
		call: function() {
			let res = {
				switching: switching(),
				switch_log: readfile(SWITCH_LOG) ?? ''
			};

			let m = modem_path();

			if (!m)
				return { ...res, ...no_modem() };

			let info = modem_info(m);

			if (!info)
				return { ...res, error: 'Unable to read modem state' };

			let g = info.generic ?? {};
			let t = info['3gpp'] ?? {};

			let active_sim = v(g.sim);
			let slots = [];

			for (let i, raw in arr(g['sim-slots'])) {
				let path = trim(replace(raw, /\s*\(active\)\s*$/, ''));
				let sim = sim_info(path);

				push(slots, {
					slot: i + 1,
					path: (path != '/') ? path : null,
					primary: (active_sim != null && path == active_sim) || index(raw, '(active)') >= 0,
					sim
				});
			}

			let primary = +(v(g['primary-sim-slot']) ?? 0);

			if (!primary)
				for (let s in slots)
					if (s.primary)
						primary = s.slot;

			for (let s in slots)
				s.primary = (s.slot == primary);

			annotate_operators(slots, v(t['operator-name']), v(t['operator-code']));

			// TTL / hop limit follow the active slot. If the slot changed without
			// sim-switch.sh (another tool, a modem reset), re-apply the rule.
			if ((primary == 1 || primary == 2) && !switching() &&
			    trim(readfile(SLOT_FILE) ?? '') != `${primary}` && access(INIT_SCRIPT, 'x'))
				system(`${INIT_SCRIPT} reload </dev/null >/dev/null 2>&1 &`);

			return {
				...res,
				modem: m,
				manufacturer: v(g.manufacturer),
				model: v(g.model),
				revision: v(g.revision),
				state: v(g.state),
				failed_reason: v(g['state-failed-reason']),
				power_state: v(g['power-state']),
				access_tech: arr(g['access-technologies']),
				signal_quality: +(v(g['signal-quality']?.value) ?? 0),
				own_numbers: arr(g['own-numbers']),
				operator: v(t['operator-name']),
				operator_code: v(t['operator-code']),
				registration: v(t['registration-state']),
				imei: v(t.imei),
				primary_slot: primary,
				slots,
				current_modes: v(g['current-modes']),
				supported_modes: arr(g['supported-modes']),
				current_bands: arr(g['current-bands']),
				supported_bands: arr(g['supported-bands']),
				band_lock: band_lock(),
				signal: signal_info(m)
			};
		}
	},

	sms_list: {
		call: function() {
			let m = modem_path();

			if (!m)
				return no_modem();

			let paths = arr(mmj('-m', m, '--messaging-list-sms')?.['modem.messaging.sms']);
			let messages = [];

			for (let p in paths) {
				let s = mmj('-s', p)?.sms;

				if (!s)
					continue;

				let c = s.content ?? {}, pr = s.properties ?? {};

				push(messages, {
					path: p,
					number: v(c.number),
					text: v(c.text),
					state: v(pr.state),
					type: v(pr['pdu-type']),
					storage: v(pr.storage),
					timestamp: v(pr.timestamp)
				});
			}

			return { messages };
		}
	},

	sms_delete: {
		args: { path: '' },
		call: function(req) {
			let path = req.args?.path;

			if (type(path) != 'string' || !match(path, RE_SMS_PATH))
				return { error: 'Invalid SMS path' };

			let m = modem_path();

			if (!m)
				return no_modem();

			let r = mm('-m', m, `--messaging-delete-sms=${path}`);

			return (r.rc == 0) ? { ok: true } : { error: r.out };
		}
	},

	sms_send: {
		args: { number: '', text: '' },
		call: function(req) {
			let number = replace(req.args?.number ?? '', /[\s()-]/g, '');
			let text = req.args?.text ?? '';

			if (!match(number, /^\+?[0-9]{3,20}$/))
				return { error: 'Invalid phone number' };

			if (type(text) != 'string' || length(text) == 0 || length(text) > 1600)
				return { error: 'Message must be 1-1600 characters' };

			// ModemManager's key=value parser has no escapes: pick a quote char the text lacks.
			let quoted;

			if (index(text, "'") < 0)
				quoted = `'${text}'`;
			else if (index(text, '"') < 0)
				quoted = `"${text}"`;
			else
				quoted = `"${replace(text, '"', '”')}"`;

			let m = modem_path();

			if (!m)
				return no_modem();

			let r = mm('-m', m, `--messaging-create-sms=number='${number}',text=${quoted}`);
			let sp = match(r.out, /\/org\/freedesktop\/ModemManager1\/SMS\/[0-9]+/);

			if (r.rc != 0 || !sp)
				return { error: r.out || 'Failed to create SMS' };

			let s = mm('-s', sp[0], '--send');

			if (s.rc != 0)
				return { error: s.out || 'Failed to send SMS', path: sp[0] };

			return { ok: true, path: sp[0] };
		}
	},

	sim_switch: {
		args: { slot: 0 },
		call: function(req) {
			let slot = +req.args?.slot;

			if (slot != 1 && slot != 2)
				return { error: 'Slot must be 1 or 2' };

			if (switching())
				return { error: 'A SIM switch is already in progress' };

			if (!access(HELPER, 'x'))
				return { error: `Helper ${HELPER} is missing or not executable` };

			system(`${HELPER} ${slot} </dev/null >/dev/null 2>&1 &`);

			return { ok: true, started: true };
		}
	},

	cell_info: {
		call: function() {
			let res = {};
			let m = modem_path();

			if (m) {
				let mi = modem_info(m);
				let t = mi?.['3gpp'] ?? {};
				res.operator = v(t['operator-name']);
				res.operator_code = v(t['operator-code']);
				res.current_bands = arr(mi?.generic?.['current-bands']);
				res.cells = map(arr(mmj('-m', m, '--get-cell-info')?.modem?.generic?.['cell-info']), parse_mm_cell);
			}

			// The quectel tools read serving cell, carrier aggregation and
			// neighbours over the AT port (with their own port lock).
			if (access(QUECTEL_INFO, 'x')) {
				try {
					res.quectel = json(sh(`${QUECTEL_INFO} --json --no-color`) ?? '');
				}
				catch (e) {
					res.quectel_error = 'Could not read 5g-info output';
				}
			}

			if (!m && !res.quectel)
				return no_modem();

			return res;
		}
	},

	scan_start: {
		call: function() {
			if (pid_running(SCAN_PID))
				return { error: 'A scan is already running' };

			if (switching())
				return { error: 'A SIM switch is in progress' };

			if (!access(SCAN_HELPER, 'x'))
				return { error: `Helper ${SCAN_HELPER} is missing or not executable` };

			system(`${SCAN_HELPER} </dev/null >/dev/null 2>&1 &`);

			return { ok: true, started: true };
		}
	},

	scan_result: {
		call: function() {
			let st = stat(SCAN_OUT);

			return {
				available: access('/usr/lib/lua/quectel/init.lua') ? true : false,
				running: pid_running(SCAN_PID),
				finished_at: st?.mtime,
				log: readfile(SCAN_LOG) ?? '',
				output: readfile(SCAN_OUT) ?? ''
			};
		}
	},

	ttl_status: {
		call: function() {
			return ttl_status();
		}
	},

	bands_set: {
		args: { bands: '', allowed: '', preferred: '' },
		call: function(req) {
			let bands = trim(req.args?.bands ?? '');
			let allowed = trim(req.args?.allowed ?? '');
			let preferred = trim(req.args?.preferred ?? '');

			let m = modem_path();

			if (!m)
				return no_modem();

			let info = modem_info(m);
			let supported = arr(info?.generic?.['supported-bands']);

			if (bands != 'any' && bands != '') {
				let list = split(bands, '|');

				for (let b in list) {
					if (!match(b, RE_BAND))
						return { error: `Invalid band "${b}"` };

					if (index(supported, b) < 0)
						return { error: `Band "${b}" is not supported by this modem` };
				}
			}

			let out = [];
			let lock = band_lock();
			let modes = (allowed != '') ? split(allowed, '|') : [];

			// Check the modes before anything is changed.
			for (let mo in modes)
				if (!match(mo, RE_MODE))
					return { error: `Invalid mode "${mo}"` };

			if (allowed != '' && preferred != '' && preferred != 'none' && (!match(preferred, RE_MODE) || index(modes, preferred) < 0))
				return { error: `Preferred mode "${preferred}" must be one of the allowed modes` };

			// Without 4G an LTE cell lock has nothing to camp on.
			if (lock?.lte_cells && allowed != '' && index(modes, '4g') < 0)
				return { error: 'An LTE cell lock is configured (quectel-5g-tools): a network mode without 4G would leave it nothing to camp on. Clear the cell lock first.' };

			// Bands first: if 5g-lock refuses them, the modes stay as they are.
			let locked_bands = false;

			if (lock && bands != '') {
				let r = lock_tool_bands(bands, supported);

				if (r.error)
					return r;

				push(out, r.output);
				bands = '';
				locked_bands = true;
			}

			if (allowed != '') {
				let args = [ '-m', m, `--set-allowed-modes=${allowed}` ];

				if (preferred != '' && preferred != 'none' && length(modes) > 1)
					push(args, `--set-preferred-mode=${preferred}`);

				let r = mm(...args);

				// 5g-lock has already applied and saved the bands by now: say so,
				// rather than let the error suggest nothing changed.
				if (r.rc != 0)
					return { error: locked_bands
						? `The bands were applied and saved in /etc/config/quectel, but setting modes failed: ${r.out}`
						: `Setting modes failed: ${r.out}` };

				push(out, r.out);
			}

			if (bands != '') {
				let r = mm('-m', m, `--set-current-bands=${bands}`);

				if (r.rc != 0)
					return { error: `Setting bands failed: ${r.out}` };

				push(out, r.out);
			}

			return { ok: true, output: join('\n', out) };
		}
	}
};

return { modemctl: methods };
