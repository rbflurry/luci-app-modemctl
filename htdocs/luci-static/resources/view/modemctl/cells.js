'use strict';
'require view';
'require rpc';
'require ui';
'require poll';
'require dom';
'require uci';

const callCellInfo = rpc.declare({ object: 'modemctl', method: 'cell_info' });
const callScanStart = rpc.declare({ object: 'modemctl', method: 'scan_start' });
const callScanResult = rpc.declare({ object: 'modemctl', method: 'scan_result' });

// LTE: [band, first DL EARFCN, last DL EARFCN, DL low edge MHz]
const LTE_BANDS = [
	[ 1, 0, 599, 2110 ], [ 2, 600, 1199, 1930 ], [ 3, 1200, 1949, 1805 ], [ 4, 1950, 2399, 2110 ],
	[ 5, 2400, 2649, 869 ], [ 7, 2750, 3449, 2620 ], [ 8, 3450, 3799, 925 ], [ 12, 5010, 5179, 729 ],
	[ 13, 5180, 5279, 746 ], [ 14, 5280, 5379, 758 ], [ 17, 5730, 5849, 734 ], [ 18, 5850, 5999, 860 ],
	[ 19, 6000, 6149, 875 ], [ 20, 6150, 6449, 791 ], [ 25, 8040, 8689, 1930 ], [ 26, 8690, 9039, 859 ],
	[ 28, 9210, 9659, 758 ], [ 29, 9660, 9769, 717 ], [ 30, 9770, 9869, 2350 ], [ 32, 9920, 10359, 1452 ],
	[ 34, 36200, 36349, 2010 ], [ 38, 37750, 38249, 2570 ], [ 39, 38250, 38649, 1880 ], [ 40, 38650, 39649, 2300 ],
	[ 41, 39650, 41589, 2496 ], [ 42, 41590, 43589, 3400 ], [ 43, 43590, 45589, 3600 ], [ 46, 46790, 54539, 5150 ],
	[ 48, 55240, 56739, 3550 ], [ 66, 66436, 67335, 2110 ], [ 71, 68586, 68935, 617 ]
];

// NR: [band, first DL NR-ARFCN, last DL NR-ARFCN]. Ranges overlap, so the
// order is the preference used to pick one (US deployments first).
const NR_BANDS = [
	[ 71, 123400, 130400 ], [ 29, 143400, 145600 ], [ 12, 145800, 149200 ], [ 13, 149200, 151200 ],
	[ 14, 151600, 153600 ], [ 28, 151600, 160600 ], [ 20, 158200, 164200 ], [ 5, 173800, 178800 ],
	[ 26, 171800, 178800 ], [ 18, 172000, 175000 ], [ 8, 185000, 192000 ], [ 76, 285400, 286400 ],
	[ 75, 286400, 303400 ], [ 3, 361000, 376000 ], [ 25, 386000, 399000 ], [ 2, 386000, 398000 ],
	[ 70, 399000, 404000 ], [ 66, 422000, 440000 ], [ 1, 422000, 434000 ], [ 30, 470000, 472000 ],
	[ 40, 460000, 480000 ], [ 41, 499200, 537999 ], [ 38, 514000, 524000 ], [ 7, 524000, 538000 ],
	[ 77, 620000, 680000 ], [ 48, 636667, 646666 ], [ 78, 620000, 653333 ], [ 79, 693334, 733333 ]
];

function lteBand(earfcn) {
	const b = LTE_BANDS.find(r => earfcn >= r[1] && earfcn <= r[2]);
	return b ? { bands: [ 'B' + b[0] ], mhz: b[3] + 0.1 * (earfcn - b[1]) } : { bands: [], mhz: null };
}

// Set by renderLive() from the cell info: the network's MCC and the bands the
// modem has enabled (ModemManager names, e.g. 'ngran-78'). Used to pick a
// label when a channel falls in more than one band.
const ctx = { mcc: null, bands: new Set() };

// The 3.5 GHz bands overlap: n77 contains n78, and both contain n48. n48
// (CBRS) is US-only and US carriers use n77; elsewhere n78 is the common one.
// The narrowest band is not a safe pick: 3600 MHz on an n78 network falls
// inside n48 as well.
function regionRank(band) {
	const us = +ctx.mcc >= 310 && +ctx.mcc <= 316;
	const rank = us ? { 48: 0, 77: 1, 78: 2 } : { 78: 0, 77: 1, 48: 2 };
	return rank[band] ?? 0;
}

// Candidate bands for a channel, best guess first: bands the modem has
// enabled, then the regional preference, then table order.
function nrBand(arfcn) {
	const bands = NR_BANDS.map((r, i) => ({ band: r[0], i, lo: r[1], hi: r[2] }))
		.filter(r => arfcn >= r.lo && arfcn <= r.hi)
		.map(r => Object.assign(r, { off: ctx.bands.has('ngran-' + r.band) ? 0 : 1, reg: regionRank(r.band) }))
		.sort((a, b) => (ctx.bands.size ? a.off - b.off : 0) || a.reg - b.reg || a.i - b.i)
		.map(r => 'n' + r.band);
	const mhz = arfcn < 600000 ? arfcn * 0.005 : 3000 + (arfcn - 600000) * 0.015;
	return { bands, mhz };
}

function channelInfo(rat, ch) {
	ch = +ch;
	if (!ch && ch !== 0) return { bands: [], mhz: null };
	return /^(nr|5g|nr5g|5gnr)$/i.test(rat) ? nrBand(ch) : /^(lte|4g)$/i.test(rat) ? lteBand(ch) : { bands: [], mhz: null };
}

function bandLabel(rat, band, ch) {
	const nr = /^(nr|5g|nr5g|5gnr)$/i.test(rat);
	if (band != null && band !== '') return (nr ? 'n' : 'B') + band;
	const info = channelInfo(rat, ch);
	if (!info.bands.length) return '-';
	return info.bands.length > 1
		? E('span', { 'title': _('Channel is shared by %s').format(info.bands.join(', ')) }, info.bands[0] + '*')
		: info.bands[0];
}

// The modem's AT data carries MCC/MNC as numbers, so '001'/'01' arrive as
// 1/1. Restore the zeros: take the operator code's MNC when it is the same
// network, else pad to the operator's MNC length (same country) or 2 digits.
function fmtNetwork(mcc, mnc, ids) {
	if (mcc == null || mcc === '' || mnc == null || mnc === '') return null;
	mcc = String(mcc).padStart(3, '0');
	mnc = String(mnc);
	if (mcc == ids?.mcc && ids?.mnc != null) {
		if (+mnc == +ids.mnc) mnc = ids.mnc;
		else mnc = mnc.padStart(ids.mnc.length, '0');
	}
	return { mcc, mnc: mnc.padStart(2, '0') };
}

function fmtMHz(v) {
	return (v == null || isNaN(v)) ? '-' : (+v).toFixed(1).replace(/\.0$/, '') + ' MHz';
}

function sig(v, unit) {
	// ModemManager over MBIM sometimes reports unsigned garbage for missing values
	if (v == null || v === '' || isNaN(v) || Math.abs(+v) > 1000) return '-';
	return (+v) + ' ' + unit;
}

function hexToInt(h) {
	if (h == null || h === '') return null;
	const n = parseInt(String(h), 16);
	return isNaN(n) ? null : n;
}

function copyText(text) {
	if (navigator.clipboard && window.isSecureContext)
		return navigator.clipboard.writeText(text);

	// LuCI is usually served over plain http, where the Clipboard API is unavailable
	const ta = E('textarea', { 'style': 'position:fixed;opacity:0' }, [ text ]);
	document.body.appendChild(ta);
	ta.select();
	document.execCommand('copy');
	ta.remove();
	return Promise.resolve();
}

function td(v, extra) {
	return E('td', Object.assign({ 'class': 'td' }, extra ?? {}), [ v ?? '-' ]);
}

function table(headers, rows) {
	return E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, headers.map(h => E('th', { 'class': 'th' }, h))),
		...(rows.length ? rows : [ E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td', 'colspan': headers.length }, E('em', _('None reported')))) ])
	]);
}

// "+QSCAN: "LTE","T-Mobile",310,260,5035,..." -> fields, honouring quotes
function splitFields(s) {
	const out = [];
	let cur = '', q = false;
	for (const ch of s) {
		if (ch == '"') q = !q;
		else if (ch == ',' && !q) { out.push(cur.trim()); cur = ''; }
		else cur += ch;
	}
	out.push(cur.trim());
	return out;
}

function parseScan(text) {
	const cells = [];

	for (const line of (text ?? '').split(/\r?\n/)) {
		const m = /^\+QSCAN:\s*(.*)$/.exec(line.trim());
		if (!m) continue;

		const f = splitFields(m[1]);
		let i = 1, operator = null;

		if (f[1] != null && f[1] !== '' && isNaN(f[1])) { operator = f[1]; i = 2; }

		const rat = /NR/i.test(f[0]) ? 'NR5G' : 'LTE';

		cells.push({
			rat, operator,
			mcc: f[i], mnc: f[i + 1],
			channel: +f[i + 2], pci: f[i + 3],
			rsrp: f[i + 4], rsrq: f[i + 5],
			extra: f.slice(i + 6).join(', '),
			raw: line.trim()
		});
	}

	return cells;
}

return view.extend({
	load() {
		return Promise.all([ callCellInfo(), callScanResult(), uci.load('modemctl') ]);
	},

	gnbBits() {
		const b = +(uci.get('modemctl', 'main', 'gnb_bits') ?? 24);
		return (b >= 22 && b <= 32) ? b : 24;
	},

	mccMnc(info) {
		const code = info?.quectel?.operator?.mcc_mnc ?? info?.operator_code ?? '';
		return code.length >= 5 ? { mcc: code.slice(0, 3), mnc: code.slice(3) } : { mcc: null, mnc: null };
	},

	// One tower card per serving radio (LTE anchor and/or NR cell)
	towerCard(rat, cell, ids) {
		const nr = /^(nr|5g|nr5g|5gnr)$/i.test(rat);
		const ci = hexToInt(cell.cell_id ?? cell.ci);
		const tac = hexToInt(cell.tac);
		const net = fmtNetwork(cell.mcc ?? ids.mcc, cell.mnc ?? ids.mnc, ids);
		const mcc = net?.mcc, mnc = net?.mnc;
		let tower = null, sector = null, towerLabel, sectorLabel;

		if (ci != null) {
			if (nr) {
				const div = Math.pow(2, 36 - this.gnbBits());
				tower = Math.floor(ci / div);
				sector = ci % div;
				towerLabel = _('gNB ID');
				sectorLabel = _('Cell (local ID)');
			}
			else {
				tower = Math.floor(ci / 256);
				sector = ci % 256;
				towerLabel = _('eNB ID');
				sectorLabel = _('Sector');
			}
		}

		const ch = cell.arfcn ?? cell.earfcn ?? cell.nrarfcn;
		const link = (mcc && mnc)
			? 'https://www.cellmapper.net/map?MCC=%s&MNC=%d&type=%s'.format(mcc, +mnc, nr ? 'NR' : 'LTE')
			: null;

		const rows = [
			[ _('Network'), (mcc && mnc) ? '%s-%s'.format(mcc, mnc) : '-' ],
			[ _('Band / channel'), E([], [ bandLabel(rat, cell.band, ch), ' · ', ch ?? '-', ' · ', fmtMHz(cell.frequency_mhz ?? channelInfo(rat, ch).mhz) ]) ],
			[ towerLabel ?? _('Tower'), tower != null ? E('strong', String(tower)) : '-' ],
			[ sectorLabel ?? _('Sector'), sector != null ? String(sector) : '-' ],
			[ _('Cell ID'), ci != null ? '%s (0x%s)'.format(ci, String(cell.cell_id ?? cell.ci).toUpperCase()) : '-' ],
			[ _('TAC'), tac != null ? '%d (0x%s)'.format(tac, String(cell.tac).toUpperCase()) : '-' ],
			[ _('PCI'), cell.pci ?? (cell.physical_ci != null ? hexToInt(cell.physical_ci) : '-') ],
			[ _('Signal'), [ 'RSRP ' + sig(cell.rsrp, 'dBm'), 'RSRQ ' + sig(cell.rsrq, 'dB'), 'SINR ' + sig(cell.sinr, 'dB') ].join(' · ') ]
		];

		return E('div', { 'class': 'cbi-section', 'style': 'flex:1;min-width:300px' }, [
			E('h3', nr ? _('5G NR tower') : _('LTE tower')),
			E('table', { 'class': 'table' }, rows.map(r => E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'style': 'width:40%' }, [ r[0] ]), E('td', { 'class': 'td left' }, [ r[1] ])
			]))),
			E('div', { 'style': 'margin-top:.5em' }, [
				link ? E('a', { 'class': 'btn cbi-button cbi-button-action', 'href': link, 'target': '_blank', 'rel': 'noopener noreferrer' }, _('Open CellMapper')) : '',
				' ',
				tower != null ? E('button', {
					'class': 'btn cbi-button',
					'click': ev => copyText(String(tower)).then(() => {
						ev.target.textContent = _('Copied %s').format(tower);
						setTimeout(() => { ev.target.textContent = _('Copy %s').format(towerLabel); }, 2000);
					})
				}, _('Copy %s').format(towerLabel)) : ''
			]),
			link ? E('div', { 'class': 'cbi-value-description', 'style': 'margin-top:.3em' },
				_('On CellMapper, paste the ID into Search → Tower Search to jump to this tower.')) : ''
		]);
	},

	renderLive(info) {
		const ids = this.mccMnc(info);
		const q = info?.quectel;
		const parts = [];

		// Used by renderScan() and by nrBand() to pick band labels
		this.ids = ids;
		ctx.mcc = ids.mcc;
		ctx.bands = new Set(info?.current_bands ?? []);

		if (info?.error)
			parts.push(E('div', { 'class': 'alert-message warning' }, [ info.error ]));

		const serving = q?.serving ?? {};
		const operator = q?.operator?.operator ?? info?.operator ?? '-';

		parts.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Summary')),
			E('table', { 'class': 'table' }, [
				[ _('Operator'), ids.mcc ? '%s (%s-%s)'.format(operator, ids.mcc, ids.mnc) : operator ],
				[ _('Mode'), serving.mode ?? '-' ],
				[ _('Data source'), q ? _('Quectel AT tools (5g-info)') : _('ModemManager cell info') ]
			].map(r => E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left', 'style': 'width:33%' }, [ r[0] ]), E('td', { 'class': 'td left' }, [ r[1] ]) ])))
		]));

		// Carriers in use
		let carriers = [];

		if (q?.ca?.pcc) {
			carriers = [ q.ca.pcc, ...(q.ca.scc ?? []) ];
		}
		else if (q) {
			for (const [ rat, c ] of Object.entries(serving))
				if (c && typeof c == 'object')
					carriers.push(Object.assign({ rat, role: 'pcc' }, c));
		}
		else {
			carriers = (info?.cells ?? []).filter(c => c.serving == 'yes').map(c => ({
				rat: c.cell_type, role: 'pcc', arfcn: c.nrarfcn ?? c.earfcn ?? c.uarfcn,
				pci: hexToInt(c.physical_ci), rsrp: c.rsrp, rsrq: c.rsrq, sinr: c.sinr
			}));
		}

		parts.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Carriers in use')),
			E('div', { 'class': 'cbi-map-descr' }, _('The primary carrier and any secondary carriers aggregated with it.')),
			table([ _('Role'), _('Radio'), _('Band'), _('Channel'), _('Frequency'), _('Bandwidth'), _('PCI'), _('RSRP'), _('RSRQ'), _('SINR') ],
				carriers.map(c => E('tr', { 'class': 'tr' }, [
					td(c.role == 'pcc' ? E('strong', _('Primary')) : _('Secondary')),
					td(/^(nr|5g|nr5g|5gnr)$/i.test(c.rat) ? '5G NR' : 'LTE'),
					td(bandLabel(c.rat, c.band, c.arfcn)),
					td(c.arfcn),
					td(fmtMHz(c.frequency_mhz ?? channelInfo(c.rat, c.arfcn).mhz)),
					td(c.bandwidth_mhz ? c.bandwidth_mhz + ' MHz' : '-'),
					td(c.pci),
					td(sig(c.rsrp, 'dBm')), td(sig(c.rsrq, 'dB')), td(sig(c.sinr, 'dB'))
				])))
		]));

		// Towers
		const towers = [];

		if (q) {
			for (const [ rat, c ] of Object.entries(serving))
				if (c && typeof c == 'object' && (c.cell_id || c.ci))
					towers.push(this.towerCard(rat, c, ids));
		}
		else {
			for (const c of (info?.cells ?? []).filter(c => c.serving == 'yes'))
				towers.push(this.towerCard(c.cell_type, Object.assign({}, c, {
					arfcn: c.nrarfcn ?? c.earfcn, mcc: ids.mcc, mnc: ids.mnc
				}), ids));
		}

		parts.push(E('div', { 'style': 'display:flex;gap:1em;flex-wrap:wrap' },
			towers.length ? towers : E('div', { 'class': 'cbi-section' }, E('em', _('No serving cell reported.')))));

		// Neighbours
		const neigh = q ? (q.neighbours ?? []) : (info?.cells ?? []).filter(c => c.serving != 'yes').map(c => ({
			rat: c.cell_type, arfcn: c.nrarfcn ?? c.earfcn ?? c.uarfcn, pci: hexToInt(c.physical_ci), rsrp: c.rsrp, rsrq: c.rsrq, sinr: c.sinr
		}));

		parts.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Neighbour cells')),
			table([ _('Radio'), _('Band'), _('Channel'), _('PCI'), _('RSRP'), _('RSRQ'), _('SINR') ],
				neigh.map(c => {
					const rat = c.rat ?? c.type ?? c.mode ?? '';
					const ch = c.arfcn ?? c.earfcn;
					return E('tr', { 'class': 'tr' }, [
						td(/^(nr|5g|nr5g|5gnr)$/i.test(rat) ? '5G NR' : (rat ? String(rat).toUpperCase() : '-')),
						td(bandLabel(rat, c.band, ch)), td(ch), td(c.pci),
						td(sig(c.rsrp, 'dBm')), td(sig(c.rsrq, 'dB')), td(sig(c.sinr, 'dB'))
					]);
				}))
		]));

		dom.content(this.liveBox, parts);
	},

	renderScan(res) {
		const cells = parseScan(res?.output).sort((a, b) => (+b.rsrp || -999) - (+a.rsrp || -999));
		const parts = [];

		if (res && res.available === false)
			parts.push(E('div', { 'class': 'alert-message warning' },
				_('The full scan needs the quectel AT tools (/usr/lib/lua/quectel), which are not installed.')));

		parts.push(E('div', { 'style': 'margin-bottom:.5em' }, [
			E('button', {
				'class': 'btn cbi-button cbi-button-apply',
				'disabled': (res?.running || res?.available === false) ? '' : null,
				'click': ui.createHandlerFn(this, 'confirmScan')
			}, res?.running ? _('Scanning…') : _('Start full scan')),
			' ',
			res?.finished_at && !res?.running ? E('small', _('Last scan: %s').format(new Date(res.finished_at * 1000).toLocaleString())) : ''
		]));

		if (res?.log)
			parts.push(E('pre', { 'style': 'white-space:pre-wrap;max-height:10em;overflow:auto' }, [ res.log.trim() ]));

		if (cells.length) {
			const byBand = {};

			for (const c of cells) {
				const info = channelInfo(c.rat, c.channel);
				c.bandName = info.bands[0] ?? '?';
				c.mhz = info.mhz;
				byBand[c.bandName] = (byBand[c.bandName] ?? 0) + 1;
			}

			parts.push(E('p', [ E('strong', _('Bands seen: ')),
				Object.entries(byBand).sort((a, b) => b[1] - a[1]).map(([ b, n ]) => '%s (%d)'.format(b, n)).join(', ') ]));

			parts.push(table([ _('Radio'), _('Operator'), _('Network'), _('Band'), _('Channel'), _('Frequency'), _('PCI'), _('RSRP'), _('RSRQ'), _('Other fields') ],
				cells.map(c => E('tr', { 'class': 'tr', 'title': c.raw }, [
					td(c.rat == 'NR5G' ? '5G NR' : 'LTE'), td(c.operator), td((n => n ? '%s-%s'.format(n.mcc, n.mnc) : '-')(fmtNetwork(c.mcc, c.mnc, this.ids))),
					td(bandLabel(c.rat, null, c.channel)), td(c.channel), td(fmtMHz(c.mhz)), td(c.pci),
					td(sig(c.rsrp, 'dBm')), td(sig(c.rsrq, 'dB')), td(E('small', [ c.extra || '-' ]))
				]))));
		}
		else if (res?.output && !res.running) {
			parts.push(E('div', [ E('p', _('The scan returned no cells. Raw response:')), E('pre', [ res.output ]) ]));
		}

		dom.content(this.scanBox, parts);
	},

	confirmScan() {
		ui.showModal(_('Full network scan'), [
			E('p', _('The modem will search every LTE and 5G NR band for nearby cells. This takes 1 to 3 minutes.')),
			E('p', _('While it runs the modem may pause or drop the data connection, and the LED signal bars and the 5G watchdog are paused so they do not interfere.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', {
					'class': 'btn cbi-button-apply',
					'click': ui.createHandlerFn(this, () => callScanStart().then(r => {
						ui.hideModal();
						if (r?.error)
							ui.addNotification(null, E('p', [ _('Scan failed to start: %s').format(r.error) ]), 'error');
						return this.refreshScan();
					}))
				}, _('Start scan'))
			])
		]);
	},

	refreshScan() {
		return callScanResult().then(r => this.renderScan(r));
	},

	render([ info, scan ]) {
		this.liveBox = E('div');
		this.scanBox = E('div');

		this.renderLive(info);
		this.renderScan(scan);

		poll.add(() => callCellInfo().then(r => this.renderLive(r)), 10);
		poll.add(() => this.refreshScan(), 3);

		return E([], [
			E('h2', _('Cell Info')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Bands and towers the modem is using right now, and a full scan of what is available nearby. Refreshes every 10 seconds.')),
			this.liveBox,
			E('div', { 'class': 'cbi-section' }, [
				E('h3', _('Available bands (full scan)')),
				this.scanBox
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
