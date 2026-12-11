/**
 * MemoCheck editor — pure document-model helpers.
 *
 * Stateless: rich-run render/serialize (runs[] <-> DOM), wikilink
 * tokenization, ids, caret offset, the block-kind vocabulary.
 * Consumed via window.MMCEditorModel by pages/workspace.js and the
 * editor modules. No closure state — safe to load in any order.
 */
(function () {
	'use strict';

	function uid() {
		return (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
			: 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
				var r = Math.random() * 16 | 0;
				return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
			});
	}
	function bid() { return 'b' + uid().replace(/-/g, '').slice(0, 16); }
	function who() { return (window.OC && OC.getCurrentUser && OC.getCurrentUser().uid) || 'user'; }
	function pageHref(u) { return MMC.appBase() + '/page/' + encodeURIComponent(u); }

	var KINDS = [
		['paragraph', 'Paragraph'],
		['heading1', 'Heading 1'],
		['heading2', 'Heading 2'],
		['heading3', 'Heading 3'],
		['bulletItem', 'Bullet'],
		['orderedItem', 'Numbered'],
		['quote', 'Quote'],
		['callout', 'Callout'],
		['toggle', 'Toggle list']
	];

	/* ---- rich runs: render & serialize ---- */

	function wrapTag(node, tag) { var w = document.createElement(tag); w.appendChild(node); return w; }
	function runNode(r) {
		var node;
		var href = r.link && r.link.href;
		if (typeof href === 'string' && href.indexOf('memocheck:page/') === 0) {
			node = MMC.el('a', { class: 'mmc-wikilink', href: pageHref(href.slice('memocheck:page/'.length)) });
		} else if (typeof href === 'string' && href) {
			node = MMC.el('a', { href: href, class: 'mmc-extlink', target: '_blank', rel: 'noopener' });
		} else {
			node = document.createElement('span');
		}
		node.textContent = r.text || '';
		var m = r.marks || {};
		if (m.code) node = wrapTag(node, 'code');
		if (m.bold) node = wrapTag(node, 'strong');
		if (m.italic) node = wrapTag(node, 'em');
		if (m.strike) node = wrapTag(node, 's');
		if (m.underline) node = wrapTag(node, 'u');
		if (m.highlight) node = wrapTag(node, 'mark');
		return node;
	}
	function renderRuns(container, runs) {
		(runs || []).forEach(function (r) { container.appendChild(runNode(r)); });
	}
	var WIKILINK_RE = /\[\[([^\]|]*)\|(memocheck:page\/[0-9a-f-]{36})\]\]/gi;
	function pushRun(out, text, marks, link) {
		if (!text) return;
		var prev = out[out.length - 1];
		var sameLink = prev && ((prev.link && prev.link.href) || '') === ((link && link.href) || '');
		if (prev && sameLink && JSON.stringify(prev.marks || {}) === JSON.stringify(marks || {})) {
			prev.text += text;
			return;
		}
		var run = { text: text, marks: marks || {} };
		if (link) run.link = link;
		out.push(run);
	}
	function pushTokenized(out, text, marks, link) {
		text = (text || '').normalize('NFC');
		WIKILINK_RE.lastIndex = 0;
		var last = 0, m;
		while ((m = WIKILINK_RE.exec(text)) !== null) {
			if (m.index > last) pushRun(out, text.slice(last, m.index), marks, link);
			pushRun(out, m[1], marks, { href: m[2] });
			last = m.index + m[0].length;
		}
		if (last < text.length) pushRun(out, text.slice(last), marks, link);
	}
	function hrefToToken(href) {
		var m = (href || '').match(/\/page\/([0-9a-f-]{36})/i);
		return m ? 'memocheck:page/' + m[1] : href;
	}
	function domToRuns(root) {
		var out = [];
		function walk(node, marks, link) {
			Array.prototype.forEach.call(node.childNodes, function (ch) {
				if (ch.nodeType === 3) { pushTokenized(out, ch.nodeValue, marks, link); return; }
				if (ch.nodeType !== 1) return;
				var tag = ch.tagName;
				var m2 = Object.assign({}, marks), l2 = link;
				if (tag === 'B' || tag === 'STRONG') m2.bold = true;
				else if (tag === 'I' || tag === 'EM') m2.italic = true;
				else if (tag === 'U' || tag === 'INS') m2.underline = true;
				else if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') m2.strike = true;
				else if (tag === 'CODE') m2.code = true;
				else if (tag === 'MARK') m2.highlight = true;
				if (tag === 'A') { var h = ch.getAttribute('href') || ''; if (h) l2 = { href: hrefToToken(h) }; }
				if (tag === 'BR') return;
				walk(ch, m2, l2);
			});
		}
		walk(root, {}, null);
		if (!out.length) out.push({ text: '', marks: {} });
		return out;
	}

	function caretOffset(ed) {
		var sel = window.getSelection();
		if (!sel.rangeCount) return 0;
		var range = sel.getRangeAt(0).cloneRange();
		var pre = range.cloneRange();
		pre.selectNodeContents(ed);
		pre.setEnd(range.startContainer, range.startOffset);
		return pre.toString().length;
	}

	window.MMCEditorModel = {
		uid: uid, bid: bid, who: who, pageHref: pageHref,
		KINDS: KINDS,
		renderRuns: renderRuns, domToRuns: domToRuns, caretOffset: caretOffset,
		WIKILINK_RE: WIKILINK_RE
	};
})();
