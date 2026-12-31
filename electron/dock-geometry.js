'use strict';
/** Геометрия dock-окна: расширенный вид 600 px и удержание окна в пределах рабочего стола. */
const DOCK_WIDE_W = 600;

/**
 * Новые границы окна при изменении ширины.
 * bounds/workArea — { x, y, width, height } в DIP.
 * opts.anchorX — желаемая левая граница (если помещается);
 * opts.keepRight — сохранить правый край (если anchorX не задан).
 */
function computeWideBounds(bounds, workArea, targetWidth, opts = {}) {
  const maxW = Math.max(1, Math.round(workArea.width || 0));
  const w = Math.max(1, Math.min(Math.round(Number(targetWidth) || 0), maxW));
  let x;
  if (opts.anchorX !== undefined && opts.anchorX !== null) x = Number(opts.anchorX);
  else if (opts.keepRight) x = bounds.x + bounds.width - w;
  else x = bounds.x;
  x = Math.max(workArea.x, Math.min(x, workArea.x + maxW - w));
  return { x: Math.round(x), y: Math.round(bounds.y), width: w, height: Math.round(bounds.height) };
}

module.exports = { DOCK_WIDE_W, computeWideBounds };
