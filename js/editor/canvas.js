/**
 * MemoCheck editor — positioned canvas (CS-01..CS-05, CS-07, CS-11 of
 * planning/features/memocheck/canvas-surface-2026-12-10/SPEC.md).
 *
 * window.MMCCanvas exposes pure helpers (unit-test seam) and
 * mount(host, ctx) — the canvas controller owning:
 *   - object frames at obj.{x,y,w,h} with z-index=z and rotation
 *   - click empty canvas -> text object at the click point (CS-03)
 *   - frame select / pointer-drag move / edge-resize / keyboard ops (CS-02)
 *   - toolbar: tools, insert menu, swatches, page menu, undo/redo (CS-04)
 *   - legacy degenerate-layout detection + one-shot flow migration (CS-07)
 *   - paste/drop ingestion + insert-at-point + drag auto-scroll (CS-11)
 *
 * ctx contract (built by pages/workspace.js):
 *   { ed, readOnly, t, el, toast, uid, bid, who, markDirty, pushUndo,
 *     announce, menuFor, openWikilink,
 *     renderContent(bodyEl, obj), focusFirstBlock(frame),
 *     frameMenuItems(obj, frame), deleteObject(obj),
 *     createTextAt(x, y), insertObjectAt(obj, pos), freeSpot(),
 *     insertTableAt(pos), insertEmbedAt(type, pos), insertChecklistAt(pos),
 *     ingestFiles(files, x, y), setCanvasBg(bg), canvasBg(),
 *     buildObjectLabel(obj, n, count) }
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el;

	// PU-06: catalog SVG via generated icons.js; fallback is a labelled
	// empty span (no glyph text ever reaches chrome).
	function icon(name, sizeClass) {
		if (window.MMCIcon) return window.MMCIcon(name, sizeClass);
		if (window.MMC && MMC.icon) return MMC.icon(name, sizeClass);
		var sp = el('span', { class: 'mmc-icon mmc-icon--missing', 'aria-hidden': 'true', 'data-icon': name || '' });
		return sp;
	}

	var DRAG_THRESHOLD = 4;
	var MIN_OBJ_W = 120, MIN_OBJ_H = 40;
	var MIN_TEXT_W = 160;
	var EDGE_SCROLL_ZONE = 48, EDGE_SCROLL_STEP = 8;

	/* ------------------------- pure helpers (tests) ------------------------- */

	// Reading order = top-to-bottom, left-to-right (CS-01). Drives DOM order;
	// z controls paint only.
	function sortForReading(objects) {
		return objects.slice().sort(function (a, b) {
			var dy = (a.y || 0) - (b.y || 0);
			return dy !== 0 ? dy : (a.x || 0) - (b.x || 0);
		});
	}

	function maxZ(objects) {
		var z = 0;
		(objects || []).forEach(function (o) { if ((o.z || 0) > z) z = o.z | 0; });
		return z;
	}

	// Legacy detection (CS-07): the linear editor wrote identical placeholder
	// geometry (x:40,y:40) for every object. A page is "legacy" when >=80% of
	// live objects share one identical (x,y) — or when a majority of object
	// pairs overlap by more than half of the smaller object's area.
	function isDegenerateLayout(objects) {
		var live = (objects || []).filter(function (o) { return !o.deleted; });
		if (live.length < 2) return false;
		var counts = {}, max = 0;
		live.forEach(function (o) {
			var k = String(o.x || 0) + ',' + String(o.y || 0);
			counts[k] = (counts[k] || 0) + 1;
			if (counts[k] > max) max = counts[k];
		});
		if ((max / live.length) >= 0.8) return true;
		var pairs = 0, hot = 0;
		for (var i = 0; i < live.length; i++) {
			for (var j = i + 1; j < live.length; j++) {
				pairs++;
				var a = live[i], b = live[j];
				var ow = Math.min((a.x || 0) + (a.w || 0), (b.x || 0) + (b.w || 0)) - Math.max(a.x || 0, b.x || 0);
				var oh = Math.min((a.y || 0) + (a.h || 0), (b.y || 0) + (b.h || 0)) - Math.max(a.y || 0, b.y || 0);
				if (ow <= 0 || oh <= 0) continue;
				var smaller = Math.min((a.w || 0) * (a.h || 0), (b.w || 0) * (b.h || 0));
				if (smaller > 0 && ow * oh > smaller * 0.5) hot++;
			}
		}
		return pairs > 0 && (hot / pairs) > 0.5;
	}

	// NFR observability: failed hit-tests/migrations report here — test hooks
	// and debug builds listen on document for 'mmc:canvas-error'.
	function canvasError(kind, detail) {
		try {
			document.dispatchEvent(new CustomEvent('mmc:canvas-error', {
				detail: { kind: kind, detail: detail === undefined || detail === null ? null : String(detail) }
			}));
		} catch (e) {}
	}

	// Deterministic flow layout (CS-07): original array order -> stacked rows.
	function flowLayout(objects, canvasW, measure) {
		var y = 16;
		objects.forEach(function (o) {
			var w = Math.max(200, Math.min(canvasW - 48, 880));
			var measured = measure ? measure(o) : 0;
			var h = Math.max(o.h || 0, measured, MIN_OBJ_H);
			o.x = 24; o.y = y; o.w = w;
			if ((o.type === 'text' || o.type === 'checklist' || o.type === 'table')) {
				o.h = Math.max(h, MIN_OBJ_H);
			} else {
				o.h = h;
			}
			y += o.h + 16;
		});
		return objects;
	}

	function clampToCanvas(obj, canvasW) {
		var minW = (obj.type === 'text' || obj.type === 'checklist') ? MIN_TEXT_W : 40;
		if (obj.w < minW) obj.w = minW;
		if (obj.h < MIN_OBJ_H) obj.h = MIN_OBJ_H;
		if (obj.x < 0) obj.x = 0;
		if (obj.y < 0) obj.y = 0;
		if (obj.w > canvasW) obj.w = canvasW;
		if (obj.x + obj.w > canvasW) obj.x = Math.max(0, canvasW - obj.w);
	}

	// First free spot for inserts (CS-11): pointer position if inside canvas,
	// else viewport-centre-ish region, pushed below existing objects when the
	// candidate rect collides with anything. `size` is the CANDIDATE object's
	// real footprint ({w,h}) — collision-testing a fixed 280x80 guess put
	// wider/taller inserts (checklist 420px, table 560px, the 360x120 insert
	// default) on top of neighbours (owner report 2026-12-11: "placement is
	// messed up when adding connections/elements"). Defaults to the
	// insertObjectAt default footprint so unknown-size callers still clear.
	function freeSpot(objects, canvasW, pointer, scrollTop, size) {
		var candW = (size && size.w) || 360;
		var candH = (size && size.h) || 120;
		// Default left margin 40 — the same edge every factory/seed object
		// uses (embeds.js, legacy migration x:40), so button/menu inserts
		// line up with existing frames instead of sitting 20px deeper.
		var x = (pointer && pointer.x !== null) ? pointer.x : 40;
		var y = (pointer && pointer.y !== null) ? pointer.y : (scrollTop || 0) + 80;
		x = Math.max(0, Math.min(x, Math.max(0, canvasW - candW)));
		var collides = function (px, py) {
			return (objects || []).some(function (o) {
				if (o.deleted) return false;
				return px < (o.x || 0) + (o.w || 0) && px + candW > (o.x || 0)
					&& py < (o.y || 0) + (o.h || 0) && py + candH > (o.y || 0);
			});
		};
		var tries = 0;
		while (collides(x, y) && tries < 400) { y += 24; tries++; }
		return { x: Math.round(x), y: Math.round(y) };
	}

	/* ---------------- WB-06/WB-07/WB-08 pure helpers ---------------- */

	// Anchor point on an object's unrotated bounds (WB-07). Rotation is
	// ignored for membership/anchors by design (BQ-2, documented in SPEC).
	function anchorPoint(obj, anchor) {
		var x = obj.x || 0, y = obj.y || 0, w = obj.w || 0, h = obj.h || 0;
		switch (anchor) {
			case 'left': return { x: x, y: y + h / 2 };
			case 'top': return { x: x + w / 2, y: y };
			case 'bottom': return { x: x + w / 2, y: y + h };
			case 'right': return { x: x + w, y: y + h / 2 };
			default: return { x: x + w / 2, y: y + h / 2 };
		}
	}

	// Side of `from` facing `to` (dominant axis centre-to-centre).
	function dominantAnchor(from, to) {
		var dx = ((to.x || 0) + (to.w || 0) / 2) - ((from.x || 0) + (from.w || 0) / 2);
		var dy = ((to.y || 0) + (to.h || 0) / 2) - ((from.y || 0) + (from.h || 0) / 2);
		if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'right' : 'left';
		return dy >= 0 ? 'bottom' : 'top';
	}

	function oppositeAnchor(a) {
		return { right: 'left', left: 'right', top: 'bottom', bottom: 'top' }[a] || 'center';
	}

	function byUuid(objects, uuid) {
		var found = null;
		(objects || []).forEach(function (o) { if (o.uuid === uuid) found = o; });
		return found;
	}

	// Connector geometry recomputed from endpoint frames (WB-07): the
	// connector object's own x/y/w/h is the anchor bbox (+2px min slab so
	// the schema's 1..20000 size range always holds).
	function connectorGeometry(objects, conn) {
		var d = (conn && conn.data) || {};
		var from = byUuid(objects, d.fromUuid);
		var to = byUuid(objects, d.toUuid);
		if (!from || !to || from.deleted || to.deleted) return null;
		var p1 = anchorPoint(from, d.fromAnchor);
		var p2 = anchorPoint(to, d.toAnchor);
		var x = Math.min(p1.x, p2.x), y = Math.min(p1.y, p2.y);
		return {
			x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
			bbox: {
				x: Math.round(x), y: Math.round(y),
				w: Math.max(2, Math.round(Math.abs(p2.x - p1.x))),
				h: Math.max(2, Math.round(Math.abs(p2.y - p1.y)))
			}
		};
	}

	// SVG for a connector: line (or elbow-free straight segment) + arrowhead
	// at the target anchor pointing along the segment. Pure DOM building on
	// the shared el() helper — no innerHTML, colours come from data.color
	// (validated hex by the schema) via attributes only.
	function connectorSvg(conn, objects) {
		var g = connectorGeometry(objects, conn);
		// Render from the recomputed geometry, not the persisted bbox: a
		// bbox written by another client (or before an endpoint moved in a
		// merge) must never offset/clip the line.
		var bw = g ? g.bbox.w : (conn.w || 2), bh = g ? g.bbox.h : (conn.h || 2);
		var svg = el('svg', {
			class: 'mmc-connector', 'aria-hidden': 'true', focusable: 'false',
			viewBox: '0 0 ' + Math.max(2, bw) + ' ' + Math.max(2, bh),
			preserveAspectRatio: 'none'
		});
		if (!g) return svg;
		var bx = g.bbox.x, by = g.bbox.y;
		var x1 = g.x1 - bx, y1 = g.y1 - by, x2 = g.x2 - bx, y2 = g.y2 - by;
		var width = (conn.data && conn.data.width) || 2;
		var color = (conn.data && conn.data.color) || '#222222';
		svg.appendChild(el('line', {
			x1: String(x1), y1: String(y1), x2: String(x2), y2: String(y2),
			stroke: color, 'stroke-width': String(width), fill: 'none'
		}));
		var ang = Math.atan2(y2 - y1, x2 - x1);
		var ah = Math.max(8, width * 4);
		var pA = { x: x2 - ah * Math.cos(ang - 0.42), y: y2 - ah * Math.sin(ang - 0.42) };
		var pB = { x: x2 - ah * Math.cos(ang + 0.42), y: y2 - ah * Math.sin(ang + 0.42) };
		svg.appendChild(el('polygon', {
			points: x2 + ',' + y2 + ' ' + pA.x.toFixed(1) + ',' + pA.y.toFixed(1) + ' ' + pB.x.toFixed(1) + ',' + pB.y.toFixed(1),
			fill: color, stroke: 'none'
		}));
		return svg;
	}

	// WB-06 membership: object centre inside frame bounds (unrotated),
	// innermost frame wins when frames nest. Connectors and ink (page-space)
	// are never members; frames themselves can be members of outer frames.
	function centreIn(obj, frame) {
		var cx = (obj.x || 0) + (obj.w || 0) / 2;
		var cy = (obj.y || 0) + (obj.h || 0) / 2;
		return cx >= (frame.x || 0) && cx <= (frame.x || 0) + (frame.w || 0)
			&& cy >= (frame.y || 0) && cy <= (frame.y || 0) + (frame.h || 0);
	}

	function innermostFrame(objects, obj) {
		var best = null;
		var objArea = (obj.w || 0) * (obj.h || 0);
		(objects || []).forEach(function (o) {
			if (o === obj || o.type !== 'frame' || o.deleted) return;
			// A containing frame cannot be a member of the smaller frame it
			// contains (its centre may fall inside the inner frame) — a
			// frame's parent must be strictly larger.
			if (obj.type === 'frame' && (o.w || 0) * (o.h || 0) <= objArea) return;
			if (!centreIn(obj, o)) return;
			var area = (o.w || 0) * (o.h || 0);
			if (!best || area < (best.w || 0) * (best.h || 0)) best = o;
		});
		return best;
	}

	function frameMembers(objects, frame) {
		return (objects || []).filter(function (o) {
			if (o === frame || o.deleted) return false;
			if (o.type === 'connector' || o.type === 'ink') return false;
			return innermostFrame(objects, o) === frame;
		});
	}

	// WB-06 nested move: moving a frame must carry its whole subtree —
	// direct members plus, recursively, the members of member frames.
	// (frameMembers alone is innermost-only, so a nested frame's members
	// would be stranded when an outer frame moves.) Parent chains are
	// strictly area-increasing, hence acyclic; `seen` guards anyway.
	function frameMoveSet(objects, frame) {
		var out = [], seen = {};
		function visit(f) {
			if (!f || seen[f.uuid]) return;
			seen[f.uuid] = true;
			out.push(f);
			frameMembers(objects, f).forEach(function (m) {
				if (m.type === 'frame') visit(m);
				else if (!seen[m.uuid]) { seen[m.uuid] = true; out.push(m); }
			});
		}
		visit(frame);
		return out;
	}

	// WB-06/WB-08 shared move delta: one applied delta for the whole moving
	// group, clamped by the group's own bounds (left edge ≥ 0, right edge
	// ≤ canvas width; canvas height grows, so no bottom bound). Members
	// keep their relative spacing even at the canvas edge — never clamped
	// independently per object.
	function appliedGroupDelta(objects, dx, dy, canvasW) {
		var list = (objects || []).filter(Boolean);
		if (!list.length) return { dx: 0, dy: 0 };
		var minX = Infinity, minY = Infinity, maxRight = -Infinity;
		list.forEach(function (o) {
			var x = o.x || 0, y = o.y || 0;
			if (x < minX) minX = x;
			if (y < minY) minY = y;
			if (x + (o.w || 0) > maxRight) maxRight = x + (o.w || 0);
		});
		var maxDx = (typeof canvasW === 'number' && isFinite(canvasW))
			? Math.max(0, canvasW - maxRight) : Infinity;
		return {
			dx: Math.max(-minX, Math.min(dx || 0, maxDx)),
			dy: Math.max(-minY, dy || 0),
		};
	}

	// WB-08 marquee hits: rect intersection, ink/connectors excluded (ink is
	// page-space and would always hit; connectors follow endpoints anyway).
	function marqueeHits(objects, rect) {
		var x2 = rect.x + rect.w, y2 = rect.y + rect.h;
		return (objects || []).filter(function (o) {
			if (o.deleted || o.type === 'ink' || o.type === 'connector') return false;
			return (o.x || 0) < x2 && (o.x || 0) + (o.w || 0) > rect.x
				&& (o.y || 0) < y2 && (o.y || 0) + (o.h || 0) > rect.y;
		});
	}

	function frameLabel(obj, n, count, tt) {
		var typeNames = {
			text: tt('Text'), checklist: tt('Checklist'), table: tt('Table'),
			image: tt('Image'), file: tt('File'), audio: tt('Audio'),
			shape: tt('Shape'), ink: tt('Ink drawing'), refcard: tt('Reference card'),
			frame: tt('Frame'), connector: tt('Attached connector')
		};
		return (typeNames[obj.type] || obj.type || tt('Object'))
			+ ' — ' + tt('object %d of %d').replace('%d', String(n)).replace('%d', String(count));
	}

	/* ------------------------------ controller ------------------------------ */

	function mount(host, ctx) {
		var state = {
			tool: 'select',           // select|pen|highlighter|eraser|shape:<kind>
			selected: null,
			selectedSet: {},          // WB-08: uuid -> true (multi-selection)
			frameBtn: null,
			connectFrom: null,        // WB-07 armed connector source uuid
			pointer: { x: null, y: null },
			style: {
				pen: { color: '#222222', width: 3 },
				highlighter: { color: '#facc15', width: 18 },
				shape: { strokeColor: '#222222', strokeWidth: 2, fillColor: null }
			},
			inkCtl: null,
			toolbar: null,
			styleRow: null,
			migrated: false
		};

		function canvasW() { return Math.max(280, host.clientWidth || 760); }
		function objects() {
			return (((ctx.ed.doc && ctx.ed.doc.page && ctx.ed.doc.page.objects) || []));
		}
		function live() { return objects().filter(function (o) { return !o.deleted; }); }

		function scrollParent() {
			var n = host.parentElement;
			while (n) {
				var oy = window.getComputedStyle(n).overflowY;
				if (oy === 'auto' || oy === 'scroll') return n;
				n = n.parentElement;
			}
			return document.scrollingElement || document.documentElement;
		}

		function toCanvas(e) {
			var r = host.getBoundingClientRect();
			return { x: e.clientX - r.left, y: e.clientY - r.top };
		}

		function applyGeometry(frame, obj) {
			if (obj.type === 'ink') {
				// The ink layer is page-space: the frame fills the canvas so
				// strokes keep true canvas coordinates regardless of where
				// the nominal object rect sits.
				frame.style.left = '0px';
				frame.style.top = '0px';
				frame.style.width = '100%';
				frame.style.height = '100%';
				frame.style.zIndex = '0';
				frame.style.transform = '';
				return;
			}
			// Display-clamp only: on viewports narrower than the authored
			// geometry a frame stays visible/usable without mutating obj.x/w
			// (resize drags still write true canvas coords via clampToCanvas).
			var cw = canvasW();
			var dx = Math.max(0, Math.min(obj.x, Math.max(0, cw - obj.w)));
			var dw = Math.min(obj.w, Math.max(96, cw - dx));
			frame.style.left = dx + 'px';
			frame.style.top = obj.y + 'px';
			frame.style.width = dw + 'px';
			var flowType = (obj.type === 'text' || obj.type === 'checklist' || obj.type === 'table');
			if (flowType) frame.style.minHeight = obj.h + 'px';
			else frame.style.height = obj.h + 'px';
			frame.style.zIndex = String(obj.z || 0);
			frame.style.transform = obj.rotation ? 'rotate(' + obj.rotation + 'deg)' : '';
		}

		function fitHeight() {
			var bottom = 0;
			live().forEach(function (o) { bottom = Math.max(bottom, (o.y || 0) + (o.h || 0)); });
			host.style.minHeight = Math.max(bottom + 480, host.clientHeight || 0, 480) + 'px';
		}

		/* ---- frame ---- */

		var RZ_ALL = ['e', 's', 'se'];
		var RZ_FLOW = ['e']; // text/checklist/table resize width-only (h auto-grows)

		function frameEl(obj, n, count) {
			var frame = el('div', {
				class: 'mmc-obj mmc-obj--' + obj.type,
				'data-obj': obj.uuid,
				'aria-label': frameLabel(obj, n, count, t)
			});
			if (obj.type === 'ink') {
				frame.setAttribute('aria-hidden', 'true');
			} else {
				frame.setAttribute('tabindex', '0');
				frame.setAttribute('role', 'group');
			}
			applyGeometry(frame, obj);
			var body = el('div', { class: 'mmc-obj__body' });
			frame.appendChild(body);
			ctx.renderContent(body, obj);

			if (!ctx.readOnly && obj.type !== 'ink') {
				var grip = el('button', {
					type: 'button', class: 'mmc-obj__grip',
					'aria-label': t('Object menu'), 'aria-haspopup': 'menu',
					title: t('Drag to move · Click for menu')
				});
				// Standard six-dot block handle (Lucide grip-vertical) — the
				// same drag+menu affordance Notion/Miro use, never a text
				// glyph (2026-12-11 icon audit).
				grip.appendChild(icon('grip-vertical', 'mmc-icon--sm'));
				// CS-02: the frame grip is the move handle — drag 4px+ moves
				// the object, a plain click opens the object menu. This is
				// also the touch path (body drags are mouse-only).
				var gripMoved = false;
				grip.addEventListener('click', function (e) {
					e.stopPropagation();
					if (gripMoved) { gripMoved = false; return; }
					select(frame);
					ctx.menuFor(grip, ctx.frameMenuItems(obj, frame));
				});
				grip.addEventListener('pointerdown', function (e) {
					e.stopPropagation();
					if (ctx.readOnly || e.button !== 0) return;
					if (e.shiftKey) { gripMoved = true; state.ignoreNextFocusin = true; toggleSelect(frame); return; }
					if (!state.selectedSet[obj.uuid]) select(frame);
					else { state.selected = frame; syncSelectionUI(); }
					beginMove(e, frame, obj, function (moved) { gripMoved = moved; });
				});
				frame.appendChild(grip);
				// WB-07: connector port on the frame's left-edge midpoint —
				// the standard connection-point spot; the right edge belongs
				// to the resize handles (2026-12-11 placement audit).
				if (obj.type !== 'connector' && obj.type !== 'ink') {
					var port = el('button', {
						type: 'button', class: 'mmc-obj__conn',
						'aria-label': t('Connect to another object'),
						title: t('Connect to another object'), tabindex: '-1'
					});
					port.addEventListener('pointerdown', function (e) { beginConnectDrag(e, obj); });
					// Keyboard path (WB-07): the port is a real tab stop while
					// its object is selected (syncSelectionUI); Enter/Space
					// arms the connection exactly like a port click, then
					// Enter/Space on the target frame completes it.
					port.addEventListener('keydown', function (e) {
						if (e.key !== 'Enter' && e.key !== ' ') return;
						e.preventDefault();
						e.stopPropagation();
						state.connectFrom = obj.uuid;
						ctx.announce(t('Choose the other object to connect.'));
					});
					frame.appendChild(port);
				}
				var kinds = obj.type === 'connector' ? []
					: (obj.type === 'text' || obj.type === 'checklist' || obj.type === 'table')
					? RZ_FLOW : RZ_ALL;
				var rzLabels = { e: t('Resize width'), s: t('Resize height'), se: t('Resize width and height') };
				kinds.forEach(function (k) {
					var h = el('button', {
						type: 'button', class: 'mmc-obj__rz mmc-obj__rz--' + k,
						'aria-label': rzLabels[k] || t('Resize'), title: rzLabels[k] || t('Resize'), tabindex: '-1'
					});
					h.addEventListener('pointerdown', function (e) { startResize(e, frame, obj, k); });
					frame.appendChild(h);
				});
				// Selection action bar (owner report 2026-12-11: "nobody can
				// deduct from the icons what is up"): grip/squares/dot are
				// icon-only chrome whose verbs sighted users cannot infer.
				// The selected object therefore carries its own words plus
				// the two real actions as labelled buttons — Connect arms
				// the same connectFrom flow the port drag/keyboard use
				// (target frame pointerdown completes it, onFrameDown).
				var actions = el('div', { class: 'mmc-obj__actions', role: 'group', 'aria-label': t('Object actions') });
				actions.appendChild(el('span', {
					class: 'mmc-obj__actions-hint',
					text: obj.type === 'connector'
						? t('Drag to move')
						: t('Drag to move · Drag a square to resize · Drag the dot to connect')
				}));
				if (obj.type !== 'connector') {
					var connectBtn = el('button', {
						type: 'button', class: 'mmc-btn mmc-btn--tertiary mmc-obj__actions-btn',
						'aria-pressed': 'false', title: t('Connect to another object')
					}, [icon('link', 'mmc-icon--sm'), el('span', { text: t('Connect') })]);
					connectBtn.addEventListener('click', function (e) {
						e.stopPropagation();
						// select() first: the host pointerup handler above
						// deselects on any non-travelled click that started
						// with a selection (frame-body clicks survive via
						// beginMove re-selecting; button clicks must too,
						// or the bar hides itself right after arming).
						select(frame);
						state.connectFrom = obj.uuid;
						syncSelectionUI();
						ctx.announce(t('Choose the other object to connect.'));
					});
					actions.appendChild(connectBtn);
				}
				var menuBtn = el('button', {
					type: 'button', class: 'mmc-btn mmc-btn--tertiary mmc-obj__actions-btn',
					'aria-haspopup': 'menu', title: t('Object menu')
				}, [icon('more-horizontal', 'mmc-icon--sm'), el('span', { text: t('Object menu') })]);
				menuBtn.addEventListener('click', function (e) {
					e.stopPropagation();
					select(frame);
					ctx.menuFor(menuBtn, ctx.frameMenuItems(obj, frame));
				});
				actions.appendChild(menuBtn);
				frame.appendChild(actions);
				frame.addEventListener('pointerdown', function (e) { onFrameDown(e, frame, obj); });
				frame.addEventListener('keydown', function (e) { onFrameKey(e, frame, obj); });
				frame.addEventListener('focusin', function () {
					// A shift-click toggles on pointerdown, then the click
					// focuses the frame — that focusin must not reset the set.
					if (state.ignoreNextFocusin) { state.ignoreNextFocusin = false; return; }
					if (state.selectedSet && state.selectedSet[obj.uuid] && selectionUuids().length > 1) {
						state.selected = frame; syncSelectionUI();
					} else select(frame);
				});
				frame.addEventListener('focusout', function (e) {
					if (!frame.contains(e.relatedTarget)) maybeDiscardEmpty(frame, obj);
				});
			}
			return frame;
		}

		function insertInReadingOrder(frame, obj) {
			var siblings = sortForReading(live());
			var idx = siblings.indexOf(obj);
			var next = siblings[idx + 1];
			if (next) {
				var nf = host.querySelector('.mmc-obj[data-obj="' + next.uuid + '"]');
				if (nf) { host.insertBefore(frame, nf); return; }
			}
			host.appendChild(frame);
		}

		// CS-08: a visually-hidden, reading-ordered outline mirrors the canvas
		// for screen readers — frames are the visual surface, this list is the
		// navigable structure. Rebuilt whenever frames re-render or re-order.
		var outlineEl = null;
		function syncOutline() {
			if (!outlineEl) {
				outlineEl = el('ul', { class: 'mmc-obj-outline', 'aria-label': t('Objects on this page') });
			}
			outlineEl.innerHTML = '';
			var ordered = sortForReading(live());
			ordered.forEach(function (o, i) {
				outlineEl.appendChild(el('li', { text: frameLabel(o, i + 1, ordered.length, t) }));
			});
			if (!outlineEl.parentElement) host.appendChild(outlineEl);
		}

		// WB-06 paint order: frames beneath their members, connectors above
		// endpoints. DOM order is not reading order on a canvas — the SR
		// outline (syncOutline) carries reading order.
		function paintOrder(objects) {
			var frames = [], rest = [], conns = [];
			objects.forEach(function (o) {
				if (o.type === 'frame') frames.push(o);
				else if (o.type === 'connector') conns.push(o);
				else rest.push(o);
			});
			return frames.concat(rest, conns);
		}

		function render() {
			var pad = host.querySelector('.mmc-inkpad');
			// All frames are rebuilt below — a stale selection handle would
			// make the next canvas click look like "deselect" and do nothing.
			state.selected = null;
			state.selectedSet = {};
			host.innerHTML = '';
			var ordered = sortForReading(live());
			var count = ordered.length;
			paintOrder(ordered).forEach(function (o) {
				host.appendChild(frameEl(o, ordered.indexOf(o) + 1, count));
			});
			if (pad) host.appendChild(pad); // the draw overlay paints above frames
			if (state.inkCtl && state.inkCtl.redraw) state.inkCtl.redraw();
			fitHeight();
			syncOutline();
		}

		function renderObject(obj) {
			var old = host.querySelector('.mmc-obj[data-obj="' + obj.uuid + '"]');
			var ordered = sortForReading(live());
			// Style repaints render a data-view COPY (pendingPayload
			// staging, below) — resolve the reading index by uuid so
			// the frame's aria position stays correct for copies too.
			var idx = ordered.indexOf(obj);
			if (idx < 0) {
				idx = ordered.findIndex(function (o) { return o.uuid === obj.uuid; });
			}
			var frame = frameEl(obj, idx + 1, ordered.length);
			var wasSel = old === state.selected;
			if (old) old.replaceWith(frame); else insertInReadingOrder(frame, obj);
			if (wasSel) state.selected = frame;
			syncSelectionUI();
			fitHeight();
			syncOutline();
			return frame;
		}

		/* ---- selection ---- */

		function selectionUuids() { return Object.keys(state.selectedSet || {}); }

		function syncSelectionUI() {
			var primaryId = state.selected && state.selected.getAttribute('data-obj');
			Array.prototype.forEach.call(host.querySelectorAll('.mmc-obj'), function (f) {
				var id = f.getAttribute('data-obj');
				var inSet = !!(state.selectedSet && state.selectedSet[id]);
				f.classList.toggle('is-selected', f === state.selected);
				f.classList.toggle('is-multi-selected', inSet && f !== state.selected);
				// WB-07 keyboard port: tabbable only on the primary selection
				// (unselected ports stay display:none + tabindex -1).
				var portEl = f.querySelector('.mmc-obj__conn');
				if (portEl) portEl.tabIndex = (f === state.selected) ? 0 : -1;
				// Selection action bar shows only for a single selection;
				// the Connect button's pressed state mirrors connectFrom
				// (cleared here on every selection change, e.g. completion).
				f.classList.toggle('is-single-selected', f === state.selected && selectionUuids().length === 1);
				var connectBtnEl = f.querySelector('.mmc-obj__actions-btn[aria-pressed]');
				if (connectBtnEl) connectBtnEl.setAttribute('aria-pressed', state.connectFrom === id ? 'true' : 'false');
				var obj = objOf(f);
				if (obj) f.style.zIndex = String(Math.max(0, obj.z || 0) + ((f === state.selected || inSet) ? 9000 : 0));
			});
			if (state.frameBtn) {
				var eligible = selectionUuids().filter(function (u) {
					var o = byUuid(live(), u);
					return o && o.type !== 'ink' && o.type !== 'connector';
				});
				state.frameBtn.disabled = eligible.length < 1;
			}
			void primaryId;
			// Every selection path (select/deselect/toggle/setSelection)
			// funnels through here — the style row must follow the
			// selection, or reselecting a shape leaves its colours
			// unreachable (owner report: "can't select colors").
			updateStyleRow();
		}

		function announceSelection() {
			var n = selectionUuids().length;
			if (n === 1) ctx.announce(t('1 object selected'));
			else if (n > 1) ctx.announce(t('%d objects selected').replace('%d', String(n)));
		}

		function select(frame) {
			var id = frame && frame.getAttribute('data-obj');
			state.selectedSet = id ? { [id]: true } : {};
			state.selected = frame || null;
			syncSelectionUI();
		}

		function toggleSelect(frame) {
			var id = frame && frame.getAttribute('data-obj');
			if (!id) return;
			state.selectedSet = state.selectedSet || {};
			if (state.selectedSet[id]) {
				delete state.selectedSet[id];
				if (state.selected === frame) {
					var rest = selectionUuids()[0] || null;
					state.selected = rest ? host.querySelector('.mmc-obj[data-obj="' + rest + '"]') : null;
				}
			} else {
				state.selectedSet[id] = true;
				state.selected = frame;
			}
			syncSelectionUI();
			announceSelection();
		}

		function setSelection(objectsList, primaryFrame) {
			state.selectedSet = {};
			(objectsList || []).forEach(function (o) { state.selectedSet[o.uuid] = true; });
			state.selected = primaryFrame || null;
			syncSelectionUI();
			announceSelection();
		}

		function deselect() {
			state.selected = null;
			state.selectedSet = {};
			syncSelectionUI();
		}
		function objOf(frame) {
			var id = frame && frame.getAttribute('data-obj');
			return id ? live().filter(function (o) { return o.uuid === id; })[0] : null;
		}

		// Effective data = staged pendingPayload over persisted data.
		// Style edits (shape stroke/fill, connector colour) stage into
		// ed.pendingPayload — the workspace serialize diff emits a
		// payload op only for staged changes, so mutating obj.data
		// directly would repaint locally and vanish on reload (the
		// persisted-shape recolour bug, owner report 2026-12-11).
		function effData(obj) {
			var ed = ctx.ed;
			var pend = ed && ed.pendingPayload && ed.pendingPayload[obj.uuid];
			return pend || obj.data || {};
		}

		function stageStyleData(obj, mutate) {
			var d = JSON.parse(JSON.stringify(effData(obj)));
			mutate(d);
			var ed = ctx.ed;
			if (ed) {
				ed.pendingPayload = ed.pendingPayload || {};
				ed.pendingPayload[obj.uuid] = d;
			}
			return Object.assign({}, obj, { data: d });
		}

		// Empty click-created text objects are discarded on blur (CS-03):
		// they were never saved (shell) — removing them emits no op.
		function maybeDiscardEmpty(frame, obj) {
			if (obj.type !== 'text' || frame.hasAttribute('data-keep-empty')) return;
			var ed = ctx.ed;
			if (!(ed.shellUuids && ed.shellUuids[obj.uuid])) return;
			var empty = !(obj.data.blocks || []).some(function (b) {
				return (b.runs || []).some(function (r) { return (r.text || '') !== ''; });
			});
			if (!empty) return;
			var arr = ctx.ed.doc.page.objects;
			for (var i = 0; i < arr.length; i++) if (arr[i].uuid === obj.uuid) { arr.splice(i, 1); break; }
			delete ed.shellUuids[obj.uuid];
			if (state.selected === frame) state.selected = null;
			frame.remove();
			fitHeight();
		}

		/* ---- drag / resize ---- */

		function interactiveInside(target) {
			return target && target.closest && target.closest(
				'.mmc-block__ed, .mmc-block__grip, .mmc-block__box, .mmc-block__caret, button, a, input, audio, video, [contenteditable="true"]'
			);
		}

		// WB-06: create a titled frame around the current selection.
		function createFrameFromSelection() {
			if (ctx.readOnly || !ctx.createFrameAt) return null;
			var sel = selectionUuids().map(function (u) { return byUuid(live(), u); })
				.filter(function (o) { return o && o.type !== 'ink' && o.type !== 'connector'; });
			if (!sel.length) return null;
			var x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
			sel.forEach(function (o) {
				x1 = Math.min(x1, o.x || 0); y1 = Math.min(y1, o.y || 0);
				x2 = Math.max(x2, (o.x || 0) + (o.w || 0));
				y2 = Math.max(y2, (o.y || 0) + (o.h || 0));
			});
			var rect = {
				x: Math.max(0, x1 - 16), y: Math.max(0, y1 - 40),
				w: Math.round((x2 - x1) + 32), h: Math.round((y2 - y1) + 56)
			};
			var frame = ctx.createFrameAt(rect, t('Frame'));
			if (frame) {
				var fid = frame.getAttribute && frame.getAttribute('data-obj');
				var fobj = fid ? byUuid(live(), fid) : null;
				setSelection(fobj ? [fobj] : [], frame);
				ctx.announce(t('Frame created.'));
			}
			return frame;
		}

		function finishConnect(fromObj, toObj, opts) {
			state.connectFrom = null;
			if (!fromObj || !toObj) return;
			// WB-07 degenerate cases: self-connection and connector/ink
			// endpoints are refused with a plain message (never silent,
			// never a dangling armed state).
			if (fromObj.uuid === toObj.uuid) {
				ctx.announce(t('Choose a different object to connect.'));
				return;
			}
			if (fromObj.type === 'connector' || fromObj.type === 'ink'
				|| toObj.type === 'connector' || toObj.type === 'ink') {
				ctx.announce(t('Connectors and ink drawings cannot be endpoints.'));
				return;
			}
			if (!ctx.createConnectorBetween) return;
			// A port drag starts at the grabbed port's own edge (left):
			// the source anchor is the grabbed side, the target anchor
			// is the side of the target facing the source. Everything
			// else (keyboard arm, Arrow tool) uses dominant facing sides.
			var fa = (opts && opts.fromAnchor) || dominantAnchor(fromObj, toObj);
			var ta = (opts && opts.fromAnchor) ? dominantAnchor(toObj, fromObj) : oppositeAnchor(fa);
			ctx.createConnectorBetween(fromObj, toObj, {
				fromAnchor: fa, toAnchor: ta,
				color: state.style.shape.strokeColor, width: state.style.shape.strokeWidth
			});
		}

		function onFrameDown(e, frame, obj) {
			if (ctx.readOnly || e.button !== 0) return;
			// WB-07 armed connect: this frame completes the connection
			// (the armed source itself included — finishConnect refuses
			// self-connection with a message instead of starting a move).
			if (state.connectFrom) {
				var src = byUuid(live(), state.connectFrom);
				if (src) { e.preventDefault(); select(frame); finishConnect(src, obj); return; }
				state.connectFrom = null;
			}
			if (e.shiftKey && e.pointerType !== 'touch') {
				e.preventDefault();
				state.ignoreNextFocusin = true;
				toggleSelect(frame);
				return;
			}
			// Shape tool owns the canvas: a drag anywhere (incl. over a
			// frame) draws a shape instead of moving/selecting frames.
			// Without this gate the same drag moved the frame underneath
			// and the shape gesture appeared to "do nothing".
			if (state.tool.indexOf('shape:') === 0) return;
			if (interactiveInside(e.target)) return;
			// Touch users drag via the grip — one-finger drag on the frame body
			// would fight page scroll.
			if (e.pointerType === 'touch') return;
			e.preventDefault();
			if (!(state.selectedSet && state.selectedSet[obj.uuid] && selectionUuids().length > 1)) select(frame);
			else { state.selected = frame; syncSelectionUI(); }
			beginMove(e, frame, obj);
		}

		// WB-06/WB-08: what moves together — frame + computed members, or the
		// whole multi-selection when a member is dragged. Connectors never
		// move directly; they recompute from their endpoints.
		function moversFor(obj) {
			if (obj.type === 'frame') {
				// WB-06: transitive subtree (nested members included).
				return frameMoveSet(live(), obj);
			}
			if (state.selectedSet && state.selectedSet[obj.uuid] && selectionUuids().length > 1) {
				return selectionUuids().map(function (u) { return byUuid(live(), u); }).filter(Boolean);
			}
			return [obj];
		}

		function connectorsTouching(uuids) {
			var set = {};
			(uuids || []).forEach(function (u) { set[u] = true; });
			return live().filter(function (o) {
				return o.type === 'connector'
					&& (set[o.data.fromUuid] || set[o.data.toUuid]);
			});
		}

		// Live connector follow during a drag: rebuild affected connector
		// frames from temp endpoint positions (committed objects unchanged).
		function refreshConnectorsLive(tempObjects) {
			live().forEach(function (conn) {
				if (conn.type !== 'connector') return;
				var f = host.querySelector('.mmc-obj[data-obj="' + conn.uuid + '"]');
				if (!f) return;
				var g = connectorGeometry(tempObjects, conn);
				if (!g) return;
				f.style.left = g.bbox.x + 'px';
				f.style.top = g.bbox.y + 'px';
				f.style.width = g.bbox.w + 'px';
				f.style.height = g.bbox.h + 'px';
				var body = f.querySelector('.mmc-obj__body');
				if (body) {
					body.innerHTML = '';
					var tmp = Object.assign({}, conn, { x: g.bbox.x, y: g.bbox.y, w: g.bbox.w, h: g.bbox.h });
					body.appendChild(connectorSvg(tmp, tempObjects));
				}
			});
		}

		// After committed geometry changes: recompute connector geometry
		// (persisted via the normal object_transform diff at save time).
		function afterGeometryChange(changedObjs) {
			var uuids = (changedObjs || []).map(function (o) { return o.uuid; });
			connectorsTouching(uuids).forEach(function (conn) {
				var g = connectorGeometry(live(), conn);
				if (!g) return;
				conn.x = g.bbox.x; conn.y = g.bbox.y; conn.w = g.bbox.w; conn.h = g.bbox.h;
				renderObject(conn);
			});
			syncSelectionUI();
		}

		function beginMove(e, frame, obj, onEnd) {
			if (obj.type === 'connector') { if (onEnd) onEnd(false); return; }
			var sx = e.clientX, sy = e.clientY;
			var movers = moversFor(obj).map(function (o) {
				return {
					obj: o, ox: o.x || 0, oy: o.y || 0,
					el: host.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]')
				};
			});
			var moved = false, snapped = false;
			var sp = scrollParent();
			frame.classList.add('is-dragging');
			// One applied group delta for preview + commit (WB-06): relative
			// spacing is preserved even when the group hits the canvas edge.
			var appliedFor = function (dx, dy) {
				return appliedGroupDelta(movers.map(function (m) {
					return { x: m.ox, y: m.oy, w: m.obj.w };
				}), dx, dy, canvasW());
			};
			var tempObjects = function (dx, dy) {
				var a = appliedFor(dx, dy);
				var byId = {};
				movers.forEach(function (m) { byId[m.obj.uuid] = { x: m.ox + a.dx, y: m.oy + a.dy }; });
				return live().map(function (o) {
					return byId[o.uuid] ? Object.assign({}, o, byId[o.uuid]) : o;
				});
			};
			var move = function (ev) {
				var dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (!moved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
				if (!snapped) { snapped = true; ctx.pushUndo(); }
				moved = true;
				var a = appliedFor(dx, dy);
				movers.forEach(function (m) {
					if (!m.el) return;
					m.el.style.left = (m.ox + a.dx) + 'px';
					m.el.style.top = (m.oy + a.dy) + 'px';
				});
				refreshConnectorsLive(tempObjects(dx, dy));
				edgeScroll(ev, sp);
			};
			var up = function (ev) {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				frame.classList.remove('is-dragging');
				if (!moved) { if (onEnd) onEnd(false); return; }
				var dx = ev.clientX - sx, dy = ev.clientY - sy;
				var a = appliedFor(dx, dy);
				var changed = [];
				movers.forEach(function (m) {
					m.obj.x = Math.round(m.ox + a.dx);
					m.obj.y = Math.round(m.oy + a.dy);
					if (m.el) applyGeometry(m.el, m.obj);
					changed.push(m.obj);
				});
				changed.forEach(function (o) {
					var f = host.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]');
					if (f && f !== frame) repositionInDom(f, o);
				});
				repositionInDom(frame, obj);
				afterGeometryChange(changed);
				fitHeight();
				ctx.markDirty();
				ctx.announce(t('Object moved.'));
				if (onEnd) onEnd(true);
			};
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
		}

		/* ---- WB-07 connector port drag ---- */

		function beginConnectDrag(e, obj) {
			if (ctx.readOnly || e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			if (!state.selectedSet[obj.uuid]) select(host.querySelector('.mmc-obj[data-obj="' + obj.uuid + '"]'));
			var sx = e.clientX, sy = e.clientY;
			var moved = false, cancelled = false;
			var preview = null, pline = null;
			// The port button lives on the LEFT edge midpoint — the
			// preview line must start where the pointer grabbed, not
			// at the opposite (right) anchor.
			var fromPt = anchorPoint(obj, 'left');
			var onKey = function (ev) {
				// Escape abandons the drag (no connector, no armed state).
				// Capture phase: stop the frame-level Escape handler from
				// also deselecting before the cancellation lands.
				if (ev.key !== 'Escape') return;
				ev.preventDefault();
				ev.stopPropagation();
				cancelled = true;
				if (preview) { preview.remove(); preview = null; }
			};
			var move = function (ev) {
				if (cancelled) return;
				if (!moved && Math.abs(ev.clientX - sx) < DRAG_THRESHOLD && Math.abs(ev.clientY - sy) < DRAG_THRESHOLD) return;
				moved = true;
				if (!preview) {
					preview = el('div', { class: 'mmc-conn-preview' });
					var svg = el('svg', { class: 'mmc-conn-preview__svg', 'aria-hidden': 'true', focusable: 'false' });
					pline = el('line', { stroke: state.style.shape.strokeColor, 'stroke-width': '2', 'stroke-dasharray': '5 4' });
					svg.appendChild(pline);
					preview.appendChild(svg);
					host.appendChild(preview);
				}
				var p = toCanvas(ev);
				var svgEl = preview.querySelector('svg');
				svgEl.setAttribute('viewBox', '0 0 ' + Math.max(1, host.clientWidth || 1) + ' ' + Math.max(1, host.clientHeight || 1));
				pline.setAttribute('x1', String(fromPt.x)); pline.setAttribute('y1', String(fromPt.y));
				pline.setAttribute('x2', String(p.x)); pline.setAttribute('y2', String(p.y));
			};
			var up = function (ev) {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				document.removeEventListener('keydown', onKey, true);
				if (preview) preview.remove();
				// The trailing click of this press (target = nearest common
				// ancestor when the drag ends off-port, often the host) must
				// not be read as a canvas-background click: without this the
				// host click handler deselects the source the moment a
				// connect drag (or its Escape-cancel) completes (WB-07).
				state.suppressNextHostClick = true;
				if (cancelled) { ctx.announce(t('Connecting cancelled.')); return; }
				if (!moved) {
					// Click (or Enter) on the port arms the connection.
					state.connectFrom = obj.uuid;
					ctx.announce(t('Choose the other object to connect.'));
					return;
				}
				var under = document.elementFromPoint(ev.clientX, ev.clientY);
				var tf = under && under.closest ? under.closest('.mmc-obj') : null;
				var tid = tf && tf.getAttribute('data-obj');
				var target = tid ? byUuid(live(), tid) : null;
				// finishConnect refuses self/connector/ink with a message.
				if (target) finishConnect(obj, target, { fromAnchor: 'left' });
			};
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
			document.addEventListener('keydown', onKey, true);
		}

		function startResize(e, frame, obj, kind) {
			// WB-06 resize semantics: handles are e/s/se only, so a resize
			// never moves the frame origin — members are NOT translated by
			// a resize (origin delta is zero); membership simply recomputes
			// from the new bounds. Only moves translate members (moveSet).
			if (ctx.readOnly || e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			select(frame);
			var sx = e.clientX, sy = e.clientY;
			var ow = obj.w, oh = obj.h;
			var moved = false, snapped = false;
			var flowType = (obj.type === 'text' || obj.type === 'checklist' || obj.type === 'table');
			var move = function (ev) {
				var dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (!moved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
				if (!snapped) { snapped = true; ctx.pushUndo(); }
				moved = true;
				var nw = ow, nh = oh;
				if (kind === 'e' || kind === 'se') nw = ow + dx;
				if (kind === 's' || kind === 'se') nh = oh + dy;
				var minW = flowType ? MIN_TEXT_W : 40;
				nw = Math.max(minW, Math.min(nw, canvasW() - obj.x));
				nh = Math.max(MIN_OBJ_H, nh);
				frame.style.width = nw + 'px';
				if (!flowType) frame.style.height = nh + 'px';
				else frame.style.minHeight = nh + 'px';
			};
			var up = function (ev) {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				if (!moved) return;
				var dx = ev.clientX - sx, dy = ev.clientY - sy;
				if (kind === 'e' || kind === 'se') obj.w = Math.round(Math.max(flowType ? MIN_TEXT_W : 40, Math.min(ow + dx, canvasW() - obj.x)));
				if (kind === 's' || kind === 'se') obj.h = Math.round(Math.max(MIN_OBJ_H, oh + dy));
				clampToCanvas(obj, canvasW());
				applyGeometry(frame, obj);
				afterGeometryChange([obj]);
				fitHeight();
				ctx.markDirty();
				ctx.announce(t('Object resized.'));
			};
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
		}

		function edgeScroll(ev, sp) {
			if (!sp) return;
			var r = sp.getBoundingClientRect();
			if (ev.clientY > r.bottom - EDGE_SCROLL_ZONE) sp.scrollTop += EDGE_SCROLL_STEP;
			else if (ev.clientY < r.top + EDGE_SCROLL_ZONE) sp.scrollTop -= EDGE_SCROLL_STEP;
		}

		function repositionInDom(frame, obj) {
			var next = sortForReading(live())[(sortForReading(live()).indexOf(obj)) + 1];
			if (next) {
				var nf = host.querySelector('.mmc-obj[data-obj="' + next.uuid + '"]');
				if (nf && nf !== frame) { host.insertBefore(frame, nf); return; }
			}
			host.appendChild(frame);
		}

		/* ---- keyboard on frames (CS-08) ---- */

		function onFrameKey(e, frame, obj) {
			if (ctx.readOnly) return;
			if (e.target !== frame) return;
			// WB-07 armed connect completes on Enter/Space on the target frame
			// (the source frame itself included — finishConnect refuses
			// self-connection with a message instead of leaving it armed).
			if (state.connectFrom && (e.key === 'Enter' || e.key === ' ')) {
				var srcK = byUuid(live(), state.connectFrom);
				if (srcK) { e.preventDefault(); finishConnect(srcK, obj); return; }
				state.connectFrom = null;
			}
			// WB-08 keyboard selection: Ctrl+Space toggles, Ctrl+A selects all.
			if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
				e.preventDefault();
				toggleSelect(frame);
				return;
			}
			if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
				e.preventDefault();
				setSelection(marqueeHits(live(), { x: -1e6, y: -1e6, w: 2e6, h: 2e6 }), frame);
				return;
			}
			// WB-07 keyboard arm: C starts a connection from this object.
			if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && obj.type !== 'connector' && obj.type !== 'ink') {
				e.preventDefault();
				state.connectFrom = obj.uuid;
				ctx.announce(t('Choose the other object to connect.'));
				return;
			}
			var step = e.shiftKey ? 10 : 1;
			var dx = 0, dy = 0, moved = false;
			if (e.key === 'ArrowLeft') { dx = -step; moved = true; }
			else if (e.key === 'ArrowRight') { dx = step; moved = true; }
			else if (e.key === 'ArrowUp' && !e.altKey) { dy = -step; moved = true; }
			else if (e.key === 'ArrowDown' && !e.altKey) { dy = step; moved = true; }
			else if (e.key === 'ArrowUp' && e.altKey) { obj.z = Math.min(10000, (obj.z || 0) + 1); moved = true; }
			else if (e.key === 'ArrowDown' && e.altKey) { obj.z = Math.max(0, (obj.z || 0) - 1); moved = true; }
			if (moved) {
				e.preventDefault();
				pushUndoCoalesced();
				var changed = [obj];
				if (obj.type === 'connector') {
					// Connectors recompute from endpoints — nudging one is a no-op.
					changed = [];
				} else if (dx || dy) {
					// Frames carry members (WB-06); a multi-selection moves together.
					// One group-bounded delta for primary + members (WB-06/WB-08):
					// relative spacing survives the canvas edge exactly.
					var movers = moversFor(obj).filter(function (o) { return o !== obj; });
					var applied = appliedGroupDelta([obj].concat(movers), dx, dy, canvasW());
					obj.x = (obj.x || 0) + applied.dx;
					obj.y = (obj.y || 0) + applied.dy;
					movers.forEach(function (o) {
						o.x = (o.x || 0) + applied.dx;
						o.y = (o.y || 0) + applied.dy;
						var f = host.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]');
						if (f) applyGeometry(f, o);
						changed.push(o);
					});
				}
				applyGeometry(frame, obj);
				repositionInDom(frame, obj);
				afterGeometryChange(changed);
				fitHeight();
				ctx.markDirty();
				return;
			}
			if (e.key === 'Enter' || e.key === 'F2') {
				e.preventDefault();
				ctx.focusFirstBlock(frame);
			} else if (e.key === 'Delete' || e.key === 'Backspace') {
				e.preventDefault();
				ctx.pushUndo();
				// WB-08: deleting one member of a multi-selection deletes the set.
				if (state.selectedSet && state.selectedSet[obj.uuid] && selectionUuids().length > 1) {
					var victims = selectionUuids().map(function (u) { return byUuid(live(), u); }).filter(Boolean);
					deselect();
					victims.forEach(function (v) { ctx.deleteObject(v); });
				} else {
					ctx.deleteObject(obj);
				}
				ctx.markDirty();
			} else if (e.key === 'Escape') {
				state.connectFrom = null;
				deselect();
				frame.focus();
			}
		}

		var nudgeUndoOpen = false, nudgeTimer = null;
		function pushUndoCoalesced() {
			if (nudgeUndoOpen) return;
			nudgeUndoOpen = true;
			ctx.pushUndo();
			clearTimeout(nudgeTimer);
			// CS-08/AC-8.2: rapid nudges coalesce — 300 ms idle debounce.
			nudgeTimer = setTimeout(function () { nudgeUndoOpen = false; }, 300);
		}

		/* ---- click-to-create (CS-03) ---- */

		function onCanvasPointer(e) {
			var p = toCanvas(e);
			state.pointer = { x: p.x, y: p.y };
		}
		host.addEventListener('pointermove', onCanvasPointer);
		host.addEventListener('pointerdown', onCanvasPointer);

		var downAt = null;
		// Capture phase: snapshot hadSelection BEFORE frame handlers toggle
		// the set on this same pointerdown (WB-08 shift-click), otherwise
		// the pointerup handler below would instantly deselect it again.
		host.addEventListener('pointerdown', function (e) {
			downAt = { x: e.clientX, y: e.clientY, hadSelection: !!state.selected, target: e.target };
		}, true);
		host.addEventListener('pointerup', function (e) {
			var d = downAt; downAt = null;
			if (!d || ctx.readOnly) return;
			if (e.shiftKey) return; // WB-08: a shift-toggle owns this gesture
			var travelled = Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > DRAG_THRESHOLD;
			if (travelled) return;
			var onBackground = (e.target === host);
			if (d.hadSelection) { deselect(); return; }
			if (!onBackground) return;
			if (e.pointerType === 'touch') return; // touch taps pan/select; creation via tools
			if (state.tool === 'select' || state.tool === 'text') {
				var p = toCanvas(e);
				ctx.pushUndo();
				ctx.createTextAt(p.x - 8, p.y - 12);
			}
		});
		// Deselect when clicking canvas background even without movement.
		host.addEventListener('click', function (e) {
			// A completed marquee ends in a click on the host — that click
			// must not undo the selection it just made (WB-08).
			if (state.suppressNextHostClick) { state.suppressNextHostClick = false; return; }
			if (e.target === host) deselect();
		});

		/* ---- WB-08 marquee multi-select (background drag, select tool) ---- */
		host.addEventListener('pointerdown', function (e) {
			if (ctx.readOnly || e.button !== 0 || e.pointerType === 'touch') return;
			if (state.tool !== 'select') return;
			if (e.target !== host) return;
			// The marquee owns this press: preventDefault stops the browser
			// focus dump (canvas → shell) whose focus-preservation rescue
			// would otherwise yank focus into a block editor and steal the
			// prior selection before the gesture (or its Escape) lands.
			e.preventDefault();
			var start = toCanvas(e);
			var additive = e.shiftKey;
			var box = null, travelled = false, cancelled = false;
			var onKey = function (ev) {
				// Escape abandons the marquee; the prior selection stands.
				// Capture phase: stop the frame-level Escape handler from
				// deselecting the focused object before cancellation lands.
				if (ev.key !== 'Escape') return;
				ev.preventDefault();
				ev.stopPropagation();
				cancelled = true;
				if (box) { box.remove(); box = null; }
			};
			var move = function (ev) {
				if (cancelled) return;
				var p = toCanvas(ev);
				var x = Math.min(start.x, p.x), y = Math.min(start.y, p.y);
				var w = Math.abs(p.x - start.x), h = Math.abs(p.y - start.y);
				if (!travelled && w < DRAG_THRESHOLD && h < DRAG_THRESHOLD) return;
				travelled = true;
				if (!box) {
					box = el('div', { class: 'mmc-marquee', 'aria-hidden': 'true' });
					host.appendChild(box);
				}
				box.style.left = x + 'px'; box.style.top = y + 'px';
				box.style.width = w + 'px'; box.style.height = h + 'px';
			};
			var up = function (ev) {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				document.removeEventListener('keydown', onKey, true);
				if (box) box.remove();
				if (cancelled) {
					// Keep the pre-marquee selection; swallow the trailing
					// host click so it cannot deselect either.
					state.suppressNextHostClick = true;
					ctx.announce(t('Selection cancelled.'));
					return;
				}
				if (!travelled) return;
				state.suppressNextHostClick = true;
				var p = toCanvas(ev);
				var rect = {
					x: Math.min(start.x, p.x), y: Math.min(start.y, p.y),
					w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y)
				};
				var hits = marqueeHits(live(), rect);
				if (additive) {
					var merged = {};
					selectionUuids().forEach(function (u) { merged[u] = true; });
					hits.forEach(function (o) { merged[o.uuid] = true; });
					var primary = hits.length
						? host.querySelector('.mmc-obj[data-obj="' + hits[0].uuid + '"]')
						: state.selected;
					setSelection(Object.keys(merged).map(function (u) { return byUuid(live(), u); }).filter(Boolean), primary);
				} else {
					var prim = hits.length
						? host.querySelector('.mmc-obj[data-obj="' + hits[0].uuid + '"]')
						: null;
					setSelection(hits, prim);
				}
				if (hits.length) edgeScroll(ev, scrollParent());
			};
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
			document.addEventListener('keydown', onKey, true);
		});

		/* ---- paste & drop ingestion (CS-11) ---- */

		host.addEventListener('paste', function (e) {
			if (ctx.readOnly) return;
			var inside = e.target && e.target.closest
				&& e.target.closest('.mmc-block__ed, input, textarea, [contenteditable="true"]');
			// PU-09: files paste anywhere in the editor (incl. focussed text
			// blocks). Text keeps native behaviour inside blocks — a clipboard
			// carrying both must lose neither payload.
			if (inside) {
				var cdIn = e.clipboardData;
				var filesIn = (cdIn && cdIn.files && cdIn.files.length) ? Array.prototype.slice.call(cdIn.files) : null;
				if (filesIn && filesIn.length) {
					var spotIn = freeSpot(live(), canvasW(), null, scrollParent() ? scrollParent().scrollTop : 0);
					ctx.ingestFiles(filesIn, spotIn.x, spotIn.y);
				}
				return;
			}
			var cd = e.clipboardData;
			if (!cd) return;
			var files = (cd.files && cd.files.length) ? Array.prototype.slice.call(cd.files) : null;
			var p = { x: state.pointer.x, y: state.pointer.y };
			if (p.x === null) p = null;
			var spot = freeSpot(live(), canvasW(), p, scrollParent() ? scrollParent().scrollTop : 0);
			if (files && files.length) {
				e.preventDefault();
				ctx.ingestFiles(files, spot.x, spot.y);
				return;
			}
			var txt = cd.getData('text/plain');
			if (txt && txt.trim() !== '') {
				e.preventDefault();
				ctx.pushUndo();
				var frame = ctx.createTextAt(spot.x, spot.y, { silent: true });
				var obj = objOf(frame);
				if (obj) {
					obj.data.blocks = txt.split(/\n+/).filter(function (s) { return s.trim() !== ''; }).map(function (s) {
						return { blockId: ctx.bid(), kind: 'paragraph', indent: 0, runs: [{ text: s, marks: {} }] };
					});
					if (!obj.data.blocks.length) obj.data.blocks = [{ blockId: ctx.bid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }];
					renderObject(obj);
					ctx.markDirty();
				}
			}
		});

		var dropMark = null;
		host.addEventListener('dragover', function (e) {
			if (ctx.readOnly) return;
			if (!e.dataTransfer || !e.dataTransfer.types || e.dataTransfer.types.indexOf('Files') === -1) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = 'copy';
			if (!dropMark) {
				dropMark = el('div', { class: 'mmc-dropmark mmc-drop-overlay', text: t('Drop to add files') });
				host.appendChild(dropMark);
			}
		});
		host.addEventListener('dragleave', function (e) {
			if (e.target === host && dropMark) { dropMark.remove(); dropMark = null; }
		});
		host.addEventListener('drop', function (e) {
			if (dropMark) { dropMark.remove(); dropMark = null; }
			if (ctx.readOnly) return;
			var files = (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length)
				? Array.prototype.slice.call(e.dataTransfer.files) : null;
			if (!files) return;
			e.preventDefault();
			var p = toCanvas(e);
			ctx.ingestFiles(files, p.x, p.y);
		});

		/* ---- toolbar (CS-04) ---- */

		var TOOL_DEFS = [
			['pen', 'pen', 'Pen'],
			['highlighter', 'marker', 'Highlighter'],
			['eraser', 'eraser', 'Eraser']
		];
		var INK_COLORS = ['#222222', '#2563eb', '#dc2626', '#059669'];
		var HL_COLORS = ['#facc15', '#f472b6', '#60a5fa', '#34d399'];
		// Human names, not hex — "Color #2563eb" means nothing to a
		// sighted user hovering an (often repainted-blank) swatch.
		function colorName(c) {
			var names = {
				'#222222': t('Black'), '#2563eb': t('Blue'), '#dc2626': t('Red'), '#059669': t('Green'),
				'#facc15': t('Yellow'), '#f472b6': t('Pink'), '#60a5fa': t('Light blue'), '#34d399': t('Mint')
			};
			return names[String(c).toLowerCase()] || c;
		}

		function toolActive(name) { return state.tool === name; }

		function setTool(name, opts) {
			state.tool = name;
			if (state.toolbar) {
				Array.prototype.forEach.call(state.toolbar.querySelectorAll('[data-tool]'), function (b) {
					var on = b.getAttribute('data-tool') === name
						|| (name.indexOf('shape:') === 0 && b.getAttribute('data-tool') === 'shape');
					b.setAttribute('aria-pressed', on ? 'true' : 'false');
					b.classList.toggle('is-active', on);
				});
			}
			updateStyleRow();
			host.setAttribute('data-tool', name);
			if (state.inkCtl) state.inkCtl.setTool(name === 'eraser' ? 'eraser' : (name === 'pen' || name === 'highlighter' ? name : null), styleFor(name));
			if (opts && opts.focusCanvas) host.focus && host.focus();
		}

		function styleFor(tool) {
			if (tool === 'pen') return state.style.pen;
			if (tool === 'highlighter') return state.style.highlighter;
			return state.style.pen;
		}

		function toolBtn(id, iconName, label, onClick, opts) {
			var b = el('button', {
				type: 'button',
				class: 'mmc-btn mmc-btn--tertiary mmc-canvasbar__btn' + ((opts && opts.tool) ? ' mmc-canvasbar__tool' : '') + ((opts && opts.histLabel) ? ' mmc-canvasbar__btn--histlabel' : ''),
				id: id || null,
				title: label, 'aria-label': label
			}, [
				icon(iconName, 'mmc-icon--md'),
				el('span', { class: 'mmc-canvasbar__label', text: label })
			]);
			if (opts && opts.tool) b.setAttribute('data-tool', opts.tool);
			if (opts && opts.pressed !== undefined) b.setAttribute('aria-pressed', opts.pressed ? 'true' : 'false');
			b.addEventListener('click', onClick);
			return b;
		}

		function buildToolbar() {
			var bar = el('div', { class: 'mmc-canvasbar', role: 'toolbar', 'aria-label': t('Canvas tools'), id: 'mmc-ed-tools' });

			var draw = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__group--draw', role: 'group', 'aria-label': t('Draw') });
			var selectBtn = toolBtn('mmc-tool-select', 'cursor', t('Select'), function () { setTool('select'); }, { tool: 'select', pressed: true });
			draw.appendChild(selectBtn);
			draw.appendChild(toolBtn('mmc-tool-text', 'type', t('Text'), function () {
				var spot = freeSpot(live(), canvasW(), null, scrollParent() ? scrollParent().scrollTop : 0);
				ctx.pushUndo();
				ctx.createTextAt(spot.x, spot.y);
			}));
			TOOL_DEFS.forEach(function (d) {
				var b = toolBtn('mmc-tool-' + d[0], d[1], t(d[2]), function () { setTool(toolActive(d[0]) ? 'select' : d[0]); }, { tool: d[0], pressed: false });
				if (d[0] === 'highlighter') b.classList.add('mmc-canvasbar__btn--hl');
				draw.appendChild(b);
			});
			bar.appendChild(draw);

			var insert = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__group--insert', role: 'group', 'aria-label': t('Insert') });
			var insertBtn = toolBtn('mmc-insert-btn', 'plus', t('Insert'), function () {
				ctx.menuFor(insertBtn, insertItems(insertBtn));
			});
			insertBtn.setAttribute('aria-haspopup', 'menu');
			insert.appendChild(insertBtn);
			bar.appendChild(insert);

			// WB-06: frame the current multi-selection (enabled by selection).
			var frameGrp = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__group--frame', role: 'group', 'aria-label': t('Frame') });
			var frameBtn = toolBtn('mmc-frame-btn', 'square', t('New frame'), function () { createFrameFromSelection(); });
			frameBtn.disabled = true;
			state.frameBtn = frameBtn;
			frameGrp.appendChild(frameBtn);
			bar.appendChild(frameGrp);

			state.styleRow = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__style', role: 'group', 'aria-label': t('Color and width'), hidden: true });
			bar.appendChild(state.styleRow);

			var pageGrp = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__group--page', role: 'group', 'aria-label': t('Page') });
			var pageBtn = toolBtn('mmc-page-menu-btn', 'layout-grid', t('Page'), function () {
				ctx.menuFor(pageBtn, pageItems());
			});
			pageBtn.setAttribute('aria-haspopup', 'menu');
			pageGrp.appendChild(pageBtn);
			bar.appendChild(pageGrp);

			var hist = el('div', { class: 'mmc-canvasbar__group mmc-canvasbar__group--hist', role: 'group', 'aria-label': t('Edit history') });
			var undoBtn = el('button', {
				type: 'button', class: 'mmc-btn mmc-btn--secondary mmc-canvasbar__btn mmc-ed__tool mmc-canvasbar__btn--histlabel',
				id: 'mmc-undo-btn', title: 'Ctrl+Z', 'aria-label': t('Undo'), disabled: 'disabled'
			}, [icon('undo', 'mmc-icon--sm'), el('span', { class: 'mmc-canvasbar__label', text: t('Undo') })]);
			var redoBtn = el('button', {
				type: 'button', class: 'mmc-btn mmc-btn--secondary mmc-canvasbar__btn mmc-ed__tool mmc-canvasbar__btn--histlabel',
				id: 'mmc-redo-btn', title: 'Ctrl+Shift+Z', 'aria-label': t('Redo'), disabled: 'disabled'
			}, [icon('redo', 'mmc-icon--sm'), el('span', { class: 'mmc-canvasbar__label', text: t('Redo') })]);
			hist.appendChild(undoBtn);
			hist.appendChild(redoBtn);
			bar.appendChild(hist);

			// CS-04: <768px the bar collapses to [Text][Pen][Eraser][Tools] —
			// everything else moves into the action sheet (CSS hides the
			// rest; this button is display:none on desktop).
			var moreBtn = toolBtn('mmc-canvas-more-btn', 'more-horizontal', t('Tools'), function () {
				actionSheet(t('Canvas actions'), moreItems());
			});
			moreBtn.setAttribute('aria-haspopup', 'dialog');
			moreBtn.classList.add('mmc-canvasbar__more');
			bar.appendChild(moreBtn);

			// CS-04 / DS §12: one teacher — a single dismissible hint line
			// under the toolbar, remembered per device.
			var teachSeen = true;
			try { teachSeen = localStorage.getItem('mmc-canvas-teach') === '1'; } catch (e) {}
			if (!ctx.readOnly && !teachSeen) {
				var hint = el('div', { class: 'mmc-canvasbar__teach', id: 'mmc-canvas-teach' });
				hint.appendChild(el('span', {
					class: 'mmc-canvasbar__teach-txt',
					text: t('Click any empty spot to write. Pick a pen to draw. Click something to select it — then drag to move, drag a square to resize, drag the dot to connect.')
				}));
				var hx = el('button', {
					type: 'button', class: 'mmc-canvasbar__teach-x',
					'aria-label': t('Dismiss'), text: '×'
				});
				hx.addEventListener('click', function () {
					hint.remove();
					try { localStorage.setItem('mmc-canvas-teach', '1'); } catch (e) {}
				});
				hint.appendChild(hx);
				bar.appendChild(hint);
			}

			state.toolbar = bar;
			return bar;
		}


		// Everything the mobile <768 bar folds behind Tools (PU-08 sheet).
		function moreItems() {
			// PU-11 residual (Note 14, fixed 2026-12-11): this group holds the
			// pen tools — labelling it "Draw" repeated the shape group's
			// heading further down the sheet. It is the Tools group (the
			// sheet's own button already says so).
			var items = [{ group: t('Tools') }];
			items.push({ icon: 'marker', label: t('Highlighter'), checked: state.tool === 'highlighter', onClick: function () { setTool('highlighter'); } });
			items.push({ icon: 'pen', label: t('Pen'), checked: state.tool === 'pen', onClick: function () { setTool('pen'); } });
			items.push({ icon: 'eraser', label: t('Eraser'), checked: state.tool === 'eraser', onClick: function () { setTool('eraser'); } });
			// insertItems() carries its own Insert/Draw/Link-to groups.
			insertItems().forEach(function (i) { items.push(i); });
			items.push({
				icon: 'square', label: t('New frame'),
				disabled: !selectionUuids().length,
				disabledReason: t('Select an object first.'),
				onClick: function () { createFrameFromSelection(); }
			});
			items.push({ group: t('Page') });
			pageItems().forEach(function (i) { items.push(i); });
			items.push({ group: t('History') });
			items.push({ icon: 'undo', label: t('Undo'), onClick: function () {
				var b = document.getElementById('mmc-undo-btn'); if (b && !b.disabled) b.click();
			} });
			items.push({ icon: 'redo', label: t('Redo'), onClick: function () {
				var b = document.getElementById('mmc-redo-btn'); if (b && !b.disabled) b.click();
			} });
			return items;
		}

		// Action-sheet dialog (CS-04 mobile bar): a real <dialog> on the
		// shared mmc-dialog chrome — bottom-anchored via .mmc-sheet.
		function actionSheet(title, items) {
			var dlg = el('dialog', { class: 'mmc-dialog mmc-sheet' });
			var tid = 'mmc-sheet-title-' + (++sheetSeq);
			dlg.setAttribute('aria-labelledby', tid);
			var head = el('div', { class: 'mmc-dialog__head' }, [
				el('h2', { class: 'mmc-dialog__title', id: tid, text: title }),
				el('button', { type: 'button', class: 'mmc-dialog__close', 'aria-label': t('Close'), text: '×' })
			]);
			var body = el('div', { class: 'mmc-dialog__body mmc-sheet__body' });
			var dangerItems = [];
			items.forEach(function (it) {
				if (!it) return;
				if (it.group) { body.appendChild(el('h3', { class: 'mmc-sheet__group', text: it.group })); return; }
				if (it.separator || (it.disabled && !it.onClick && !it.label)) { body.appendChild(el('hr', { class: 'mmc-sheet__sep', role: 'separator' })); return; }
				if (it.danger) { dangerItems.push(it); return; }
				body.appendChild(sheetItem(it, dlg));
			});
			if (dangerItems.length) {
				body.appendChild(el('hr', { class: 'mmc-sheet__sep', role: 'separator' }));
				dangerItems.forEach(function (it) { body.appendChild(sheetItem(it, dlg)); });
			}
			function sheetItem(it, dlg2) {
				var kids = [];
				if (it.checked) kids.push(icon('check', 'mmc-icon--sm'));
				else if (it.icon) kids.push(icon(it.icon, 'mmc-icon--sm'));
				kids.push(el('span', { class: 'mmc-menu-pop__label', text: it.label || '' }));
				if (it.hint) kids.push(el('span', { class: 'mmc-menu-pop__hint', text: it.hint }));
				var b = el('button', {
					type: 'button',
					class: 'mmc-sheet__item' + (it.danger ? ' mmc-sheet__item--danger' : '')
				}, kids);
				if (it.checked) b.setAttribute('aria-pressed', 'true');
				if (it.disabled) { b.setAttribute('aria-disabled', 'true'); if (it.disabledReason) b.title = it.disabledReason; }
				else b.addEventListener('click', function () { dlg2.close(); it.onClick(); });
				return b;
			}
			dlg.appendChild(head); dlg.appendChild(body);
			document.body.appendChild(dlg);
			head.querySelector('.mmc-dialog__close').addEventListener('click', function () { dlg.close(); });
			dlg.addEventListener('click', function (e) { if (e.target === dlg) dlg.close(); });
			// NC notification handlers can preventDefault the global Escape
			// keydown, suppressing the native dialog cancel — arm it ourselves
			// (same workaround as agent-access.js / app.js dialogs).
			dlg.addEventListener('keydown', function (e) {
				if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dlg.close(); }
			});
			dlg.addEventListener('close', function () { dlg.remove(); });
			dlg.showModal();
			var first = body.querySelector('button');
			if (first) first.focus();
		}
		var sheetSeq = 0;


		function insertItems(anchor) {
			var items = [{ group: t('Insert') }];
			[
				['checklist', t('Checklist'), 'check', function () { ctx.insertChecklistAt(spotNow({ w: 420, h: 80 })); }],
				['table', t('Table'), 'table', function () { ctx.insertTableAt(spotNow({ w: 560, h: 160 })); }],
				['image', t('Image'), 'image', function () { ctx.insertEmbedAt('image', spotNow()); }],
				['file', t('File'), 'file', function () { ctx.insertEmbedAt('file', spotNow()); }],
				['audio', t('Audio'), 'audio', function () { ctx.insertEmbedAt('audio', spotNow()); }]
			].forEach(function (it) {
				items.push({ icon: it[2], label: it[1], onClick: it[3] });
			});
			// PU-12a: From Files… (same cake: copy semantics via server).
			items.push({ icon: 'inbox', label: t('From Files…'), onClick: function () {
				if (ctx.insertFromFiles) ctx.insertFromFiles(spotNow());
			} });
			items.push({ group: t('Draw') });
			[
				['line', t('Line'), 'minus'], ['arrow', t('Arrow'), 'arrow-right'], ['rectangle', t('Rectangle'), 'square'], ['ellipse', t('Ellipse'), 'circle']
			].forEach(function (sh) {
				// The Arrow tool's obvious job (owner report: "adding arrows
				// is very weird"): drag FROM one object TO another and it
				// connects them; drag on empty canvas still draws a plain
				// arrow. Say so right on the menu item.
				items.push({ icon: sh[2], label: sh[1], checked: state.tool === 'shape:' + sh[0],
					hint: sh[0] === 'arrow' ? t('Drag between two objects to connect them') : null,
					onClick: function () { setTool('shape:' + sh[0]); ctx.announce(t('Shape tool — drag on the page to draw a %s.').replace('%s', sh[1])); } });
			});
			// PU-12d Link to… group (Calendar/Task/Deck MUST; family NICE).
			items.push({ group: t('Link to') });
			items.push({ icon: 'link', label: t('Page link'), onClick: function () { ctx.openWikilink(); } });
			var sibs = (window.MMC && MMC.boot && MMC.boot.features && MMC.boot.features.siblings) || {};
			[
				['calendar-event', t('Calendar event'), 'calendar', 'calendar'],
				['tasks-task', t('Task'), 'check', 'tasks'],
				['deck-card', t('Deck card'), 'cards', 'deck'],
				['ticketcheck-ticket', t('TicketCheck ticket'), 'file-text', 'ticketcheck'],
				['customercheck-company', t('CustomerCheck company'), 'users', 'customercheck'],
				['customercheck-contact', t('CustomerCheck contact'), 'users', 'customercheck'],
				['projectcheck-project', t('ProjectCheck project'), 'clipboard-list', 'projectcheck']
			].forEach(function (lk) {
				var present = sibs[lk[3]] === true;
				if (present) {
					items.push({ icon: lk[2], label: lk[1], onClick: function () { if (ctx.openRefcard) ctx.openRefcard(lk[0], lk[1]); } });
				} else {
					items.push({ icon: lk[2], label: lk[1], disabled: true, disabledReason: t('%s is not available').replace('%s', lk[1]) });
				}
			});
			return items;
		}

		function spotNow(size) {
			var p = (state.pointer.x !== null) ? state.pointer : null;
			return freeSpot(live(), canvasW(), p, scrollParent() ? scrollParent().scrollTop : 0, size);
		}

		function pageItems() {
			var cur = ctx.canvasBg();
			var items = ['blank', 'ruled', 'grid'].map(function (bg) {
				return {
					label: t(bg === 'blank' ? 'Blank' : bg === 'ruled' ? 'Ruled' : 'Grid'),
					checked: cur === bg,
					onClick: function () { ctx.setCanvasBg(bg); applyBackground(); }
				};
			});
			// CS-04: page-level actions (start page, delete) supplied by the
			// workspace — the canvas never owns the route lifecycle.
			var extra = ctx.pageMenuExtra || [];
			if (extra.length) {
				items.push({ separator: true });
				extra.forEach(function (it) { items.push(it); });
			}
			return items;
		}

		function applyBackground() {
			var bg = ctx.canvasBg() || 'blank';
			host.classList.toggle('mmc-ed__canvas--ruled', bg === 'ruled');
			host.classList.toggle('mmc-ed__canvas--grid', bg === 'grid');
		}

		function updateStyleRow() {
			var row = state.styleRow;
			if (!row) return;
			var selObj = state.selected ? objOf(state.selected) : null;
			var showInk = state.tool === 'pen' || state.tool === 'highlighter';
			var shapeToolKind = state.tool.indexOf('shape:') === 0 ? state.tool.slice(6) : null;
			var isShapeSel = !!selObj && selObj.type === 'shape';
			var isConnSel = !!selObj && selObj.type === 'connector';
			var showShape = !!shapeToolKind || isShapeSel;
			// Fill applies to closed kinds only (rectangle/ellipse) —
			// whether armed as a tool or already drawn and selected.
			// A selected line/arrow/connector never grows a fill group.
			var selKind = isShapeSel ? (effData(selObj).shapeKind || 'rectangle') : null;
			var showFill = isShapeSel ? (selKind === 'rectangle' || selKind === 'ellipse')
				: (!!shapeToolKind && (shapeToolKind === 'rectangle' || shapeToolKind === 'ellipse'));
			row.innerHTML = '';
			if (!showInk && !showShape && !isConnSel) { row.hidden = true; return; }
			row.hidden = false;
			var colors = showInk
				? (state.tool === 'highlighter' ? HL_COLORS : INK_COLORS)
				: INK_COLORS;
			var style = showInk ? styleFor(state.tool) : state.style.shape;
			var colorKey = showInk ? 'color' : 'strokeColor';
			var wKey = showInk ? 'width' : 'strokeWidth';
			// Effective values: a selected shape/connector shows ITS OWN
			// colours (not the next-shape defaults). Picking a swatch
			// sets both the defaults and the selection — one obvious
			// result, no "why didn't that apply" gap.
			var sd = selObj ? effData(selObj) : {};
			var effColor = !showInk && isShapeSel ? (sd.strokeColor || style.strokeColor)
				: !showInk && isConnSel ? (sd.color || style.strokeColor) : style[colorKey];
			var effWidth = !showInk && isShapeSel ? (sd.strokeWidth || style.strokeWidth)
				: !showInk && isConnSel ? (sd.width || style.strokeWidth) : style[wKey];
			var effFill = isShapeSel ? (sd.fillColor || null) : style.fillColor;
			var paint = function (key, val) {
				// Sync the tool defaults FROM the selected object first,
				// so picking only a fill never resets its stroke (or
				// vice versa) to whatever the next-shape default was.
				if (!showInk && (isShapeSel || isConnSel)) {
					var esd = effData(selObj);
					if (isShapeSel) {
						style.strokeColor = esd.strokeColor || style.strokeColor;
						style.strokeWidth = esd.strokeWidth || style.strokeWidth;
						style.fillColor = ('fillColor' in esd) ? esd.fillColor : style.fillColor;
					} else {
						style.strokeColor = esd.color || style.strokeColor;
						style.strokeWidth = esd.width || style.strokeWidth;
					}
				}
				style[key] = val;
				if (showInk) {
					if (state.inkCtl) state.inkCtl.setTool(state.tool, styleFor(state.tool));
				} else if (isShapeSel) applyShapeStyle(state.selected);
				else if (isConnSel) applyConnectorStyle(state.selected);
				updateStyleRow();
			};
			row.appendChild(el('span', { class: 'mmc-canvasbar__style-label', text: t('Color') }));
			colors.forEach(function (c) {
				var cName = colorName(c);
				var sw = el('button', {
					type: 'button',
					class: 'mmc-swatch' + (effColor === c ? ' is-sel' : ''),
					'aria-label': t('Color %s').replace('%s', cName),
					title: cName,
					'aria-pressed': effColor === c ? 'true' : 'false'
				});
				sw.style.setProperty('--mmc-swatch', c);
				sw.addEventListener('click', function () { paint(colorKey, c); });
				row.appendChild(sw);
			});
			if (showFill) {
				row.appendChild(el('span', { class: 'mmc-canvasbar__style-label', text: t('Fill') }));
				colors.forEach(function (c) {
					var cName = colorName(c);
					var fw = el('button', {
						type: 'button',
						class: 'mmc-swatch' + (effFill === c ? ' is-sel' : ''),
						'aria-label': t('Fill %s').replace('%s', cName),
						title: cName,
						'aria-pressed': effFill === c ? 'true' : 'false'
					});
					fw.style.setProperty('--mmc-swatch', c);
					fw.addEventListener('click', function () { paint('fillColor', c); });
					row.appendChild(fw);
				});
				var noneBtn = el('button', {
					type: 'button',
					class: 'mmc-swatch mmc-swatch--w' + (effFill === null ? ' is-sel' : ''),
					'aria-label': t('Fill none'),
					'aria-pressed': effFill === null ? 'true' : 'false'
				}, [el('span', { text: t('None') })]);
				noneBtn.addEventListener('click', function () { paint('fillColor', null); });
				row.appendChild(noneBtn);
			}
			row.appendChild(el('span', { class: 'mmc-canvasbar__style-label', text: t('Width') }));
			var widths = showInk ? (state.tool === 'highlighter' ? [12, 18] : [2, 4]) : [2, 4];
			widths.forEach(function (w) {
				var bar = el('span', { class: 'mmc-widthbar', 'aria-hidden': 'true' });
				bar.style.height = w + 'px';
				var wb = el('button', {
					type: 'button',
					class: 'mmc-swatch mmc-swatch--w' + (effWidth === w ? ' is-sel' : ''),
					'aria-label': t('Width %s px').replace('%s', String(w)),
					'aria-pressed': effWidth === w ? 'true' : 'false'
				}, [bar]);
				wb.addEventListener('click', function () { paint(wKey, w); });
				row.appendChild(wb);
			});
		}

		function applyShapeStyle(frame) {
			var obj = objOf(frame);
			if (!obj || obj.type !== 'shape') return;
			ctx.pushUndo();
			var view = stageStyleData(obj, function (d) {
				d.strokeColor = state.style.shape.strokeColor;
				d.strokeWidth = state.style.shape.strokeWidth;
				d.fillColor = state.style.shape.fillColor;
			});
			renderObject(view);
			ctx.markDirty();
		}

		function applyConnectorStyle(frame) {
			var obj = objOf(frame);
			if (!obj || obj.type !== 'connector') return;
			ctx.pushUndo();
			var view = stageStyleData(obj, function (d) {
				d.color = state.style.shape.strokeColor;
				d.width = state.style.shape.strokeWidth;
			});
			renderObject(view);
			ctx.markDirty();
		}

		/* ---- shape draw (delegates to MMCShapes) ---- */

		host.addEventListener('pointerdown', function (e) {
			if (ctx.readOnly || e.button !== 0) return;
			if (state.tool.indexOf('shape:') !== 0) return;
			// Drags may start ANYWHERE on the canvas — over text rows and
			// frames included (the old bare-host-only check made most
			// drags silently no-op, since block rows cover the surface).
			// Only real controls keep their own pointer behaviour.
			var tgt = e.target;
			if (tgt && tgt.closest && tgt.closest('button, a, input, textarea, select, audio, video, .mmc-obj__grip, .mmc-obj__rz, .mmc-obj__conn')) return;
			e.preventDefault();
			var kind = state.tool.slice(6);
			var p = toCanvas(e);
			// Arrow tool doubles as the connect tool (the one obvious
			// meaning of "add an arrow"): a drag STARTING on an object
			// connects it to the object released on; a drag on empty
			// canvas draws a floating arrow shape, as before. Clicking
			// an object arms the connection (click target to finish).
			var hitObjAt = function (ev) {
				var under = document.elementFromPoint(ev.clientX, ev.clientY);
				var tf = under && under.closest ? under.closest('.mmc-obj') : null;
				var tid2 = tf && tf.getAttribute('data-obj');
				return tid2 ? byUuid(live(), tid2) : null;
			};
			var srcObj = null;
			if (kind === 'arrow') {
				var hit0 = hitObjAt(e);
				if (hit0 && hit0.type !== 'connector' && hit0.type !== 'ink') srcObj = hit0;
			}
			var preview = null, pline2 = null;
			if (srcObj) {
				preview = el('div', { class: 'mmc-conn-preview' });
				var psvg = el('svg', { class: 'mmc-conn-preview__svg', 'aria-hidden': 'true', focusable: 'false' });
				pline2 = el('line', { stroke: state.style.shape.strokeColor, 'stroke-width': '2', 'stroke-dasharray': '5 4' });
				psvg.appendChild(pline2);
				preview.appendChild(psvg);
				host.appendChild(preview);
			} else {
				preview = el('div', { class: 'mmc-shape-preview' });
				preview.style.left = p.x + 'px';
				preview.style.top = p.y + 'px';
				host.appendChild(preview);
			}
			var sp = scrollParent();
			var move = function (ev) {
				var q = toCanvas(ev);
				if (srcObj) {
					var anc = anchorPoint(srcObj, dominantAnchor(srcObj, { x: q.x, y: q.y, w: 0, h: 0 }));
					var svgEl2 = preview.querySelector('svg');
					svgEl2.setAttribute('viewBox', '0 0 ' + Math.max(1, host.clientWidth || 1) + ' ' + Math.max(1, host.clientHeight || 1));
					pline2.setAttribute('x1', String(anc.x)); pline2.setAttribute('y1', String(anc.y));
					pline2.setAttribute('x2', String(q.x)); pline2.setAttribute('y2', String(q.y));
				} else {
					preview.style.left = Math.min(p.x, q.x) + 'px';
					preview.style.top = Math.min(p.y, q.y) + 'px';
					preview.style.width = Math.abs(q.x - p.x) + 'px';
					preview.style.height = Math.abs(q.y - p.y) + 'px';
				}
				edgeScroll(ev, sp);
			};
			var up = function (ev) {
				document.removeEventListener('pointermove', move);
				document.removeEventListener('pointerup', up);
				preview.remove();
				var q = toCanvas(ev);
				var dx = q.x - p.x, dy = q.y - p.y;
				var travelled = Math.abs(dx) >= DRAG_THRESHOLD || Math.abs(dy) >= DRAG_THRESHOLD;
				if (srcObj && !travelled) {
					state.connectFrom = srcObj.uuid;
					ctx.announce(t('Choose the other object to connect.'));
					setTool('select');
					return;
				}
				if (srcObj && travelled) {
					var tgtObj = hitObjAt(ev);
					if (tgtObj && tgtObj.uuid !== srcObj.uuid) {
						select(host.querySelector('.mmc-obj[data-obj="' + tgtObj.uuid + '"]'));
						finishConnect(srcObj, tgtObj);
						setTool('select');
						return;
					}
					if (tgtObj && tgtObj.uuid === srcObj.uuid) {
						ctx.announce(t('Choose a different object to connect.'));
						setTool('select');
						return;
					}
					// Released on empty canvas: fall through and draw
					// the floating arrow the drag describes.
				}
				if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) {
					// A plain click (no drag) inserts a default-size shape
					// at the click point instead of silently discarding
					// the gesture — one click, visible result.
					dx = 180;
					dy = (kind === 'line' || kind === 'arrow') ? 0 : 120;
				}
				ctx.pushUndo();
				var obj = window.MMCShapes.makeObject(kind, p.x, p.y, dx, dy, state.style.shape, ctx);
				var frame = ctx.insertObjectAt(obj);
				if (frame) select(frame);
				ctx.announce(t('Shape added. Drag its handles to resize.'));
				setTool('select');
			};
			document.addEventListener('pointermove', move);
			document.addEventListener('pointerup', up);
		});

		/* ---- ink overlay (delegates to MMCInk) ---- */

		if (window.MMCInk && !ctx.readOnly) {
			state.inkCtl = window.MMCInk.attachOverlay(host, {
				ed: ctx.ed,
				t: t, el: el, toast: ctx.toast, uid: ctx.uid,
				objects: objects, canvasW: canvasW,
				pushUndo: ctx.pushUndo, markDirty: ctx.markDirty, announce: ctx.announce,
				renderObject: renderObject, journalAdd: ctx.journalAdd, journalDelete: ctx.journalDelete,
				ensureInkObject: ctx.ensureInkObject
			});
		}

		/* ---- escape: back to select tool ---- */
		// Named so destroy() can detach it — a route change must not leave a
		// document-level listener alive on a dead canvas.
		var escTool = function (e) {
			if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
				state.connectFrom = null;
				if (state.tool !== 'select') setTool('select');
			}
		};
		document.addEventListener('keydown', escTool);

		/* ---- migration (CS-07) ---- */

		function migrateIfNeeded() {
			if (state.migrated || ctx.readOnly) return;
			var objs = live();
			if (!isDegenerateLayout(objs)) return;
			state.migrated = true;
			if (ctx.setStatus) ctx.setStatus(t('Arranging your page…'));
			var frames = {};
			objs.forEach(function (o) {
				var f = host.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]');
				if (f) frames[o.uuid] = f;
			});
			try {
				flowLayout(objs, canvasW(), function (o) {
					var f = frames[o.uuid];
					return f ? Math.max(f.offsetHeight, MIN_OBJ_H) : (o.h || MIN_OBJ_H);
				});
				objs.forEach(function (o) { if (frames[o.uuid]) applyGeometry(frames[o.uuid], o); });
				render();
				fitHeight();
				ctx.markDirty();
				var seen = true;
				try { seen = !!localStorage.getItem('mmc-canvas-migrated'); } catch (e) {}
				if (!seen) {
					ctx.toast('info', t('This page is now a canvas — drag any object to move it.'));
					try { localStorage.setItem('mmc-canvas-migrated', '1'); } catch (e) {}
				}
			} catch (err) {
				canvasError('migrate', err && err.message);
			}
		}

		/* ---- public ---- */

		render();
		applyBackground();

		// Display-clamped frames depend on host width: mount may run before
		// layout (clientWidth 0 -> fallback), and desktop<->mobile resizes
		// change canvasW. Re-apply geometry on width changes only.
		var ro = null, lastW = host.clientWidth;
		if (typeof ResizeObserver === 'function') {
			ro = new ResizeObserver(function () {
				var w = host.clientWidth;
				if (!w || w === lastW) return;
				lastW = w;
				live().forEach(function (o) {
					var f = host.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]');
					if (f) applyGeometry(f, o);
				});
			});
			ro.observe(host);
		}

		return {
			render: render,
			renderObject: renderObject,
			toolbar: buildToolbar(),
			setTool: setTool,
			migrateIfNeeded: migrateIfNeeded,
			fitHeight: fitHeight,
			deselect: deselect,
			applyBackground: applyBackground,
			spot: spotNow,
			syncOutline: syncOutline,
			isDegenerateLayout: isDegenerateLayout,
			getSelection: selectionUuids,
			createFrameFromSelection: createFrameFromSelection,
			armConnect: function (uuid) {
				state.connectFrom = uuid;
				ctx.announce(t('Choose the other object to connect.'));
			},
			disarmConnect: function () { state.connectFrom = null; },
			destroy: function () {
				document.removeEventListener('keydown', escTool);
				if (ro) ro.disconnect();
				if (state.inkCtl && state.inkCtl.destroy) state.inkCtl.destroy();
				host.innerHTML = '';
			}
		};
	}

	window.MMCCanvas = {
		mount: mount,
		sortForReading: sortForReading,
		maxZ: maxZ,
		isDegenerateLayout: isDegenerateLayout,
		flowLayout: flowLayout,
		clampToCanvas: clampToCanvas,
		freeSpot: freeSpot,
		frameLabel: frameLabel,
		canvasError: canvasError,
		anchorPoint: anchorPoint,
		dominantAnchor: dominantAnchor,
		oppositeAnchor: oppositeAnchor,
		connectorGeometry: connectorGeometry,
		connectorSvg: connectorSvg,
		frameMembers: frameMembers,
		frameMoveSet: frameMoveSet,
		appliedGroupDelta: appliedGroupDelta,
		innermostFrame: innermostFrame,
		marqueeHits: marqueeHits
	};
})();
