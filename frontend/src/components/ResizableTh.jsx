import React, { useState, useRef, useEffect, useCallback } from 'react';
import { cn } from '../lib/utils';
import {
    measureDomColumnWidth,
    measureAllDomColumnWidths,
    computeRedistributedWidths,
    loadSavedListColWidths,
    saveListColWidths,
    clearSavedListColWidths,
    getTableHeaderSignature,
} from '../lib/tableAutoFit';

function applyWidthsToThs(ths, widthArr) {
    ths.forEach((el, idx) => {
        const w = widthArr[idx];
        if (!Number.isFinite(w) || w <= 0) return;
        const px = `${w}px`;
        el.style.width = px;
        el.style.minWidth = px;
        el.style.maxWidth = px;
    });
}

function saveThWidths(table, ths) {
    const sig = getTableHeaderSignature(table);
    if (!sig) return;
    const widthMap = {};
    ths.forEach((el, idx) => {
        if (el.offsetWidth > 20) widthMap[idx] = el.offsetWidth;
    });
    if (Object.keys(widthMap).length > 0) {
        saveListColWidths(`th:${sig}`, widthMap);
    }
}

/**
 * ResizableTh (개선버전)
 * 
 * 드래그 시 본 th는 늘어나고, 바로 오른쪽 th는 같은 양만큼 줄어듭니다.
 * 구분선 더블클릭 시 해당 열 내용 기반 자동 맞춤되며, 조절된 너비는 localStorage에 저장됩니다.
 */
const ResizableTh = ({ children, className, initialWidth, minWidth = 50, style, ...props }) => {
    const [width, setWidth] = useState(initialWidth || 'auto');
    const [isResizing, setIsResizing] = useState(false);
    const [isLastCol, setIsLastCol] = useState(false);
    const thRef = useRef(null);

    const runFullAutoFit = useCallback((resetStorage = false) => {
        const th = thRef.current;
        const table = th?.closest('table');
        const row = th?.parentElement;
        if (!table || !row) return false;

        const sig = getTableHeaderSignature(table);
        if (resetStorage && sig) {
            clearSavedListColWidths(`th:${sig}`);
        }
        const ths = Array.from(row.children);
        if (table.getBoundingClientRect().width <= 0) return false;

        const measured = measureAllDomColumnWidths(table, {
            minWidth,
            maxWidth: 480,
            padding: 24,
        });
        if (measured.length === ths.length) {
            applyWidthsToThs(ths, measured);
            return true;
        }
        return false;
    }, [minWidth]);

    // 마운트 시 테이블 표시, 저장된 너비 복원, 미저장 시 데이터 로드 후 자동 맞춤
    useEffect(() => {
        const th = thRef.current;
        if (!th) return undefined;
        const row = th.parentElement;
        const table = th.closest('table');
        if (!row || !table) return undefined;

        table.dataset.mesResizable = 'react-th';
        const ths = Array.from(row.children);
        const colIdx = ths.indexOf(th);
        setIsLastCol(colIdx === ths.length - 1);

        if (width === 'auto') {
            const rect = th.getBoundingClientRect();
            if (rect.width > 0) setWidth(rect.width);
        }

        if (colIdx !== 0) return undefined;

        const sig = getTableHeaderSignature(table);
        const storageKey = sig ? `th:${sig}` : '';
        const saved = storageKey ? loadSavedListColWidths(storageKey) : null;
        if (saved && ths.every((_, i) => Number(saved[i]) > 20)) {
            applyWidthsToThs(ths, ths.map((_, i) => Number(saved[i])));
            return undefined;
        }

        let fitted = false;
        const tryAutoFit = () => {
            if (fitted) return true;
            if (storageKey && loadSavedListColWidths(storageKey)) {
                fitted = true;
                return true;
            }
            const tbody = table.tBodies?.[0];
            if (!tbody) return false;
            const hasRealRow = Array.from(tbody.rows).some((r) => r.cells.length === ths.length);
            if (!hasRealRow) return false;
            fitted = runFullAutoFit(false);
            return fitted;
        };

        const rafId = requestAnimationFrame(() => {
            tryAutoFit();
        });

        const tbody = table.tBodies?.[0];
        let observer = null;
        if (tbody && typeof MutationObserver !== 'undefined') {
            observer = new MutationObserver(() => {
                if (tryAutoFit() && observer) {
                    observer.disconnect();
                }
            });
            observer.observe(tbody, { childList: true });
        }

        return () => {
            cancelAnimationFrame(rafId);
            if (observer) observer.disconnect();
        };
    }, [minWidth, runFullAutoFit, width]);

    const startResize = (e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsResizing(true);
        document.body.classList.add('resizing');

        const th = thRef.current;
        const table = th?.closest('table');
        const row = th?.parentElement;
        const startX = e.clientX;
        const startWidth = th ? th.offsetWidth : (typeof width === 'number' ? width : 120);

        const nextTh = th ? th.nextElementSibling : null;
        const nextStartWidth = nextTh ? nextTh.offsetWidth : null;

        const handleMouseMove = (me) => {
            const delta = me.clientX - startX;
            const newLeft = Math.max(minWidth, startWidth + delta);
            const actualDelta = newLeft - startWidth;

            if (th) {
                th.style.width = `${newLeft}px`;
                th.style.minWidth = `${newLeft}px`;
                th.style.maxWidth = `${newLeft}px`;
            }

            if (nextTh && nextStartWidth !== null) {
                const newRight = Math.max(minWidth, nextStartWidth - actualDelta);
                nextTh.style.width = `${newRight}px`;
                nextTh.style.minWidth = `${newRight}px`;
                nextTh.style.maxWidth = `${newRight}px`;
            }

            setWidth(newLeft);
        };

        const handleMouseUp = () => {
            setIsResizing(false);
            document.body.classList.remove('resizing');
            document.body.style.cursor = '';
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);

            if (table && row) {
                saveThWidths(table, Array.from(row.children));
            }
        };

        document.body.style.cursor = 'col-resize';
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    const handleDoubleClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const th = thRef.current;
        const row = th?.parentElement;
        const table = th?.closest('table');
        if (!th || !row || !table) return;

        const ths = Array.from(row.children);
        const colIdx = ths.indexOf(th);
        if (colIdx < 0) return;

        const desiredPx = measureDomColumnWidth(table, colIdx, {
            padding: 24,
            minWidth,
            maxWidth: 520,
        });
        const currentWidths = ths.map((el) => el.offsetWidth || minWidth);
        const tableWidthPx = table.getBoundingClientRect().width || 0;
        const nextWidths = computeRedistributedWidths(currentWidths, colIdx, desiredPx, tableWidthPx, minWidth);

        applyWidthsToThs(ths, nextWidths);
        setWidth(nextWidths[colIdx]);
        saveThWidths(table, ths);
    };

    return (
        <th
            ref={thRef}
            className={cn("table-header-resizable", className)}
            style={{
                width: width !== 'auto' ? `${width}px` : undefined,
                minWidth: width !== 'auto' ? `${width}px` : undefined,
                maxWidth: width !== 'auto' ? `${width}px` : undefined,
                paddingRight: isLastCol ? '26px' : undefined,
                ...style
            }}
            {...props}
        >
            {children}
            {!isLastCol && (
                <div
                    className={cn("table-header-resizer", isResizing && "active")}
                    onMouseDown={startResize}
                    onDoubleClick={handleDoubleClick}
                    title="드래그: 너비 조절 / 더블클릭: 자동 맞춤"
                />
            )}
            {isLastCol && (
                <button
                    type="button"
                    className="mes-autofit-btn no-print"
                    onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        runFullAutoFit(true);
                    }}
                    title="전체 칸 자동맞춤 (너비 초기화)"
                >
                    ↔
                </button>
            )}
        </th>
    );
};

export default ResizableTh;
