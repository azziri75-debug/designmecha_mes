import React, { useState, useEffect, useRef } from 'react';
import { cn, getImageUrl } from '../lib/utils';
import {
    measureDomColumnWidth,
    computeRedistributedWidths,
    saveDocColWidths
} from '../lib/tableAutoFit';

/**
 * Auto-fit Text Logic
 */
export const useAutoFit = (text, containerWidth, baseSize = 14, minSize = 6) => {
    const [fontSize, setFontSize] = useState(baseSize);

    useEffect(() => {
        if (!text || !containerWidth || containerWidth < 10) return;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        let currentSize = baseSize;

        const measure = (size) => {
            const fontStr = `${size}px "Malgun Gothic", sans-serif`;
            context.font = fontStr;
            return context.measureText(text || "").width;
        };

        const target = containerWidth - 12;
        if (measure(currentSize) > target) {
            while (measure(currentSize) > target && currentSize > minSize) {
                currentSize -= 0.5;
            }
        } else {
            // Optional: grow back if possible? No, stay at base if fits.
            currentSize = baseSize;
            while (measure(currentSize) > target && currentSize > minSize) {
                currentSize -= 0.5;
            }
        }
        setFontSize(currentSize);
    }, [text, containerWidth, baseSize, minSize]);

    return fontSize;
};

export const EditableText = ({
    value,
    onChange,
    className,
    placeholder = "...",
    isHeader = false,
    autoFit = false,
    maxWidth = 0,
    forceWrap = false,
    isReadOnly = false,
    style = {}
}) => {
    const [isEditing, setIsEditing] = useState(false);
    const [text, setText] = useState(value || "");
    const baseSize = isHeader ? 24 : 14;
    const fittedSize = baseSize;

    useEffect(() => { setText(value || ""); }, [value]);

    const handleBlur = () => {
        setIsEditing(false);
        if (text !== value && onChange) onChange(text);
    };

    if (isReadOnly) {
        return (
            <div
                className={cn(
                    "min-h-[1.5em] flex items-center w-full min-w-0",
                    autoFit ? "whitespace-pre-wrap break-words" : "whitespace-nowrap overflow-hidden text-ellipsis",
                    className
                )}
                style={{ fontSize: fittedSize, ...(autoFit ? { overflowWrap: 'anywhere' } : {}), ...style }}
            >
                {value || ""}
            </div>
        );
    }

    if (isEditing) {
        return (
            <textarea
                autoFocus
                className={cn("bg-blue-50 border border-blue-300 outline-none p-1 w-full min-w-0 min-h-[1.5em] resize-none overflow-hidden block", className)}
                value={text}
                onChange={(e) => {
                    setText(e.target.value);
                    e.target.style.height = 'auto';
                    e.target.style.height = e.target.scrollHeight + 'px';
                }}
                onBlur={handleBlur}
                style={{ fontSize: fittedSize, ...style }}
                rows={1}
            />
        );
    }

    return (
        <div
            onClick={(e) => { e.stopPropagation(); setIsEditing(true); }}
            className={cn(
                "cursor-text transition-colors min-h-[1.5em] flex items-center w-full min-w-0",
                autoFit ? "whitespace-pre-wrap break-words" : "whitespace-nowrap overflow-hidden text-ellipsis",
                className
            )}
            style={{
                fontSize: fittedSize,
                ...(autoFit ? { overflowWrap: 'anywhere' } : {}),
                ...(isEditing ? {} : { cursor: 'pointer' }),
                ...(!value ? { color: '#d1d5db', fontStyle: 'italic' } : {}),
                ...style
            }}
        >
            {value || placeholder}
        </div>
    );
};

export const StampOverlay = ({ url, className }) => {
    const [base64, setBase64] = useState(null);

    useEffect(() => {
        if (!url) return;
        let isMounted = true;
        const fetchImage = async () => {
            const resolvedUrl = getImageUrl(url);
            try {
                const response = await fetch(resolvedUrl);
                if (!response.ok) throw new Error("Failed to fetch image");
                const blob = await response.blob();
                const reader = new FileReader();
                reader.onloadend = () => {
                    if (isMounted) setBase64(reader.result);
                };
                reader.readAsDataURL(blob);
            } catch (error) {
                console.error("Stamp fetch error:", error, resolvedUrl);
                // Fallback to a transparent 1x1 pixel instead of a broken URL to prevent html-to-image from failing/hanging
                if (isMounted) setBase64("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
            }
        };
        fetchImage();
        return () => { isMounted = false; };
    }, [url]);

    if (!base64) return null; // Wait for base64

    return (
        <div className={cn("absolute pointer-events-none opacity-80 mix-blend-multiply", className)}>
            <img src={base64} alt="Stamp" className="w-full h-full object-contain" />
        </div>
    );
};

/**
 * Resizable Table for Modals
 */
const normalizeWidths = (rawWidths, colCount) => {
    if (!colCount) return [];
    const arr = Array.isArray(rawWidths) ? rawWidths : [];
    return Array.from({ length: colCount }, (_, idx) => {
        const v = Number(arr[idx]);
        return Number.isFinite(v) && v > 0 ? v : 100;
    });
};

export const ResizableTable = ({ columns, data, onUpdateWidths, onUpdateData, onSearchProduct, colWidths: initialWidths, storageKey, className, isReadOnly = false }) => {
    const colCount = columns?.length || 0;
    const [widths, setWidths] = useState(() => normalizeWidths(initialWidths, colCount));
    const resizing = useRef(null);
    const widthsRef = useRef(widths);
    const tableRef = useRef(null);
    const onUpdateWidthsRef = useRef(onUpdateWidths);
    const storageKeyRef = useRef(storageKey);

    onUpdateWidthsRef.current = onUpdateWidths;
    storageKeyRef.current = storageKey;

    useEffect(() => {
        const normalized = normalizeWidths(initialWidths, colCount);
        setWidths(normalized);
        widthsRef.current = normalized;
    }, [initialWidths, colCount]);

    const startResizing = (idx, e) => {
        e.preventDefault();
        const currentWidths = normalizeWidths(widthsRef.current, colCount);
        resizing.current = {
            idx,
            startX: e.pageX,
            startWidth: currentWidths[idx],
            startWidths: [...currentWidths],
            latestWidths: [...currentWidths]
        };
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    };

    const handleMouseMove = (e) => {
        if (!resizing.current) return;
        const { idx, startX, startWidth, startWidths } = resizing.current;
        const diff = e.pageX - startX;

        // "좌우폭은 늘어나지 않고 안에서만 조정가능하게"
        if (idx < startWidths.length - 1) {
            const nextIdx = idx + 1;
            const startWidthNext = startWidths[nextIdx];

            const newW = Math.max(20, startWidth + diff);
            const actualDiff = newW - startWidth;
            const newWNext = Math.max(20, startWidthNext - actualDiff);

            const finalWidths = [...startWidths];
            finalWidths[idx] = startWidth + (startWidthNext - newWNext);
            finalWidths[nextIdx] = newWNext;

            resizing.current.latestWidths = finalWidths;
            widthsRef.current = finalWidths;
            setWidths(finalWidths);
        } else {
            const prevIdx = idx - 1;
            if (prevIdx >= 0) {
                const startWidthPrev = startWidths[prevIdx];
                const newW = Math.max(20, startWidth + diff);
                const actualDiff = newW - startWidth;
                const newWPrev = Math.max(20, startWidthPrev - actualDiff);

                const finalWidths = [...startWidths];
                finalWidths[idx] = startWidth + (startWidthPrev - newWPrev);
                finalWidths[prevIdx] = newWPrev;

                resizing.current.latestWidths = finalWidths;
                widthsRef.current = finalWidths;
                setWidths(finalWidths);
            }
        }
    };

    const handleMouseUp = () => {
        if (resizing.current && resizing.current.latestWidths) {
            if (onUpdateWidthsRef.current) {
                onUpdateWidthsRef.current(resizing.current.latestWidths);
            }
            if (storageKeyRef.current) {
                saveDocColWidths(storageKeyRef.current, resizing.current.latestWidths);
            }
        }
        resizing.current = null;
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
    };

    const handleDoubleClickResize = (idx, e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!tableRef.current || colCount <= 1) return;

        const desiredPx = measureDomColumnWidth(tableRef.current, idx, {
            padding: 16,
            minWidth: 26,
            maxWidth: 420
        });
        const tableWidthPx = tableRef.current.getBoundingClientRect().width || 0;
        const currentWidths = normalizeWidths(widthsRef.current, colCount);
        const nextWidths = computeRedistributedWidths(currentWidths, idx, desiredPx, tableWidthPx, 24);

        widthsRef.current = nextWidths;
        setWidths(nextWidths);
        if (onUpdateWidthsRef.current) {
            onUpdateWidthsRef.current(nextWidths);
        }
        if (storageKeyRef.current) {
            saveDocColWidths(storageKeyRef.current, nextWidths);
        }
    };

    const effectiveWidths = normalizeWidths(widths, colCount);
    const totalWidth = effectiveWidths.reduce((sum, w) => sum + w, 0);

    return (
        <div className="w-full max-w-full overflow-hidden border-t-2 border-b-2 border-black">
            <table ref={tableRef} className={cn("w-full border-collapse idf-resizable-table", className)} style={{ tableLayout: 'fixed' }}>
            <colgroup>
                {(columns || []).map((_, idx) => (
                    <col
                        key={idx}
                        style={{
                            width: totalWidth > 0
                                ? `${(effectiveWidths[idx] / totalWidth) * 100}%`
                                : undefined
                        }}
                    />
                ))}
            </colgroup>
            <thead>
                <tr className="font-bold border-b border-black" style={{ backgroundColor: '#f9fafb' }}>
                    {(columns || []).map((col, idx) => (
                        <th
                            key={idx}
                            className="border-r border-black last:border-0 relative p-1 text-xs break-words"
                            style={{
                                width: totalWidth > 0
                                    ? `${(effectiveWidths[idx] / totalWidth) * 100}%`
                                    : undefined
                            }}
                        >
                            <div className="flex flex-col items-center justify-center leading-tight">
                                <span>{col.label}</span>
                                {col.subLabel && <span className="text-[8px] font-normal uppercase">{col.subLabel}</span>}
                            </div>
                            <div
                                className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-400 z-10 hidden md:block idf-no-print"
                                onMouseDown={(e) => startResizing(idx, e)}
                                onDoubleClick={(e) => handleDoubleClickResize(idx, e)}
                                title="드래그: 너비 조절 / 더블클릭: 자동 맞춤"
                            />
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody>
                {(data || []).map((row, rIdx) => (
                    <tr key={rIdx} className="min-h-[2rem] h-auto border-b border-gray-100 last:border-0 hover:bg-[#f9fafb] idf-stack-row">
                        {columns.map((col, cIdx) => (
                            <td key={cIdx} data-label={col.label} className="border-r border-black last:border-0 p-0 text-center h-full relative group align-middle overflow-hidden">
                                <EditableText
                                    value={row[col.key]}
                                    onChange={(v) => onUpdateData(rIdx, col.key, v)}
                                    autoFit
                                    maxWidth={widths[cIdx]}
                                    className={cn("text-xs justify-center h-full", col.align === 'left' && "justify-start px-2", col.align === 'right' && "justify-end px-2")}
                                    isReadOnly={isReadOnly}
                                />
                                {!isReadOnly && col.key === 'name' && onSearchProduct && (
                                    <button 
                                        onClick={() => onSearchProduct(rIdx)}
                                        className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 bg-gray-100 hover:bg-gray-200 p-0.5 rounded text-[10px] transition-opacity idf-no-print"
                                    >
                                        찾기
                                    </button>
                                )}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
            <style>{`
                @media screen and (max-width: 768px) {
                    .idf-resizable-table { table-layout: auto !important; }
                    .idf-resizable-table thead { display: none !important; }
                    .idf-stack-row { 
                        display: flex !important; 
                        flex-direction: column !important; 
                        border: 1px solid #ddd !important; 
                        margin-bottom: 10px !important; 
                        padding: 10px !important;
                        border-radius: 8px !important;
                    }
                    .idf-stack-row td { 
                        display: flex !important; 
                        justify-content: space-between !important; 
                        align-items: center !important; 
                        border: none !important; 
                        width: 100% !important; 
                        padding: 6px 0 !important;
                        text-align: left !important;
                    }
                    .idf-stack-row td::before { 
                        content: attr(data-label); 
                        font-weight: bold; 
                        margin-right: 15px; 
                        color: #666;
                        font-size: 11px;
                        min-width: 80px;
                    }
                    .idf-stack-row td > div { justify-content: flex-end !important; text-align: right !important; }
                }
            `}</style>
        </table>
    </div>
    );
};
