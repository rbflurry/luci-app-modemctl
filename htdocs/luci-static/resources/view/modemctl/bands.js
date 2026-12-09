'use strict';
'require view';
'require rpc';
'require ui';
'require poll';
'require dom';

const callStatus = rpc.declare({ object: 'modemctl', method: 'status' });
const callCellInfo = rpc.declare({ object: 'modemctl', method: 'cell_info' });
const callBandsSet = rpc.declare({ object: 'modemctl', method: 'bands_set', params: [ 'bands', 'allowed', 'preferred' ] });

const RATS = [
	{ prefix: 'ngran', title: _('5G NR'), label: 'n' },
	{ prefix: 'eutran', title: _('LTE'), label: 'B' },
	{ prefix: 'utran', title: _('3G (UMTS)'), label: 'B' }
];

// "allowed: 3g, 4g; preferred: 4g" -> { allowed: '3g|4g', preferred: '4g' }
function parseMode(str) {
	const m = /allowed:\s*([^;]+);\s*preferred:\s*(\S+)/.exec(str ?? '');
	if (!m) return null;
	return { allowed: m[1].split(/,\s*/).join('|'), preferred: m[2] };
}

function modeKey(p) {
	return p ? p.allowed + ';' + p.preferred : '';
}

function bandNum(b) {
	return +b.split('-')[1];
}

function has4g(mode) {
	return (mode?.allowed ?? '').split('|').includes('4g');
}

// Carriers the modem is using, from the quectel tools via cell_info:
// [{ id: 'ngran-41', label: 'n41', primary: true, bw: 100 }, ...]
function carriersInUse(info) {
	const q = info?.quectel;
	let list = [];

	if (q?.ca?.pcc)
		list = [ q.ca.pcc, ...(q.ca.scc ?? []) ];
	else if (q?.serving)
		list = Object.entries(q.serving)
			.filter(([ k, c ]) => c && typeof c == 'object')
			.map(([ k, c ]) => Object.assign({ rat: k, role: 'pcc' }, c));

	return list.filter(c => c.band != null && c.band !== '').map(c => {
		const nr = /^(nr|5g|nr5g|5gnr)$/i.test(c.rat ?? '');
		return {
			id: (nr ? 'ngran-' : 'eutran-') + c.band,
			label: (nr ? 'n' : 'B') + c.band,
			primary: c.role == 'pcc',
			bw: c.bandwidth_mhz
		};
	});
}

const SIGNAL_FIELDS = [
	[ 'rsrp', 'RSRP', 'dBm' ],
	[ 'rsrq', 'RSRQ', 'dB' ],
	[ 'snr', 'SINR', 'dB' ],
	[ 'rssi', 'RSSI', 'dBm' ],
	[ 'rscp', 'RSCP', 'dBm' ],
	[ 'ecio', 'Ec/Io', 'dB' ]
];

return view.extend({
	load() {
		return Promise.all([ callStatus(), callCellInfo().catch(() => null) ]);
	},

	renderInUse(info) {
		this.inUse = carriersInUse(info);

		const text = this.inUse.length
			? this.inUse.map(c => '%s %s%s'.format(c.label, c.primary ? _('primary') : _('secondary'),
				c.bw ? ' (%d MHz)'.format(c.bw) : '')).join(' + ')
			: (info?.quectel ? _('none reported') : _('not available (needs the quectel AT tools)'));

		dom.content(this.inUseBox, E('table', { 'class': 'table' }, E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'style': 'width:33%' }, _('Bands in use now')),
			E('td', { 'class': 'td left' }, E('strong', [ text ]))
		])));

		this.highlight();
	},

	// Outline the checkboxes of bands the modem is using right now
	highlight() {
		const used = new Map((this.inUse ?? []).map(c => [ c.id, c ]));

		for (const label of this.bandBox.querySelectorAll('label[data-band]')) {
			const c = used.get(label.getAttribute('data-band'));
			label.style.fontWeight = c ? 'bold' : '';
			label.style.outline = c ? '2px solid #4caf50' : '';
			label.style.borderRadius = c ? '3px' : '';
			label.style.padding = c ? '0 .3em' : '';
			label.title = c ? (c.primary ? _('In use now (primary carrier)') : _('In use now (secondary carrier)')) : '';
		}
	},

	// Per-carrier readings from the quectel tools. ModemManager's own signal
	// values are unreliable over MBIM (e.g. an "LTE" reading while on 5G SA).
	quectelSignalRows() {
		const q = this.cellInfo?.quectel;
		if (!q) return null;

		let list = [];
		if (q.ca?.pcc)
			list = [ q.ca.pcc, ...(q.ca.scc ?? []) ];
		else if (q.serving)
			list = Object.entries(q.serving).filter(([ k, c ]) => c && typeof c == 'object')
				.map(([ k, c ]) => Object.assign({ rat: k, role: 'pcc' }, c));

		const fmt = (v, u) => (v == null || v === '' || isNaN(v)) ? null : '%s %s'.format(v, u);

		return list.map(c => {
			const nr = /^(nr|5g|nr5g|5gnr)$/i.test(c.rat ?? '');
			const name = (c.band != null ? (nr ? 'n' : 'B') + c.band : (nr ? '5G NR' : 'LTE')) +
				' (' + (c.role == 'pcc' ? _('primary') : _('secondary')) + ')';
			const vals = [ [ 'RSRP', fmt(c.rsrp, 'dBm') ], [ 'RSRQ', fmt(c.rsrq, 'dB') ], [ 'SINR', fmt(c.sinr, 'dB') ] ]
				.filter(v => v[1]).map(v => v[0] + ' ' + v[1]);

			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'style': 'width:33%' }, [ name ]),
				E('td', { 'class': 'td left' }, [ vals.length ? vals.join(' · ') : E('em', _('no signal readings reported for this carrier')) ])
			]);
		});
	},

	renderSignal(st) {
		let cells = this.quectelSignalRows() ?? [];
		const sig = (this.cellInfo?.quectel) ? {} : (st?.signal ?? {});

		for (const [ key, title ] of [ [ 'nr', '5G NR' ], [ 'lte', 'LTE' ], [ 'umts', '3G' ] ]) {
			if (!sig[key]) continue;
			const vals = SIGNAL_FIELDS.filter(f => sig[key][f[0]] != null)
				.map(f => '%s %s %s'.format(f[1], sig[key][f[0]], f[2]));
			if (vals.length)
				cells.push(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'style': 'width:33%' }, title),
					E('td', { 'class': 'td left' }, [ vals.join(' · ') ])
				]));
		}

		dom.content(this.signalBox, [
			st?.error ? E('div', { 'class': 'alert-message warning' }, [ st.error ]) : '',
			E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'style': 'width:33%' }, _('Network')),
					E('td', { 'class': 'td left' }, [ '%s · %s · %s%%'.format(
						st?.operator ?? '-', (st?.access_tech ?? []).join(', ') || '-', st?.signal_quality ?? 0) ])
				]),
				...cells
			])
		]);
	},

	refresh() {
		return Promise.all([ callStatus(), callCellInfo().catch(() => null) ]).then(([ st, info ]) => {
			this.cellInfo = info;
			this.renderSignal(st);
			this.renderInUse(info);
		});
	},

	apply(reset) {
		const mode = parseMode(this.modeSelect.value);
		let bands;

		// Asked when the mode changes to one without 4G, not on every Apply:
		// 5G-only is a normal setup where the operator runs standalone 5G.
		if (mode && !has4g(mode) && modeKey(mode) != this.curMode &&
		    !confirm(_('This network mode leaves out 4G. If your operator only offers non-standalone 5G, its 5G needs a 4G anchor and the modem will find no service. Continue?')))
			return Promise.resolve();

		if (reset) {
			bands = 'any';
		}
		else {
			const picked = Array.from(this.bandBox.querySelectorAll('input[type=checkbox]:checked')).map(cb => cb.value);

			if (!picked.length) {
				ui.addNotification(null, E('p', _('Select at least one band.')), 'warning');
				return Promise.resolve();
			}

			const allowedRats = new Set((mode?.allowed ?? '').split('|'));
			const ratOf = { ngran: '5g', eutran: '4g', utran: '3g' };
			// With quectel-5g-tools the 3G bands are not shown and left as they
			// are, so an allowed 3G mode has nothing to be missing.
			const missing = [ ...allowedRats ].filter(r => r && !(this.lock && r == '3g') &&
				!picked.some(b => ratOf[b.split('-')[0]] == r));

			if (missing.length && !confirm(_('No bands are selected for allowed mode(s) %s. The modem may reject this or fail to register on them. Continue?').format(missing.join(', '))))
				return Promise.resolve();

			bands = picked.join('|');
		}

		return callBandsSet(bands, mode?.allowed ?? '', mode?.preferred ?? '').then(r => {
			if (r?.error) {
				ui.addNotification(null, E('p', [ r.error ]), 'error');
				return;
			}

			ui.addNotification(null, E('p', reset
				? (this.lock
					? _('All LTE and 5G NR bands enabled; 3G bands were left as they are. The modem is re-registering.')
					: _('All bands enabled. The modem is re-registering.'))
				: _('Band lock applied. The modem is re-registering; the connection may drop for a few seconds.')), 'info');

			return callStatus().then(st => {
				this.renderSignal(st);
				this.renderBands(st);
				this.highlight();
			});
		});
	},

	renderBands(st) {
		const lock = st?.band_lock;
		this.lock = lock;
		const supported = st?.supported_bands ?? [];
		// The modem's bands, with or without quectel-5g-tools: its saved lists
		// differ from them only when something else changed the bands (stock
		// firmware, mmcli or AT by hand), and then the modem is right. Apply
		// stores what is shown.
		const current = new Set(st?.current_bands ?? []);

		dom.content(this.lockBox, lock ? this.renderLockNote(lock) : '');

		dom.content(this.bandBox, RATS.map(rat => {
			const list = supported.filter(b => b.startsWith(rat.prefix + '-')).sort((a, b) => bandNum(a) - bandNum(b));

			// quectel-5g-tools leaves 3G bands as they are
			if (!list.length || (lock && rat.prefix == 'utran'))
				return '';

			const boxes = list.map(b => E('label', { 'data-band': b, 'style': 'display:inline-block;min-width:5.5em;margin:.15em 0' }, [
				E('input', { 'type': 'checkbox', 'value': b, 'checked': current.has(b) ? '' : null }),
				' ', rat.label + bandNum(b)
			]));

			const setAll = (on) => boxes.forEach(l => { l.firstChild.checked = on; });

			return E('div', { 'class': 'cbi-section' }, [
				E('h3', [
					rat.title, ' ',
					E('button', { 'class': 'btn cbi-button', 'style': 'font-size:.8em', 'click': () => setAll(true) }, _('All')), ' ',
					E('button', { 'class': 'btn cbi-button', 'style': 'font-size:.8em', 'click': () => setAll(false) }, _('None'))
				]),
				E('div', {}, boxes)
			]);
		}));

		const cur = modeKey(parseMode(st?.current_modes));
		this.curMode = cur;
		// An LTE cell lock needs 4G: do not offer modes that leave it out.
		const needs4g = !!lock?.lte_cells;

		dom.content(this.modeSelect, (st?.supported_modes ?? []).map(str => {
			const p = parseMode(str);
			return p ? E('option', {
				'value': str,
				'selected': modeKey(p) == cur ? '' : null,
				'disabled': (needs4g && !has4g(p)) ? '' : null
			}, [ str ]) : '';
		}));
	},

	renderLockNote(lock) {
		const cells = [
			...(lock.lte_cells ?? []).map(c => 'LTE %s'.format(c)),
			...(lock.nr5g_cells ?? []).map(c => '5G NR %s'.format(c))
		];

		// What UCI holds, not what the modem has: quectel-5g-tools applies a
		// cell lock only on its operator's SIM, and rolls back one that leaves
		// the modem without service.
		return [
			E('div', { 'class': 'alert-message notice' }, [
				E('p', [ _('Band locks are managed by quectel-5g-tools: they are kept in /etc/config/quectel and restored at every boot. 3G bands are left as they are.') ]),
				cells.length ? E('p', [
					lock.operator ? _('Cell lock configured (for operator %s): ').format(lock.operator) : _('Cell lock configured: '),
					E('code', [ cells.join(' · ') ]), ' (EARFCN,PCI / PCI,ARFCN,SCS,band). ',
					_('A band selection that leaves out the band of a locked cell is refused, and so are network modes without 4G.')
				]) : ''
			]),
			lock.failed ? E('div', { 'class': 'alert-message warning' }, [
				E('p', [ _('A cell lock was rolled back because it left the modem without service: see %s and %s.').format('logread -e 5g-lock', '/etc/5g-cell-lock.failed') ])
			]) : ''
		];
	},

	render([ st, info ]) {
		this.signalBox = E('div');
		this.inUseBox = E('div');
		this.bandBox = E('div');
		this.lockBox = E('div');
		this.modeSelect = E('select', { 'class': 'cbi-input-select' });
		this.cellInfo = info;

		this.renderSignal(st);
		this.renderBands(st);
		this.renderInUse(info);
		poll.add(() => this.refresh(), 5);

		return E([], [
			E('h2', _('Band Locking')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Restrict the modem to specific radio bands and network modes. Checked bands are the ones currently enabled; outlined bands are the ones the modem is using right now. Use the live signal readings to compare band choices.')),

			E('div', { 'class': 'cbi-section' }, [ E('h3', _('Current signal')), this.inUseBox, this.signalBox ]),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', _('Network mode')),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Allowed / preferred')),
					E('div', { 'class': 'cbi-value-field' }, this.modeSelect)
				])
			]),

			this.lockBox,
			this.bandBox,

			E('div', { 'class': 'cbi-page-actions' }, [
				E('button', { 'class': 'btn cbi-button cbi-button-reset', 'click': ui.createHandlerFn(this, 'apply', true) }, _('Enable all bands')), ' ',
				E('button', { 'class': 'btn cbi-button cbi-button-apply', 'click': ui.createHandlerFn(this, 'apply', false) }, _('Apply band lock'))
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
