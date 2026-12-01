'use strict';
'require view';
'require rpc';
'require ui';
'require poll';
'require dom';
'require form';

const callStatus = rpc.declare({ object: 'modemctl', method: 'status' });
const callSwitch = rpc.declare({ object: 'modemctl', method: 'sim_switch', params: [ 'slot' ] });
const callTtlStatus = rpc.declare({ object: 'modemctl', method: 'ttl_status' });

function row(label, value) {
	return E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left', 'style': 'width:33%' }, label),
		E('td', { 'class': 'td left' }, [ value ?? '-' ])
	]);
}

return view.extend({
	load() {
		return Promise.all([ callStatus(), callTtlStatus() ]);
	},

	renderStatus(st) {
		const err = st?.error ? E('div', { 'class': 'alert-message warning' }, [ st.error ]) : '';

		const modem = st?.modem ? E('table', { 'class': 'table' }, [
			row(_('Modem'), [ st.manufacturer, st.model ].filter(Boolean).join(' ')),
			row(_('State'), st.state + (st.failed_reason ? ' (' + st.failed_reason + ')' : '')),
			row(_('Operator'), st.operator ? '%s (%s)'.format(st.operator, st.operator_code ?? '?') : null),
			row(_('Registration'), st.registration),
			row(_('Access technology'), (st.access_tech ?? []).join(', ') || null),
			row(_('Signal quality'), st.signal_quality + '%'),
			row(_('Phone number'), (st.own_numbers ?? []).join(', ') || null),
			row(_('Active slot'), st.primary_slot ? String(st.primary_slot) : null)
		]) : '';

		const slots = (st?.slots ?? []).map(s => {
			const sim = s.sim;
			const isPrimary = (s.slot == st.primary_slot);

			return E('div', { 'class': 'cbi-section', 'style': 'flex:1;min-width:280px' }, [
				E('h3', [
					_('Slot %d').format(s.slot), ' ',
					isPrimary ? E('span', { 'class': 'label success', 'style': 'font-size:.75em' }, _('active')) : ''
				]),
				E('table', { 'class': 'table' }, s.path ? [
					row(_('Operator'), (sim?.operator || sim?.operator_code) ? E([], [
						sim.operator ?? sim.operator_code,
						(sim.operator && sim.operator_code) ? ' (%s)'.format(sim.operator_code) : '',
						sim.operator_source == 'remembered' ? E('small', { 'class': 'cbi-value-description' }, ' — ' + _('last seen when this slot was active')) : ''
					]) : (isPrimary ? null : _('Not known until this slot has been active'))),
					row(_('ICCID'), sim?.iccid),
					row(_('IMSI'), sim?.imsi)
				] : [ row(_('SIM'), isPrimary ? _('Not readable') : _('Not known until this slot is active')) ]),
				E('div', { 'style': 'margin-top:.5em' },
					E('button', {
						'class': 'btn cbi-button cbi-button-apply',
						'disabled': (isPrimary || st.switching) ? '' : null,
						'click': ui.createHandlerFn(this, 'confirmSwitch', s.slot)
					}, _('Switch to slot %d').format(s.slot)))
			]);
		});

		const progress = (st?.switching || st?.switch_log) ? E('div', { 'class': 'cbi-section' }, [
			E('h3', st.switching ? _('SIM switch in progress…') : _('Last SIM switch')),
			E('pre', { 'style': 'white-space:pre-wrap;max-height:16em;overflow:auto' }, [ st.switch_log || '…' ])
		]) : '';

		dom.content(this.statusBox, [
			err,
			E('div', { 'class': 'cbi-section' }, [ E('h3', _('Modem')), modem ]),
			E('div', { 'style': 'display:flex;gap:1em;flex-wrap:wrap' }, slots),
			progress
		]);
	},

	confirmSwitch(slot) {
		ui.showModal(_('Switch SIM slot'), [
			E('p', _('Switch the modem to SIM slot %d?').format(slot)),
			E('p', _('The cellular connection drops while the modem restarts with the other SIM. This usually takes 30 to 90 seconds. If you reach this router over the cellular link, you will lose access until it reconnects.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', {
					'class': 'btn cbi-button-apply',
					'click': ui.createHandlerFn(this, () => callSwitch(slot).then(r => {
						ui.hideModal();
						if (r?.error)
							ui.addNotification(null, E('p', [ _('SIM switch failed: %s').format(r.error) ]), 'error');
						return this.refresh();
					}))
				}, _('Switch'))
			])
		]);
	},

	renderTtl(t) {
		const foreign = t?.foreign ?? [];
		const rules = t?.active_rules ?? [];

		dom.content(this.ttlBox, E('div', { 'class': 'cbi-section' }, [
			E('h3', _('TTL / hop-limit rules in the firewall now')),
			foreign.length ? E('div', { 'class': 'alert-message warning' }, [
				E('p', _('Other TTL / hop-limit rules are also installed. They run before the per-slot setting and may cover all interfaces, not just the cellular one:')),
				E('ul', foreign.map(f => E('li', [ E('code', [ f.file ]), E('pre', { 'style': 'margin:.25em 0' }, [ f.content ]) ])))
			]) : '',
			rules.length
				? E('pre', { 'style': 'white-space:pre-wrap' }, [ rules.join('\n') ])
				: E('em', _('No TTL or hop-limit rules are active.'))
		]));
	},

	refresh() {
		return Promise.all([ callStatus(), callTtlStatus() ]).then(([ st, t ]) => {
			this.renderStatus(st);
			this.renderTtl(t);
		});
	},

	render([ st, ttl ]) {
		const m = new form.Map('modemctl', null,
			_('Settings applied when each slot becomes active. TTL / hop limit rewrite packets leaving through the cellular interface; some carriers use them to tell routed or tethered traffic apart, and 65 makes forwarded packets look like they came from a phone (64 + one hop through this router).'));

		for (const n of [ 1, 2 ]) {
			const s = m.section(form.NamedSection, 'slot' + n, 'slot', _('Slot %d settings').format(n));

			let o = s.option(form.Value, 'apn', _('APN'),
				_('Set on the cellular interface when switching to this slot. Leave empty to keep the current APN.'));
			o.placeholder = _('unchanged');
			o.rmempty = true;

			o = s.option(form.Flag, 'ttl_enabled', _('Set TTL / hop limit'));
			o.rmempty = false;

			o = s.option(form.Value, 'ttl', _('IPv4 TTL'));
			o.datatype = 'range(1,255)';
			o.placeholder = '65';
			o.default = '65';
			o.depends('ttl_enabled', '1');

			o = s.option(form.Value, 'hl', _('IPv6 hop limit'));
			o.datatype = 'range(1,255)';
			o.placeholder = '65';
			o.default = '65';
			o.depends('ttl_enabled', '1');
		}

		const adv = m.section(form.NamedSection, 'main', 'main', _('Advanced'));
		const dev = adv.option(form.Value, 'ttl_device', _('TTL / hop-limit interface'),
			_('Network device the TTL / hop-limit rule applies to. <code>wwan*</code> matches the modem\'s data interface.'));
		dev.placeholder = 'wwan*';
		dev.default = 'wwan*';
		dev.validate = (sid, v) => /^[A-Za-z0-9_.+-]{0,14}\*?$/.test(v) || _('Letters, digits and _ . + - only, optionally ending in *');

		this.statusBox = E('div');
		this.ttlBox = E('div');
		this.renderStatus(st);
		this.renderTtl(ttl);
		poll.add(() => this.refresh(), 5);

		return m.render().then(mapEl => E([], [
			E('h2', _('SIM Slots')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Choose which SIM the modem uses. Switching restarts the modem, applies that slot\'s settings and reconnects the cellular interface.')),
			this.statusBox,
			mapEl,
			this.ttlBox
		]));
	}
});
