/**
 * MemoCheck editor — ink layer (CS-05).
 *
 * window.MMCInk:
 *   - svgFor(obj): renders an ink object's strokes as SVG (pen =
 *     variable-width offset polygon; highlighter = translucent round-cap
 *     polyline with multiply blend)
 *   - attachOverlay(canvasEl, ctx): pointer capture overlay for pen /
 *     highlighter / eraser tools. Strokes are journaled for
 *     ink_stroke_add / ink_stroke_delete ops via ctx.journal*.
 *   - pure helpers exported for unit tests: strokeOutline, hitStroke,
 *     pointsFromEvent.
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el;

	var SVG_NS = 'http://www.w3.org/2000/svg';
	var ERASE_TOL = 8;

	/* ------------------------- pure helpers ------------------------- */

	// Variable-width outline for a pen stroke: perpendicular offsets at each
	// sample scaled by pressure; returns a closed 'M...L...Z' path.
	function strokeOutline(points, width) {
		if (!points || !points.length) return '';
		if (points.length === 1) {
			var p = points[0], r = Math.max(0.5, (p[2] || 0.5) * width / 2);
			return 'M ' + (p[0] - r) + ' ' + p[1]
				+ ' a ' + r + ' ' + r + ' 0 1 0 ' + (2 * r) + ' 0'
				+ ' a ' + r + ' ' + r + ' 0 1 0 ' + (-2 * r) + ' 0 Z';
		}
		var left = [], right = [];
		for (var i = 0; i < points.length; i++) {
			var p0 = points[Math.max(0, i - 1)], p1 = points[i], p2 = points[Math.min(points.length - 1, i + 1)];
			var dx = p2[0] - p0[0], dy = p2[1] - p0[1];
			var len = Math.sqrt(dx * dx + dy * dy) || 1;
			var nx = -dy / len, ny = dx / len;
			var w = Math.max(0.4, (p1[2] || 0.5) * width / 2);
			left.push([p1[0] + nx * w, p1[1] + ny * w]);
			right.push([p1[0] - nx * w, p1[1] - ny * w]);
		}
		var d = 'M ' + left[0][0] + ' ' + left[0][1];
		for (var i = 1; i < left.length; i++) {
			var mx = (left[i - 1][0] + left[i][0]) / 2, my = (left[i - 1][1] + left[i][1]) / 2;
			d += ' Q ' + left[i - 1][0] + ' ' + left[i - 1][1] + ' ' + mx + ' ' + my;
		}
		d += ' L ' + left[left.length - 1][0] + ' ' + left[left.length - 1][1];
		for (var j = right.length - 1; j >= 0; j--) {
			d += ' L ' + right[j][0] + ' ' + right[j][1];
		}
		return d + ' Z';
	}

	// Point-to-segment distance.
	function segDist(px, py, ax, ay, bx, by) {
		var dx = bx - ax, dy = by - ay;
		var l2 = dx * dx + dy * dy;
		var tt = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
		var cx = ax + tt * dx, cy = ay + tt * dy;
		return Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
	}

	// Does an eraser path point hit a stroke? tolerance = width/2 + ERASE_TOL.
	function hitStroke(px, py, stroke) {
		var pts = (stroke && stroke.points) || [];
		var tol = Math.max(ERASE_TOL, (stroke.width || 4) / 2);
		if (pts.length === 1) return segDist(px, py, pts[0][0], pts[0][1], pts[0][0], pts[0][1]) <= tol;
		for (var i = 1; i < pts.length; i++) {
			if (segDist(px, py, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol) return true;
		}
		return false;
	}

	function pointsFromEvent(e, origin, startTs) {
		var r = origin.getBoundingClientRect();
		var events = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
		var out = [];
		for (var i = 0; i < events.length; i++) {
			var ev = events[i];
			out.push([
				ev.clientX - r.left,
				ev.clientY - r.top,
				(typeof ev.pressure === 'number' && ev.pressure > 0) ? ev.pressure : 0.5,
				ev.tiltX || 0,
				ev.tiltY || 0,
				Math.max(0, (ev.timeStamp || 0) - startTs)
			]);
		}
		return out;
	}

	/* ----------------------------- rendering ----------------------------- */

	function svgFor(obj) {
		var svg = document.createElementNS(SVG_NS, 'svg');
		svg.setAttribute('class', 'mmc-ink');
		svg.setAttribute('width', '100%');
		svg.setAttribute('height', '100%');
		svg.setAttribute('aria-hidden', 'true');
		((obj.data && obj.data.strokes) || []).forEach(function (s) {
			if (s.tool === 'highlighter') {
				var pl = document.createElementNS(SVG_NS, 'path');
				pl.setAttribute('d', 'M ' + s.points.map(function (p) { return p[0] + ' ' + p[1]; }).join(' L '));
				pl.setAttribute('fill', 'none');
				pl.setAttribute('stroke', s.color);
				pl.setAttribute('stroke-width', s.width);
				pl.setAttribute('stroke-linecap', 'round');
				pl.setAttribute('stroke-linejoin', 'round');
				pl.setAttribute('opacity', String(s.opacity != null ? s.opacity : 0.4));
				pl.setAttribute('class', 'mmc-ink__hl');
				pl.setAttribute('data-stroke', s.strokeId);
				svg.appendChild(pl);
			} else {
				var path = document.createElementNS(SVG_NS, 'path');
				path.setAttribute('d', strokeOutline(s.points, s.width));
				path.setAttribute('fill', s.color);
				path.setAttribute('opacity', String(s.opacity != null ? s.opacity : 1));
				path.setAttribute('data-stroke', s.strokeId);
				svg.appendChild(path);
			}
		});
		return svg;
	}

	/* --------------------------- capture overlay --------------------------- */

	function attachOverlay(canvasEl, ctx) {
		var tool = null, style = { color: '#222222', width: 3 };
		var overlay = el('canvas', { class: 'mmc-inkpad', 'aria-hidden': 'true' });
		var g = null;
		try { g = overlay.getContext ? overlay.getContext('2d') : null; } catch (e) { g = null; }
		var drawing = false, points = [], startTs = 0, strokeId = null;
		var eraseHits = {};
		var penActiveUntil = 0;

		function sizeOverlay() {
			if (!g) return;
			var dpr = window.devicePixelRatio || 1;
			overlay.width = Math.max(1, Math.round(canvasEl.clientWidth * dpr));
			overlay.height = Math.max(1, Math.round(canvasEl.clientHeight * dpr));
			overlay.style.width = canvasEl.clientWidth + 'px';
			overlay.style.height = canvasEl.clientHeight + 'px';
			overlay.style.top = '0px';
			overlay.style.left = '0px';
			g.setTransform(dpr, 0, 0, dpr, 0, 0);
		}

		function inkObject() {
			return ctx.ensureInkObject();
		}

		function redrawLive() {
			if (!g) return;
			g.clearRect(0, 0, overlay.width, overlay.height);
			if (!points.length) return;
			g.beginPath();
			g.moveTo(points[0][0], points[0][1]);
			for (var i = 1; i < points.length; i++) g.lineTo(points[i][0], points[i][1]);
			if (tool === 'highlighter') {
				g.globalAlpha = 0.4;
				g.lineCap = 'round'; g.lineJoin = 'round';
				g.strokeStyle = style.color;
				g.lineWidth = style.width;
			} else {
				g.globalAlpha = 1;
				g.lineCap = 'round'; g.lineJoin = 'round';
				g.strokeStyle = style.color;
				g.lineWidth = style.width;
			}
			g.stroke();
			g.globalAlpha = 1;
		}

		overlay.addEventListener('pointerdown', function (e) {
			if (!tool || e.button !== 0) return;
			if (e.pointerType !== 'pen' && Date.now() < penActiveUntil) return; // palm rejection
			e.preventDefault();
			// Synthetic/scripted pointers have no active pointer to capture —
			// capture is an optimization, never a gate for stroke recording.
			try { overlay.setPointerCapture(e.pointerId); } catch (err) {}
			if (tool === 'eraser') {
				drawing = true;
				eraseHits = {};
				eraseAt(e);
				return;
			}
			if (e.pointerType === 'pen') penActiveUntil = Date.now() + 500;
			drawing = true;
			points = [];
			strokeId = 's' + ctx.uid().replace(/-/g, '').slice(0, 16);
			startTs = e.timeStamp || Date.now();
			points = points.concat(pointsFromEvent(e, canvasEl, startTs));
			redrawLive();
		});

		overlay.addEventListener('pointermove', function (e) {
			if (!drawing) return;
			e.preventDefault();
			if (tool === 'eraser') { eraseAt(e); return; }
			var before = points.length;
			points = points.concat(pointsFromEvent(e, canvasEl, startTs));
			if (points.length !== before) {
				var self = this;
				if (!self._raf) {
					self._raf = requestAnimationFrame(function () { self._raf = null; redrawLive(); });
				}
			}
		});

		overlay.addEventListener('pointerup', function (e) {
			if (!drawing) return;
			drawing = false;
			if (g) g.clearRect(0, 0, overlay.width, overlay.height);
			if (tool === 'eraser') { commitErase(); return; }
			if (!points.length) return;
			ctx.pushUndo();
			var obj = inkObject();
			var stroke = {
				strokeId: strokeId,
				tool: tool === 'highlighter' ? 'highlighter' : 'pen',
				color: style.color,
				width: style.width,
				opacity: tool === 'highlighter' ? 0.4 : 1,
				points: points.map(function (p) {
					return [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10,
						Math.round(p[2] * 100) / 100, p[3], p[4], Math.round(p[5])];
				})
			};
			obj.data.strokes = (obj.data.strokes || []).concat([stroke]);
			ctx.journalAdd(obj.uuid, stroke);
			ctx.renderObject(obj);
			ctx.markDirty();
			points = [];
		});

		overlay.addEventListener('pointercancel', function () {
			drawing = false;
			points = [];
			eraseHits = {};
			if (g) g.clearRect(0, 0, overlay.width, overlay.height);
		});

		function eraseAt(e) {
			var r = canvasEl.getBoundingClientRect();
			var events = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
			for (var i = 0; i < events.length; i++) {
				var px = events[i].clientX - r.left, py = events[i].clientY - r.top;
				ctx.objects().forEach(function (o) {
					if (o.type !== 'ink' || o.deleted) return;
					((o.data && o.data.strokes) || []).forEach(function (s) {
						if (eraseHits[s.strokeId]) return;
						if (hitStroke(px, py, s)) {
							eraseHits[s.strokeId] = { objectUuid: o.uuid, stroke: s };
							var pathEl = canvasEl.querySelector('[data-stroke="' + s.strokeId + '"]');
							if (pathEl) pathEl.style.opacity = '0.15';
						}
					});
				});
			}
		}

		function commitErase() {
			var ids = Object.keys(eraseHits);
			if (!ids.length) return;
			ctx.pushUndo();
			var byObj = {};
			ids.forEach(function (sid) { byObj[eraseHits[sid].objectUuid] = true; });
			Object.keys(byObj).forEach(function (ou) {
				var obj = ctx.objects().filter(function (o) { return o.uuid === ou; })[0];
				if (!obj) return;
				var gone = ids.filter(function (sid) { return eraseHits[sid].objectUuid === ou; });
				obj.data.strokes = (obj.data.strokes || []).filter(function (s) { return gone.indexOf(s.strokeId) === -1; });
				ctx.journalDelete(ou, gone);
				ctx.renderObject(obj);
			});
			ctx.markDirty();
			ctx.announce(t('Stroke erased.'));
			eraseHits = {};
		}

		function setTool(name, st) {
			tool = name;
			if (st) style = st;
			var active = !!name;
			overlay.style.pointerEvents = active ? 'auto' : 'none';
			overlay.style.display = active ? 'block' : 'none';
			if (active) {
				sizeOverlay();
				if (overlay.parentElement !== canvasEl) canvasEl.appendChild(overlay);
			}
		}

		return {
			setTool: setTool,
			redraw: sizeOverlay,
			overlay: overlay
		};
	}

	window.MMCInk = {
		svgFor: svgFor,
		strokeOutline: strokeOutline,
		hitStroke: hitStroke,
		segDist: segDist,
		pointsFromEvent: pointsFromEvent,
		attachOverlay: attachOverlay
	};
})();
