// Utility functions for automatic table column width calculation, DOM measurement, and localStorage persistence.

let _measureCanvas = null;

/**
 * Measure rendered width of text (supports multi-line strings) using an offscreen canvas.
 */
export function measureTextPx(text, font = '11px "Malgun Gothic", "Apple SD Gothic Neo", sans-serif') {
    if (text === null || text === undefined) return 0;
    const str = String(text);
    if (!str) return 0;

    if (typeof document === 'undefined') {
        const longestLine = str.split(/\r?\n/).reduce((m, l) => Math.max(m, l.length), 0);
        return longestLine * 8;
    }

    if (!_measureCanvas) {
        _measureCanvas = document.createElement('canvas');
    }
    const ctx = _measureCanvas.getContext('2d');
    if (!ctx) {
        return str.length * 8;
    }
    ctx.font = font;

    const lines = str.split(/\r?\n/);
    let maxW = 0;
    for (const line of lines) {
        const w = ctx.measureText(line).width;
        if (w > maxW) maxW = w;
    }
    return maxW;
}

const DOC_STORAGE_PREFIX = 'mes_doc_col_widths:';
const LIST_STORAGE_PREFIX = 'mes_list_col_widths:';

/**
 * Load saved column widths for a document type from localStorage.
 * Validates array length (if expectedLen is provided) and positive finite numbers.
 */
export function loadSavedDocColWidths(storageKey, expectedLen) {
    if (!storageKey || typeof window === 'undefined' || !window.localStorage) return null;
    try {
        const raw = window.localStorage.getItem(`${DOC_STORAGE_PREFIX}${storageKey}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            if (expectedLen != null && parsed.length !== expectedLen) return null;
            if (parsed.length === 0 || !parsed.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
                return null;
            }
            return parsed;
        }
        if (parsed && typeof parsed === 'object') {
            const vals = Object.values(parsed);
            if (vals.length === 0 || !vals.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
                return null;
            }
            return parsed;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Save document column widths to localStorage.
 */
export function saveDocColWidths(storageKey, widths) {
    if (!storageKey || !widths || typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.setItem(`${DOC_STORAGE_PREFIX}${storageKey}`, JSON.stringify(widths));
    } catch {
        // Ignore quota / privacy mode errors
    }
}

/**
 * Clear saved document column widths from localStorage.
 */
export function clearSavedDocColWidths(storageKey) {
    if (!storageKey || typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.removeItem(`${DOC_STORAGE_PREFIX}${storageKey}`);
    } catch {
        // Ignore storage errors
    }
}

/**
 * Load saved list-table column widths map ({ [colKey]: widthPx }) from localStorage.
 */
export function loadSavedListColWidths(storageKey) {
    if (!storageKey || typeof window === 'undefined' || !window.localStorage) return null;
    try {
        const raw = window.localStorage.getItem(`${LIST_STORAGE_PREFIX}${storageKey}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const cleaned = {};
        for (const [k, v] of Object.entries(parsed)) {
            const num = Number(v);
            if (Number.isFinite(num) && num > 20) {
                cleaned[k] = num;
            }
        }
        return Object.keys(cleaned).length > 0 ? cleaned : null;
    } catch {
        return null;
    }
}

/**
 * Save list-table column widths map to localStorage.
 */
export function saveListColWidths(storageKey, widthMap) {
    if (!storageKey || !widthMap || typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.setItem(`${LIST_STORAGE_PREFIX}${storageKey}`, JSON.stringify(widthMap));
    } catch {
        // Ignore storage errors
    }
}

/**
 * Format cell value similarly to document tables before measuring text width.
 */
function formatCellForMeasure(val, colKey) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number') {
        if (colKey === 'idx' || colKey === 'no') return String(val);
        return val.toLocaleString();
    }
    return String(val);
}

/**
 * Compute well-proportioned column widths based on header labels and row cell contents,
 * scaled to `totalWidth` (for fixed 100%-width A4 tables).
 */
export function computeAutoFitColumnWidths(columns, rows = [], options = {}) {
    if (!Array.isArray(columns) || columns.length === 0) return [];

    const {
        totalWidth = 700,
        font = '10px "Malgun Gothic", "Apple SD Gothic Neo", sans-serif',
        headerFont = 'bold 10px "Malgun Gothic", "Apple SD Gothic Neo", sans-serif',
        padding = 16,
        minColWidth = 28,
        maxColWidth = 360,
        sampleLimit = 100,
    } = options;

    const sampledRows = Array.isArray(rows) ? rows.slice(0, sampleLimit) : [];

    const desired = columns.map((col, idx) => {
        const key = col.key;
        const headerMain = measureTextPx(col.label || '', headerFont);
        const headerSub = col.subLabel ? measureTextPx(col.subLabel, font) : 0;
        let maxW = Math.max(headerMain, headerSub);

        if (key === 'idx' || key === 'no') {
            const maxIdxLen = Math.max(sampledRows.length, 1);
            const idxW = measureTextPx(String(maxIdxLen), font);
            maxW = Math.max(maxW, idxW);
            const compactMin = col.minWidth ?? Math.min(minColWidth, 28);
            const compactMax = col.maxWidth ?? 44;
            return Math.max(compactMin, Math.min(compactMax, Math.ceil(maxW + 10)));
        }

        for (let r = 0; r < sampledRows.length; r++) {
            const row = sampledRows[r];
            if (!row) continue;
            const rawVal = row[key];
            const formatted = formatCellForMeasure(rawVal, key);
            if (!formatted) continue;
            const w = measureTextPx(formatted, font);
            if (w > maxW) maxW = w;
        }

        const colMin = col.minWidth ?? minColWidth;
        const colMax = col.maxWidth ?? maxColWidth;
        return Math.max(colMin, Math.min(colMax, Math.ceil(maxW + padding)));
    });

    const sumDesired = desired.reduce((acc, w) => acc + w, 0) || 1;
    const minWidths = columns.map((col) => {
        if (col.key === 'idx' || col.key === 'no') return col.minWidth ?? 26;
        return col.minWidth ?? minColWidth;
    });

    // Scale proportionally to totalWidth while enforcing per-column minimum widths
    const scaled = desired.map((w, i) => Math.max(minWidths[i], Math.round((w / sumDesired) * totalWidth)));

    // Adjust sum so it matches totalWidth cleanly
    let diff = totalWidth - scaled.reduce((acc, w) => acc + w, 0);
    if (diff !== 0) {
        // Order candidates: prefer flexible text columns first, then widest columns, avoiding idx
        const candidates = columns
            .map((col, i) => ({
                i,
                isIdx: col.key === 'idx' || col.key === 'no',
                isFlexText: ['name', 'spec', 'detail', 'note', 'partner_worker'].includes(col.key),
            }))
            .sort((a, b) => {
                if (a.isIdx !== b.isIdx) return a.isIdx ? 1 : -1;
                if (a.isFlexText !== b.isFlexText) return a.isFlexText ? -1 : 1;
                return scaled[b.i] - scaled[a.i];
            });

        let guard = 0;
        while (diff !== 0 && guard < 1000) {
            let changed = false;
            for (const c of candidates) {
                if (diff === 0) break;
                if (diff > 0) {
                    scaled[c.i] += 1;
                    diff -= 1;
                    changed = true;
                } else if (scaled[c.i] > minWidths[c.i]) {
                    scaled[c.i] -= 1;
                    diff += 1;
                    changed = true;
                }
            }
            if (!changed) break;
            guard += 1;
        }
    }

    return scaled;
}

/**
 * Measure ideal pixel width for column `colIdx` by inspecting the rendered DOM table cells,
 * reading both text nodes and form control values (<input>, <textarea>, <select>).
 */
export function measureDomColumnWidth(tableEl, colIdx, options = {}) {
    const { padding = 18, minWidth = 32, maxWidth = 480 } = options;
    if (!tableEl) return minWidth;

    let maxContentW = 0;
    const rows = tableEl.querySelectorAll('tr');

    for (let r = 0; r < rows.length; r++) {
        const cell = rows[r].children[colIdx];
        if (!cell) continue;

        const inputs = cell.querySelectorAll('input, textarea, select');
        if (inputs.length > 0) {
            for (let k = 0; k < inputs.length; k++) {
                const inp = inputs[k];
                const val = inp.tagName === 'SELECT'
                    ? (inp.options?.[inp.selectedIndex]?.text || inp.value || '')
                    : (inp.value || inp.placeholder || '');
                if (!val) continue;
                const style = typeof window !== 'undefined' ? window.getComputedStyle(inp) : null;
                const font = style
                    ? `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
                    : '11px "Malgun Gothic", sans-serif';
                const w = measureTextPx(val, font);
                if (w > maxContentW) maxContentW = w;
            }
        } else {
            const text = (cell.innerText || cell.textContent || '').trim();
            if (text) {
                const style = typeof window !== 'undefined' ? window.getComputedStyle(cell) : null;
                const font = style
                    ? `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
                    : '11px "Malgun Gothic", sans-serif';
                const w = measureTextPx(text, font);
                if (w > maxContentW) maxContentW = w;
            }
        }
    }

    return Math.max(minWidth, Math.min(maxWidth, Math.ceil(maxContentW + padding)));
}

/**
 * Adjust column `targetIdx` to `desiredPx` within a fixed-width table,
 * preserving the total width by compensating adjacent/other columns.
 */
export function computeRedistributedWidths(currentWidths, targetIdx, desiredPx, tableWidthPx, minColWidth = 26) {
    if (!Array.isArray(currentWidths) || currentWidths.length === 0) return currentWidths;
    const n = currentWidths.length;
    if (targetIdx < 0 || targetIdx >= n) return currentWidths;

    const totalUnits = currentWidths.reduce((a, b) => a + b, 0) || 1;
    const effectiveTablePx = tableWidthPx > 0 ? tableWidthPx : totalUnits;
    const next = [...currentWidths];

    const targetUnits = Math.max(minColWidth, Math.round((desiredPx / effectiveTablePx) * totalUnits));
    let delta = targetUnits - next[targetIdx];
    if (delta === 0) return currentWidths;

    if (delta > 0) {
        // Need to shrink other columns to let targetIdx grow.
        // Prefer immediate right neighbor first, then left neighbor, then remaining widest columns.
        const order = [];
        if (targetIdx + 1 < n) order.push(targetIdx + 1);
        for (let i = targetIdx + 2; i < n; i++) order.push(i);
        for (let i = targetIdx - 1; i >= 0; i--) order.push(i);

        let absorbed = 0;
        for (const i of order) {
            if (absorbed >= delta) break;
            const slack = Math.max(0, next[i] - minColWidth);
            const take = Math.min(slack, delta - absorbed);
            if (take > 0) {
                next[i] -= take;
                absorbed += take;
            }
        }
        next[targetIdx] += absorbed;
    } else {
        // targetIdx shrinks; give freed space to right neighbor (or left neighbor if last column)
        const maxShrink = Math.max(0, next[targetIdx] - minColWidth);
        const actualShrink = Math.min(maxShrink, -delta);
        if (actualShrink > 0) {
            const partnerIdx = targetIdx + 1 < n ? targetIdx + 1 : targetIdx - 1;
            if (partnerIdx >= 0) {
                next[targetIdx] -= actualShrink;
                next[partnerIdx] += actualShrink;
            }
        }
    }

    return next;
}
