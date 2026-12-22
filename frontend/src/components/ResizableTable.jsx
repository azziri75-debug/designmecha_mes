import React, { useRef, useCallback, useEffect } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import { cn } from '../lib/utils';
import {
    loadSavedListColWidths,
    saveListColWidths,
    clearSavedListColWidths,
    measureDomColumnWidth,
    measureAllDomColumnWidths
} from '../lib/tableAutoFit';

/**
 * ResizableTable
 *
 * 컬럼 너비 리사이즈가 가능한 테이블 래퍼입니다.
 * - 전체 테이블 너비는 고정 (tableLayout: fixed)
 * - 드래그한 컬럼이 넓어지면 바로 우측 컬럼이 같은 양만큼 좁아집니다.
 * - 마지막 컬럼에는 핸들이 없습니다.
 *
 * 사용 예시:
 *   <ResizableTable
 *     columns={[
 *       { key: 'date',    label: '날짜',   width: 100 },
 *       { key: 'name',    label: '이름',   width: 200 },
 *       { key: 'status',  label: '상태',   width: 120 },
 *       { key: 'actions', label: '관리',   width: 80, noResize: true },
 *     ]}
 *     className="w-full text-left text-sm"
 *     theadClassName="bg-gray-900/50 text-gray-200"
 *     thClassName="px-4 py-3 font-semibold text-xs uppercase tracking-wider"
 *   >
 *     {rows.map(row => (
 *       <tr key={row.id}>
 *         <td>{row.date}</td>
 *         <td>{row.name}</td>
 *         <td>{row.status}</td>
 *         <td>{row.actions}</td>
 *       </tr>
 *     ))}
 *   </ResizableTable>
 */

const MIN_WIDTH = 68;

const ResizableTable = ({
    columns,
    children,
    className,
    theadClassName,
    thClassName,
    tbodyClassName,
    style,
    tableRef: externalTableRef,
    onResizeEnd, // 추가: 리사이징 완료 시 콜백
    storageKey,
}) => {
    const internalTableRef = useRef(null);
    const setTableRef = useCallback((el) => {
        internalTableRef.current = el;
        if (typeof externalTableRef === 'function') {
            externalTableRef(el);
        } else if (externalTableRef && typeof externalTableRef === 'object') {
            externalTableRef.current = el;
        }
    }, [externalTableRef]);

    const effectiveStorageKey = storageKey || (Array.isArray(columns) ? columns.map(c => c.key).join('|') : '');

    // 컬럼 너비를 ref로 관리하여 리렌더 없이 DOM을 직접 제어
    const colRefs = useRef({}); // { key: colElement }
    const widthsRef = useRef({}); // { key: number(px) }
    const hasAutoFittedRef = useRef(false);

    const applyWidthArray = useCallback((widthArr) => {
        if (!Array.isArray(widthArr) || widthArr.length !== columns.length) return;
        columns.forEach((col, i) => {
            const w = widthArr[i];
            if (!Number.isFinite(w) || w <= 0) return;
            widthsRef.current[col.key] = w;
            if (colRefs.current[col.key]) {
                colRefs.current[col.key].style.width = `${w}px`;
            }
        });
    }, [columns]);

    const autoFitAllColumns = useCallback(({ resetStorage = false } = {}) => {
        const tableEl = internalTableRef.current;
        if (!tableEl || !columns?.length) return;
        if (tableEl.getBoundingClientRect().width <= 0) return;

        if (resetStorage) {
            clearSavedListColWidths(effectiveStorageKey);
            hasAutoFittedRef.current = false;
        }

        const fixedWidths = {};
        columns.forEach((col, i) => {
            if (col.noResize) {
                fixedWidths[i] = col.width || 80;
            }
        });

        const measured = measureAllDomColumnWidths(tableEl, {
            minWidth: MIN_WIDTH,
            maxWidth: 480,
            padding: 26,
            fixedWidths,
        });
        if (measured.length === columns.length) {
            applyWidthArray(measured);
            hasAutoFittedRef.current = true;
        }
    }, [columns, effectiveStorageKey, applyWidthArray]);

    // 초기 및 업데이트 너비 설정 (localStorage 저장값 우선 복원)
    useEffect(() => {
        hasAutoFittedRef.current = false;
        const saved = loadSavedListColWidths(effectiveStorageKey);
        columns.forEach(col => {
            const w = (!col.noResize && saved && saved[col.key]) ? saved[col.key] : (col.width || 120);
            widthsRef.current[col.key] = w;
            if (colRefs.current[col.key]) {
                colRefs.current[col.key].style.width = `${w}px`;
            }
        });
    }, [columns, effectiveStorageKey]);

    // 데이터 로드 시 저장된 사용자 너비가 없으면 최초 1회 자동 맞춤
    useEffect(() => {
        const tableEl = internalTableRef.current;
        if (!tableEl || !columns?.length) return undefined;
        if (loadSavedListColWidths(effectiveStorageKey)) return undefined;

        const tryAutoFit = () => {
            if (hasAutoFittedRef.current) return true;
            if (loadSavedListColWidths(effectiveStorageKey)) {
                hasAutoFittedRef.current = true;
                return true;
            }
            const tbody = tableEl.tBodies?.[0];
            if (!tbody) return false;
            const hasRealRow = Array.from(tbody.rows).some((r) => r.cells.length === columns.length);
            if (!hasRealRow) return false;
            autoFitAllColumns({ resetStorage: false });
            return true;
        };

        const rafId = requestAnimationFrame(() => {
            tryAutoFit();
        });

        const tbody = tableEl.tBodies?.[0];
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
    }, [columns, effectiveStorageKey, autoFitAllColumns]);

    const handleMouseDown = useCallback((leftKey, rightKey) => (e) => {
        e.preventDefault();
        e.stopPropagation();

        const startX = e.clientX;
        const leftStart = widthsRef.current[leftKey] || 120;
        const rightStart = widthsRef.current[rightKey] || 120;

        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        document.body.classList.add('resizing');

        const onMouseMove = (me) => {
            const delta = me.clientX - startX;
            const newLeft = Math.max(MIN_WIDTH, leftStart + delta);
            const actualDelta = newLeft - leftStart;
            const newRight = Math.max(MIN_WIDTH, rightStart - actualDelta);

            if (newLeft >= MIN_WIDTH && newRight >= MIN_WIDTH) {
                widthsRef.current[leftKey] = newLeft;
                widthsRef.current[rightKey] = newRight;

                if (colRefs.current[leftKey]) {
                    colRefs.current[leftKey].style.width = `${newLeft}px`;
                }
                if (colRefs.current[rightKey]) {
                    colRefs.current[rightKey].style.width = `${newRight}px`;
                }
            }
        };

        const onMouseUp = () => {
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.body.classList.remove('resizing');
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);

            saveListColWidths(effectiveStorageKey, { ...widthsRef.current });

            // 최종 결과를 부모에게 전달 (필요 시)
            if (onResizeEnd) {
                onResizeEnd({
                    leftKey, 
                    newLeft: widthsRef.current[leftKey],
                    rightKey,
                    newRight: widthsRef.current[rightKey]
                });
            }
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    }, [onResizeEnd, effectiveStorageKey]);

    const handleDoubleClick = useCallback((leftKey, rightKey, colIdx) => (e) => {
        e.preventDefault();
        e.stopPropagation();
        const tableEl = internalTableRef.current || e.currentTarget.closest('table');
        if (!tableEl) return;

        const desiredLeft = measureDomColumnWidth(tableEl, colIdx, {
            padding: 24,
            minWidth: MIN_WIDTH,
            maxWidth: 520
        });
        const leftStart = widthsRef.current[leftKey] || 120;
        const rightStart = widthsRef.current[rightKey] || 120;
        const delta = desiredLeft - leftStart;

        if (delta === 0) return;

        if (delta > 0) {
            let remaining = delta;
            // 먼저 우측 인접 컬럼에서 여유 너비를 가져오고, 부족하면 다른 가변 컬럼에서 차감
            const partnerOrder = [rightKey];
            for (let j = colIdx + 2; j < columns.length; j++) {
                if (!columns[j].noResize) partnerOrder.push(columns[j].key);
            }
            for (let j = colIdx - 1; j >= 0; j--) {
                if (!columns[j].noResize) partnerOrder.push(columns[j].key);
            }

            let absorbed = 0;
            for (const pKey of partnerOrder) {
                if (remaining <= 0) break;
                const pCur = widthsRef.current[pKey] || 120;
                const slack = Math.max(0, pCur - MIN_WIDTH);
                const take = Math.min(slack, remaining);
                if (take > 0) {
                    const nextP = pCur - take;
                    widthsRef.current[pKey] = nextP;
                    if (colRefs.current[pKey]) {
                        colRefs.current[pKey].style.width = `${nextP}px`;
                    }
                    absorbed += take;
                    remaining -= take;
                }
            }
            const nextLeft = leftStart + absorbed;
            widthsRef.current[leftKey] = nextLeft;
            if (colRefs.current[leftKey]) {
                colRefs.current[leftKey].style.width = `${nextLeft}px`;
            }
        } else {
            const maxShrink = Math.max(0, leftStart - MIN_WIDTH);
            const shrink = Math.min(maxShrink, -delta);
            const nextLeft = leftStart - shrink;
            const nextRight = rightStart + shrink;

            widthsRef.current[leftKey] = nextLeft;
            widthsRef.current[rightKey] = nextRight;
            if (colRefs.current[leftKey]) {
                colRefs.current[leftKey].style.width = `${nextLeft}px`;
            }
            if (colRefs.current[rightKey]) {
                colRefs.current[rightKey].style.width = `${nextRight}px`;
            }
        }

        saveListColWidths(effectiveStorageKey, { ...widthsRef.current });

        if (onResizeEnd) {
            onResizeEnd({
                leftKey,
                newLeft: widthsRef.current[leftKey],
                rightKey,
                newRight: widthsRef.current[rightKey]
            });
        }
    }, [columns, onResizeEnd, effectiveStorageKey]);

    const lastCol = columns?.[columns.length - 1];
    const hasStickyAction = Boolean(lastCol && (lastCol.key === 'actions' || lastCol.label === '관리'));

    return (
        <table
            ref={setTableRef}
            data-mes-resizable="react"
            className={cn('w-full', className, hasStickyAction && 'mes-sticky-actions')}
            style={{ tableLayout: 'fixed', ...style }}
        >
            <colgroup>
                {columns.map(col => (
                    <col
                        key={col.key}
                        ref={el => { if (el) colRefs.current[col.key] = el; }}
                        style={{ width: `${widthsRef.current[col.key] || col.width || 120}px` }}
                    />
                ))}
            </colgroup>
            <thead className={theadClassName}>
                <tr>
                    {columns.map((col, i) => {
                        const isLast = i === columns.length - 1;
                        const nextCol = !isLast ? columns[i + 1] : null;
                        const canResize = !col.noResize && !isLast && nextCol && !nextCol.noResize;

                        return (
                            <th
                                key={col.key}
                                className={cn(thClassName, col.thClassName, isLast && hasStickyAction && 'mes-sticky-action-col')}
                                style={{
                                    position: (isLast && hasStickyAction) ? 'sticky' : 'relative',
                                    overflow: 'hidden',
                                    ...col.thStyle,
                                }}
                            >
                                <span
                                    style={{
                                        display: 'block',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        paddingRight: (canResize || isLast) ? '22px' : undefined,
                                    }}
                                >
                                    {col.label}
                                </span>
                                {isLast && (
                                    <button
                                        type="button"
                                        className="mes-autofit-btn no-print"
                                        onClick={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            autoFitAllColumns({ resetStorage: true });
                                        }}
                                        title="전체 칸 자동맞춤 (너비 초기화)"
                                    >
                                        <ArrowLeftRight className="w-3 h-3" />
                                    </button>
                                )}
                                {canResize && (
                                    <div
                                        onMouseDown={handleMouseDown(col.key, nextCol.key)}
                                        onDoubleClick={handleDoubleClick(col.key, nextCol.key, i)}
                                        style={{
                                            position: 'absolute',
                                            right: 0,
                                            top: 0,
                                            bottom: 0,
                                            width: '6px',
                                            cursor: 'col-resize',
                                            zIndex: 10,
                                            background: 'transparent',
                                            transition: 'background 0.15s',
                                        }}
                                        onMouseEnter={ev => { ev.currentTarget.style.background = 'rgba(99,179,237,0.45)'; }}
                                        onMouseLeave={ev => { ev.currentTarget.style.background = 'transparent'; }}
                                        title="드래그: 너비 조절 / 더블클릭: 자동 맞춤"
                                    />
                                )}
                            </th>
                        );
                    })}
                </tr>
            </thead>
            <tbody className={tbodyClassName}>
                {children}
            </tbody>
        </table>
    );
};

export default ResizableTable;
