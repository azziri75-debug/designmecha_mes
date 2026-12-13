import React, { useState, useCallback, useRef, useEffect } from 'react';
import { TableCell } from '@mui/material';
import {
    measureDomColumnWidth,
    measureAllDomColumnWidths,
    computeRedistributedWidths,
    loadSavedListColWidths,
    saveListColWidths,
    clearSavedListColWidths,
    getTableHeaderSignature,
} from '../lib/tableAutoFit';

function applyWidthsToCells(cells, widthArr) {
    cells.forEach((el, idx) => {
        const w = widthArr[idx];
        if (!Number.isFinite(w) || w <= 0) return;
        const px = `${w}px`;
        el.style.width = px;
        el.style.minWidth = px;
        el.style.maxWidth = px;
    });
}

function saveRowCellWidths(table, cells) {
    const sig = getTableHeaderSignature(table);
    if (!sig) return;
    const widthMap = {};
    cells.forEach((el, idx) => {
        if (el.offsetWidth > 20) widthMap[idx] = el.offsetWidth;
    });
    if (Object.keys(widthMap).length > 0) {
        saveListColWidths(`cell:${sig}`, widthMap);
    }
}

/**
 * ResizableTableCell (개선버전)
 * 
 * - 드래그·더블클릭 자동 맞춤·너비 저장·전체 자동맞춤 초기화 지원
 */
const ResizableTableCell = ({ width, minWidth = 50, onResize, children, ...props }) => {
    const [isResizing, setIsResizing] = useState(false);
    const [isLastCol, setIsLastCol] = useState(false);
    const cellRef = useRef(null);

    const runFullAutoFit = useCallback((resetStorage = false) => {
        const cell = cellRef.current;
        const row = cell?.parentElement;
        const table = cell?.closest('table');
        if (!row || !table) return false;

        const sig = getTableHeaderSignature(table);
        if (resetStorage && sig) {
            clearSavedListColWidths(`cell:${sig}`);
        }
        const cells = Array.from(row.children);
        if (table.getBoundingClientRect().width <= 0) return false;

        const measured = measureAllDomColumnWidths(table, {
            minWidth,
            maxWidth: 480,
            padding: 24,
        });
        if (measured.length === cells.length) {
            applyWidthsToCells(cells, measured);
            return true;
        }
        return false;
    }, [minWidth]);

    useEffect(() => {
        const cell = cellRef.current;
        if (!cell) return undefined;
        const row = cell.parentElement;
        const table = cell.closest('table');
        if (!row || !table) return undefined;

        table.dataset.mesResizable = 'react-cell';
        const cells = Array.from(row.children);
        const colIdx = cells.indexOf(cell);
        setIsLastCol(colIdx === cells.length - 1);

        if (colIdx !== 0) return undefined;

        const sig = getTableHeaderSignature(table);
        const storageKey = sig ? `cell:${sig}` : '';
        const saved = storageKey ? loadSavedListColWidths(storageKey) : null;
        if (saved && cells.every((_, i) => Number(saved[i]) > 20)) {
            applyWidthsToCells(cells, cells.map((_, i) => Number(saved[i])));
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
            const hasRealRow = Array.from(tbody.rows).some((r) => r.cells.length === cells.length);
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
    }, [minWidth, runFullAutoFit]);

    const handleMouseDown = useCallback((e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsResizing(true);
        document.body.classList.add('resizing');

        const startX = e.clientX;
        const startWidth = cellRef.current ? cellRef.current.offsetWidth : (typeof width === 'number' ? width : 120);

        const nextCell = cellRef.current ? cellRef.current.nextElementSibling : null;
        const nextStartWidth = nextCell ? nextCell.offsetWidth : null;

        const handleMouseMove = (mouseMoveEvent) => {
            const delta = mouseMoveEvent.clientX - startX;
            const newLeft = Math.max(minWidth, startWidth + delta);
            const actualDelta = newLeft - startWidth;

            if (cellRef.current) {
                const widthPx = `${newLeft}px`;
                cellRef.current.style.width = widthPx;
                cellRef.current.style.minWidth = widthPx;
                cellRef.current.style.maxWidth = widthPx;
            }

            if (nextCell && nextStartWidth !== null) {
                const newRight = Math.max(minWidth, nextStartWidth - actualDelta);
                const rightPx = `${newRight}px`;
                nextCell.style.width = rightPx;
                nextCell.style.minWidth = rightPx;
                nextCell.style.maxWidth = rightPx;
            }
        };

        const handleMouseUp = () => {
            setIsResizing(false);
            document.body.classList.remove('resizing');
            document.body.style.cursor = '';
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);

            const cell = cellRef.current;
            const row = cell?.parentElement;
            const table = cell?.closest('table');
            if (table && row) {
                saveRowCellWidths(table, Array.from(row.children));
            }
            if (onResize && cell) {
                onResize(cell.offsetWidth);
            }
        };

        document.body.style.cursor = 'col-resize';
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    }, [minWidth, onResize, width]);

    const handleDoubleClick = useCallback((e) => {
        e.preventDefault();
        e.stopPropagation();
        const cell = cellRef.current;
        if (!cell) return;
        const row = cell.parentElement;
        const table = cell.closest('table');
        const cells = row ? Array.from(row.children) : [];
        const colIdx = cells.indexOf(cell);
        if (!table || colIdx < 0) return;

        const desiredW = measureDomColumnWidth(table, colIdx, {
            padding: 24,
            minWidth,
            maxWidth: 520
        });
        const currentWidths = cells.map((el) => el.offsetWidth || minWidth);
        const tableWidthPx = table.getBoundingClientRect().width || 0;
        const nextWidths = computeRedistributedWidths(currentWidths, colIdx, desiredW, tableWidthPx, minWidth);

        applyWidthsToCells(cells, nextWidths);
        saveRowCellWidths(table, cells);

        if (onResize) {
            onResize(nextWidths[colIdx]);
        }
    }, [minWidth, onResize]);

    return (
        <TableCell
            ref={cellRef}
            {...props}
            style={{ 
                ...props.style, 
                width: width ? `${width}px` : undefined,
                minWidth: width ? `${width}px` : undefined,
                maxWidth: width ? `${width}px` : undefined,
                paddingRight: isLastCol ? '26px' : props.style?.paddingRight,
                position: 'relative',
                boxSizing: 'border-box'
            }}
        >
            {children}
            {!isLastCol && (
                <div
                    onMouseDown={handleMouseDown}
                    onDoubleClick={handleDoubleClick}
                    title="드래그: 너비 조절 / 더블클릭: 자동 맞춤"
                    style={{
                        position: 'absolute',
                        right: 0,
                        top: 0,
                        bottom: 0,
                        width: '6px',
                        cursor: 'col-resize',
                        zIndex: 10,
                        backgroundColor: isResizing ? '#2196f3' : 'transparent',
                    }}
                    onMouseEnter={(e) => {
                        if (!isResizing) e.target.style.backgroundColor = 'rgba(33, 150, 243, 0.3)';
                    }}
                    onMouseLeave={(e) => {
                        if (!isResizing) e.target.style.backgroundColor = 'transparent';
                    }}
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
        </TableCell>
    );
};

export default ResizableTableCell;
