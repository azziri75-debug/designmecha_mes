import {
    measureDomColumnWidth,
    measureAllDomColumnWidths,
    computeRedistributedWidths,
    loadSavedListColWidths,
    saveListColWidths,
    clearSavedListColWidths,
    getTableHeaderSignature,
} from './tableAutoFit';

const SUB_MIN_WIDTH = 44;

function applyPercentWidths(ths, widths) {
    const total = widths.reduce((acc, w) => acc + (w > 0 ? w : SUB_MIN_WIDTH), 0) || 1;
    ths.forEach((th, idx) => {
        const w = widths[idx] > 0 ? widths[idx] : SUB_MIN_WIDTH;
        th.style.width = `${(w / total) * 100}%`;
    });
}

function saveWidthArray(storageKey, widths) {
    if (!storageKey) return;
    const map = {};
    widths.forEach((w, idx) => {
        if (Number.isFinite(w) && w > 20) {
            map[idx] = Math.round(w);
        }
    });
    if (Object.keys(map).length > 0) {
        saveListColWidths(storageKey, map);
    }
}

function hasRealDataRows(tableEl, colCount) {
    if (!tableEl.tBodies) return false;
    for (let b = 0; b < tableEl.tBodies.length; b++) {
        const rows = tableEl.tBodies[b].rows;
        for (let r = 0; r < rows.length; r++) {
            if (rows[r].cells.length === colCount) return true;
        }
    }
    return false;
}

function isEligibleTable(tableEl) {
    if (!tableEl || tableEl.dataset.mesResizable) return false;
    if (tableEl.closest('.a4-paper-root, .tsm-form-paper, .idf-resizable-table, [data-no-auto-fit]')) {
        return false;
    }
    if (!tableEl.tHead || tableEl.tHead.rows.length !== 1) return false;
    const headRow = tableEl.tHead.rows[0];
    const ths = Array.from(headRow.cells);
    if (ths.length < 2) return false;

    for (const th of ths) {
        if ((th.colSpan || 1) > 1 || (th.rowSpan || 1) > 1) return false;
        if (th.classList.contains('table-header-resizable') || th.querySelector('.table-header-resizer, .mes-autofit-btn')) {
            return false;
        }
    }

    const rect = tableEl.getBoundingClientRect();
    if (tableEl.offsetWidth === 0 || rect.width < 80) return false;

    return true;
}

function enhanceTable(tableEl) {
    if (!isEligibleTable(tableEl)) return;

    const ths = Array.from(tableEl.tHead.rows[0].cells);
    const colCount = ths.length;
    const sig = getTableHeaderSignature(tableEl);
    const storageKey = sig ? `sub:${sig}` : '';

    tableEl.dataset.mesResizable = 'auto';
    tableEl.style.tableLayout = 'fixed';
    tableEl.style.width = '100%';

    const fitFromContent = (resetStorage = false) => {
        if (resetStorage && storageKey) {
            clearSavedListColWidths(storageKey);
        }
        const tableW = tableEl.getBoundingClientRect().width;
        if (tableW <= 0) return false;
        const measured = measureAllDomColumnWidths(tableEl, {
            minWidth: SUB_MIN_WIDTH,
            maxWidth: 460,
            padding: 20,
        });
        if (measured.length === colCount) {
            applyPercentWidths(ths, measured);
            return true;
        }
        return false;
    };

    // Initial restore or content-based auto-fit
    const saved = storageKey ? loadSavedListColWidths(storageKey) : null;
    if (saved && ths.every((_, i) => Number(saved[i]) > 20)) {
        applyPercentWidths(ths, ths.map((_, i) => Number(saved[i])));
    } else {
        fitFromContent(false);
        if (!hasRealDataRows(tableEl, colCount) && tableEl.tBodies?.[0] && typeof MutationObserver !== 'undefined') {
            const bodyObs = new MutationObserver(() => {
                if (storageKey && loadSavedListColWidths(storageKey)) {
                    bodyObs.disconnect();
                    return;
                }
                if (hasRealDataRows(tableEl, colCount)) {
                    fitFromContent(false);
                    bodyObs.disconnect();
                }
            });
            bodyObs.observe(tableEl.tBodies[0], { childList: true });
        }
    }

    // Add drag + double-click auto-fit dividers on columns 0..colCount-2
    for (let i = 0; i < colCount - 1; i++) {
        const th = ths[i];
        th.style.position = 'relative';

        const handle = document.createElement('div');
        handle.className = 'mes-sub-resizer no-print';
        handle.title = '드래그: 너비 조절 / 더블클릭: 자동 맞춤';

        handle.addEventListener('click', (e) => e.stopPropagation());

        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();

            const startX = e.clientX;
            const currentPx = ths.map((cell) => cell.getBoundingClientRect().width || SUB_MIN_WIDTH);
            const leftStart = currentPx[i];
            const rightStart = currentPx[i + 1];

            handle.classList.add('active');
            document.body.classList.add('resizing');
            document.body.style.cursor = 'col-resize';

            let latestWidths = [...currentPx];

            const onMouseMove = (me) => {
                const delta = me.clientX - startX;
                const newLeft = Math.max(SUB_MIN_WIDTH, leftStart + delta);
                const actualDelta = newLeft - leftStart;
                const newRight = Math.max(SUB_MIN_WIDTH, rightStart - actualDelta);
                if (newLeft >= SUB_MIN_WIDTH && newRight >= SUB_MIN_WIDTH) {
                    latestWidths = [...currentPx];
                    latestWidths[i] = leftStart + (rightStart - newRight);
                    latestWidths[i + 1] = newRight;
                    applyPercentWidths(ths, latestWidths);
                }
            };

            const onMouseUp = () => {
                handle.classList.remove('active');
                document.body.classList.remove('resizing');
                document.body.style.cursor = '';
                window.removeEventListener('mousemove', onMouseMove);
                window.removeEventListener('mouseup', onMouseUp);
                saveWidthArray(storageKey, latestWidths);
            };

            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        });

        handle.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();

            const desiredPx = measureDomColumnWidth(tableEl, i, {
                padding: 20,
                minWidth: SUB_MIN_WIDTH,
                maxWidth: 460,
            });
            const currentPx = ths.map((cell) => cell.getBoundingClientRect().width || SUB_MIN_WIDTH);
            const tableWidthPx = tableEl.getBoundingClientRect().width || 0;
            const nextWidths = computeRedistributedWidths(currentPx, i, desiredPx, tableWidthPx, SUB_MIN_WIDTH);

            applyPercentWidths(ths, nextWidths);
            saveWidthArray(storageKey, nextWidths);
        });

        th.appendChild(handle);
    }

    // Add subtle full-table auto-fit reset button on the last header cell
    const lastTh = ths[colCount - 1];
    lastTh.style.position = 'relative';
    if (!lastTh.style.paddingRight) {
        lastTh.style.paddingRight = '24px';
    }

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'mes-autofit-btn no-print';
    resetBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/></svg>';
    resetBtn.title = '전체 칸 자동맞춤 (너비 초기화)';
    resetBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    resetBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        fitFromContent(true);
    });
    lastTh.appendChild(resetBtn);
}

/**
 * Observe `rootEl` and enhance all eligible sub-detail and inline tables with
 * initial auto-fit, double-click column auto-fit, width persistence, and reset.
 */
export function initGlobalSubTableAutoFit(rootEl) {
    if (!rootEl || typeof window === 'undefined') return () => {};

    let rafPending = false;
    const scanAll = () => {
        rafPending = false;
        const tables = rootEl.querySelectorAll('table');
        for (let i = 0; i < tables.length; i++) {
            enhanceTable(tables[i]);
        }
    };

    const scheduleScan = () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(scanAll);
    };

    scheduleScan();

    let observer = null;
    if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(() => {
            scheduleScan();
        });
        observer.observe(rootEl, { childList: true, subtree: true });
    }

    return () => {
        if (observer) observer.disconnect();
    };
}

const ROW_FOCUS_EXCLUDE_SELECTOR =
    '.a4-paper-root, .a4-wrapper, .tsm-form-paper, .idf-resizable-table, .print-safe-area, .is-capturing, [data-no-row-focus]';

/**
 * Enable persistent click-selection highlight (`mes-row-selected`) across all
 * eligible data list tables without interfering with existing row handlers.
 */
export function initGlobalTableRowFocus() {
    if (typeof document === 'undefined') return () => {};

    const handleClick = (e) => {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        const tr = target.closest('tbody > tr');
        if (!tr) return;
        if (tr.closest(ROW_FOCUS_EXCLUDE_SELECTOR)) return;

        // Skip empty/loading/expanded-detail wrapper rows (single colspan cell or nested table host)
        if (tr.cells.length === 1 && tr.cells[0].colSpan > 1) return;
        if (tr.querySelector('table')) return;

        const table = tr.closest('table');
        if (!table) return;

        // Clear previous selection only within the direct rows of the same table
        const bodies = Array.from(table.tBodies || []);
        for (let b = 0; b < bodies.length; b++) {
            const rows = Array.from(bodies[b].rows || []);
            for (let r = 0; r < rows.length; r++) {
                if (rows[r] !== tr && rows[r].classList.contains('mes-row-selected')) {
                    rows[r].classList.remove('mes-row-selected');
                }
            }
        }

        tr.classList.add('mes-row-selected');
    };

    document.addEventListener('click', handleClick);
    return () => {
        document.removeEventListener('click', handleClick);
    };
}
