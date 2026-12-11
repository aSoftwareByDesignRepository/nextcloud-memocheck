/**
 * MemoCheck editor — shapes (CS-06).
 *
 * window.MMCShapes:
 *   - svgFor(obj): renders a shape object (line | arrow | rectangle |
 *     ellipse) as SVG inside its frame
 *   - makeObject(kind, x, y, dx, dy, style, ctx): build the document
 *     object for a drag-created shape. Line/arrow direction is encoded
 *     in obj.rotation (deg, atan2 of the drag vector); the SVG draws a
 *     horizontal line inside the frame which the frame transform rotates.
 */
(function () {
	'use strict';
	var SVG_NS = 'http://www.w3.org/2000/svg';
	var t = MMC.t, el = MMC.el;

	var LINE_SLAB = 16; // hit thickness for line/arrow frames

	function svgFor(obj) {
		var d = (obj && obj.data) || {};
		var w = Math.max(1, obj.w || 1), h = Math.max(1, obj.h || 1);
		var svg = document.createElementNS(SVG_NS, 'svg');
		svg.setAttribute('class', 'mmc-shape');
		svg.setAttribute('width', '100%');
		svg.setAttribute('height', '100%');
		svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
		svg.setAttribute('preserveAspectRatio', 'none');
		svg.setAttribute('aria-hidden', 'true');
		var sw = Math.max(1, d.strokeWidth || 2);
		var pad = sw / 2;
		var kind = d.shapeKind || 'rectangle';
		var node;
		if (kind === 'line' || kind === 'arrow') {
			var ly = h / 2;
			var grp = document.createElementNS(SVG_NS, 'g');
			var ln = document.createElementNS(SVG_NS, 'line');
			ln.setAttribute('x1', pad); ln.setAttribute('y1', ly);
			ln.setAttribute('x2', w - pad); ln.setAttribute('y2', ly);
			ln.setAttribute('stroke', d.strokeColor || '#222222');
			ln.setAttribute('stroke-width', sw);
			ln.setAttribute('stroke-linecap', 'round');
			grp.appendChild(ln);
			if (kind === 'arrow') {
				var ah = Math.max(8, sw * 4);
				var poly = document.createElementNS(SVG_NS, 'polygon');
				poly.setAttribute('points',
					(w - pad) + ',' + ly + ' '
					+ (w - pad - ah) + ',' + (ly - ah / 2) + ' '
					+ (w - pad - ah) + ',' + (ly + ah / 2));
				poly.setAttribute('fill', d.strokeColor || '#222222');
				grp.appendChild(poly);
			}
			node = grp;
		} else if (kind === 'ellipse') {
			node = document.createElementNS(SVG_NS, 'ellipse');
			node.setAttribute('cx', w / 2); node.setAttribute('cy', h / 2);
			node.setAttribute('rx', Math.max(1, w / 2 - pad));
			node.setAttribute('ry', Math.max(1, h / 2 - pad));
		} else {
			node = document.createElementNS(SVG_NS, 'rect');
			node.setAttribute('x', pad); node.setAttribute('y', pad);
			node.setAttribute('width', Math.max(1, w - sw));
			node.setAttribute('height', Math.max(1, h - sw));
			node.setAttribute('rx', Math.min(6, w / 8));
		}
		if (kind === 'rectangle' || kind === 'ellipse') {
			node.setAttribute('stroke', d.strokeColor || '#222222');
			node.setAttribute('stroke-width', sw);
			node.setAttribute('fill', d.fillColor || 'none');
			if (d.opacity != null) node.setAttribute('opacity', String(d.opacity));
		}
		svg.appendChild(node);
		return svg;
	}

	// Build the document object for a completed drag. dx/dy = drag vector.
	function makeObject(kind, x, y, dx, dy, style, ctx) {
		var now = new Date().toISOString();
		var uid = ctx.uid(), w = Math.abs(dx), h = Math.abs(dy);
		var left = Math.min(x, x + dx), top = Math.min(y, y + dy);
		var obj = {
			uuid: uid, type: 'shape',
			x: left, y: top, w: Math.max(4, w), h: Math.max(4, h),
			rotation: 0, z: 0,
			createdBy: ctx.who(), updatedBy: ctx.who(),
			createdAt: now, updatedAt: now,
			deleted: false,
			data: {
				shapeKind: kind,
				strokeColor: (style && style.strokeColor) || '#222222',
				// Closed kinds carry the style row's fill pick; open
				// kinds (line/arrow) never fill — svgFor only paints a
				// fill on rectangle/ellipse.
				fillColor: (kind === 'rectangle' || kind === 'ellipse') ? ((style && style.fillColor) || null) : null,
				strokeWidth: (style && style.strokeWidth) || 2,
				opacity: 1
			}
		};
		if (kind !== 'rectangle' && kind !== 'ellipse') {
			// line/arrow: length = hypot(drag), direction = rotation deg;
			// the frame is a thin slab rotated around its centre.
			var len = Math.max(8, Math.sqrt(dx * dx + dy * dy));
			var cx = x + dx / 2, cy = y + dy / 2;
			obj.w = len;
			obj.h = Math.max(LINE_SLAB, (style && style.strokeWidth || 2) * 4);
			obj.rotation = Math.round(Math.atan2(dy, dx) * 180 / Math.PI * 10) / 10;
			obj.x = cx - len / 2;
			obj.y = cy - obj.h / 2;
		}
		return obj;
	}

	window.MMCShapes = {
		svgFor: svgFor,
		makeObject: makeObject,
		LINE_SLAB: LINE_SLAB
	};
})();
