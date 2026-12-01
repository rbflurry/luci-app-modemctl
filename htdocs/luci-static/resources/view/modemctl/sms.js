'use strict';
'require view';
'require rpc';
'require ui';
'require poll';
'require dom';

const callList = rpc.declare({ object: 'modemctl', method: 'sms_list' });
const callDelete = rpc.declare({ object: 'modemctl', method: 'sms_delete', params: [ 'path' ] });
const callSend = rpc.declare({ object: 'modemctl', method: 'sms_send', params: [ 'number', 'text' ] });

const GSM7 = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
	'¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXT = '^{}\\[~]|€';

function segmentInfo(text) {
	let gsm = true, units = 0;

	for (const ch of text) {
		if (GSM7.indexOf(ch) >= 0) units += 1;
		else if (GSM7_EXT.indexOf(ch) >= 0) units += 2;
		else { gsm = false; break; }
	}

	if (!gsm)
		units = Array.from(text).reduce((n, ch) => n + (ch.codePointAt(0) > 0xffff ? 2 : 1), 0);

	const single = gsm ? 160 : 70, multi = gsm ? 153 : 67;
	const parts = units <= single ? (units ? 1 : 0) : Math.ceil(units / multi);

	return _('%d characters, %d part(s), %s').format(units, parts, gsm ? 'GSM-7' : 'UCS-2');
}

function fmtTime(ts) {
	if (!ts) return '-';
	const d = new Date(ts.replace(/([+-]\d\d)$/, '$1:00'));
	return isNaN(d) ? ts : d.toLocaleString();
}

return view.extend({
	selected: new Set(),

	load() {
		return callList();
	},

	renderRows(res) {
		const tbody = this.tbody;
		const err = this.errBox;

		if (!tbody)
			return;

		dom.content(err, res?.error ? E('div', { 'class': 'alert-message warning' }, [ res.error ]) : '');

		const msgs = (res?.messages ?? []).slice().sort((a, b) =>
			(Date.parse(b.timestamp ?? '') || 0) - (Date.parse(a.timestamp ?? '') || 0));

		for (const p of [ ...this.selected ])
			if (!msgs.find(m => m.path == p))
				this.selected.delete(p);

		if (!msgs.length) {
			dom.content(tbody, E('tr', { 'class': 'tr placeholder' },
				E('td', { 'class': 'td', 'colspan': 5 }, E('em', _('No messages')))));
			return;
		}

		dom.content(tbody, msgs.map(m => {
			const incoming = (m.type == 'deliver' || m.state == 'received' || m.state == 'receiving');

			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'style': 'width:2em' },
					E('input', {
						'type': 'checkbox',
						'checked': this.selected.has(m.path) ? '' : null,
						'change': ev => ev.target.checked ? this.selected.add(m.path) : this.selected.delete(m.path)
					})),
				E('td', { 'class': 'td', 'style': 'white-space:nowrap' }, [
					E('strong', [ m.number ?? '-' ]), E('br'),
					E('small', [ incoming ? _('Received') : _('Sent') + (m.state ? ' (' + m.state + ')' : '') ])
				]),
				E('td', { 'class': 'td', 'style': 'white-space:pre-wrap;word-break:break-word' }, [ m.text ?? E('em', _('(no text)')) ]),
				E('td', { 'class': 'td', 'style': 'white-space:nowrap' }, [ fmtTime(m.timestamp) ]),
				E('td', { 'class': 'td cbi-section-actions' }, [
					incoming && m.number ? E('button', {
						'class': 'btn cbi-button',
						'click': () => {
							this.numEl.value = m.number;
							this.txtEl.focus();
						}
					}, _('Reply')) : '',
					' ',
					E('button', {
						'class': 'btn cbi-button cbi-button-remove',
						'click': ui.createHandlerFn(this, () => this.remove([ m.path ]))
					}, _('Delete'))
				])
			]);
		}));
	},

	refresh() {
		return callList().then(res => this.renderRows(res));
	},

	remove(paths) {
		if (!paths.length)
			return Promise.resolve();

		if (!confirm(_('Delete %d message(s)? This cannot be undone.').format(paths.length)))
			return Promise.resolve();

		return paths.reduce((p, path) => p.then(() => callDelete(path).then(r => {
			if (r?.error)
				ui.addNotification(null, E('p', [ _('Delete failed: %s').format(r.error) ]), 'error');
			this.selected.delete(path);
		})), Promise.resolve()).then(() => this.refresh());
	},

	send() {
		const numEl = this.numEl, txtEl = this.txtEl;
		const number = numEl.value.trim(), text = txtEl.value;

		if (!number || !text) {
			ui.addNotification(null, E('p', _('Enter a number and a message.')), 'warning');
			return Promise.resolve();
		}

		return callSend(number, text).then(r => {
			if (r?.error) {
				ui.addNotification(null, E('p', [ _('Sending failed: %s').format(r.error) ]), 'error');
				return;
			}

			txtEl.value = '';
			txtEl.dispatchEvent(new Event('input'));
			ui.addNotification(null, E('p', [ _('Message sent to %s.').format(number) ]), 'info');

			return this.refresh();
		});
	},

	render(res) {
		const counter = E('small', { 'class': 'cbi-value-description' }, segmentInfo(''));

		const view = E([], [
			E('h2', _('Text Messages')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Messages stored on the modem and SIM, read through ModemManager. The list refreshes every 30 seconds.')),

			this.errBox = E('div'),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', _('Inbox')),
				E('div', { 'style': 'margin-bottom:.5em' }, [
					E('button', {
						'class': 'btn cbi-button cbi-button-action',
						'click': ui.createHandlerFn(this, 'refresh')
					}, _('Refresh')),
					' ',
					E('button', {
						'class': 'btn cbi-button cbi-button-remove',
						'click': ui.createHandlerFn(this, () => this.remove([ ...this.selected ]))
					}, _('Delete selected'))
				]),
				E('table', { 'class': 'table' }, [
					E('thead', {}, E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, ''),
						E('th', { 'class': 'th' }, _('From / To')),
						E('th', { 'class': 'th' }, _('Message')),
						E('th', { 'class': 'th' }, _('Time')),
						E('th', { 'class': 'th cbi-section-actions' }, '')
					])),
					this.tbody = E('tbody')
				])
			]),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', _('New message')),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title', 'for': 'modemctl-sms-number' }, _('Number')),
					E('div', { 'class': 'cbi-value-field' },
						this.numEl = E('input', { 'id': 'modemctl-sms-number', 'class': 'cbi-input-text', 'type': 'tel', 'placeholder': '+15551234567' }))
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title', 'for': 'modemctl-sms-text' }, _('Message')),
					E('div', { 'class': 'cbi-value-field' }, [
						this.txtEl = E('textarea', {
							'id': 'modemctl-sms-text', 'class': 'cbi-input-textarea', 'rows': 4, 'style': 'width:100%', 'maxlength': 1600,
							'input': ev => { counter.textContent = segmentInfo(ev.target.value); }
						}),
						E('br'), counter
					])
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('div', { 'class': 'cbi-value-title' }, ''),
					E('div', { 'class': 'cbi-value-field' },
						E('button', { 'class': 'btn cbi-button cbi-button-positive', 'click': ui.createHandlerFn(this, 'send') }, _('Send')))
				])
			])
		]);

		this.renderRows(res);
		poll.add(() => this.refresh(), 30);

		return view;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
