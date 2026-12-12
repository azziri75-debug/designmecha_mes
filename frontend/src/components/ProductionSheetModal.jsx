import React, { useRef, useState, useEffect } from 'react';
import { jsPDF } from 'jspdf';
import { toPng } from 'html-to-image';
import { X, FileText, Printer, Save, Download, ArrowLeftRight } from 'lucide-react';
import api from '../lib/api';
import { printMultiPageAsImage, generateMultiPageA4PDF } from '../lib/printUtils';
import { EditableText, StampOverlay, ResizableTable } from './DocumentUtils';
import { cn, safeParseJSON } from '../lib/utils';
import {
    computeAutoFitColumnWidths,
    loadSavedDocColWidths,
    clearSavedDocColWidths
} from '../lib/tableAutoFit';

const PRODUCTION_STORAGE_KEY = 'production_sheet';
const PRODUCTION_COLUMNS = [
    { key: 'idx', label: 'NO', align: 'center' },
    { key: 'name', label: '공정명', align: 'left' },
    { key: 'course_label', label: '구분', align: 'center' },
    { key: 'partner_worker', label: '외주.구매/작업자', align: 'center' },
    { key: 'equipment', label: '배정장비', align: 'center' },
    { key: 'detail', label: '작업내용', align: 'left' },
    { key: 'start_date', label: '시작일', align: 'center' },
    { key: 'end_date', label: '종료일', align: 'center' },
    { key: 'note', label: '비고', align: 'left' },
];

/**
 * Production Page Component (A4 single page)
 */
const PageFrame = React.forwardRef(({ metadata, group, company, pageNum, totalPages, colWidths, onUpdateWidths, onUpdateData, groupIdx }, ref) => {
    const columns = PRODUCTION_COLUMNS;

    const tableData = (group.processes || []).map((proc, pIdx) => ({
        ...proc,
        idx: pIdx + 1,
        course_label: proc.course === 'INTERNAL' ? '사내' : '사외'
    }));

    // Fill empty rows
    while (tableData.length < 15) {
        tableData.push({ idx: "", name: "", course_label: "", partner_worker: "", equipment: "", detail: "", start_date: "", end_date: "", note: "" });
    }

    return (
        <div 
            ref={ref} 
            className="bg-white text-black flex flex-col shadow-none origin-top relative mb-8 last:mb-0 a4-paper-root" 
            style={{ 
                fontFamily: '"Malgun Gothic", sans-serif', 
                border: '1px solid #e5e7eb',
                width: '210mm',
                maxWidth: '210mm',
                minWidth: '210mm',
                minHeight: '297mm',
                margin: '0 auto',
                background: 'white',
                boxSizing: 'border-box',
                flexShrink: 0,
                overflowX: 'hidden',
                overflowY: 'visible',
                padding: '15mm'
            }}
        >
            {/* Header Area */}
            <div className="flex justify-center py-4 border-b-2 border-black mb-6">
                <h1 className="text-3xl font-bold tracking-[0.5em] pl-[0.5em] text-center whitespace-nowrap">
                    생산관리시트
                </h1>
            </div>

            <div className="flex justify-between items-start border-b border-black pb-2 mb-4 text-[11px] font-bold">
                <div className="space-y-1">
                    <p>수주/생산번호 : <span style={{ color: '#1d4ed8' }}>{metadata.order_no}</span></p>
                    <p>발주 거래처 : <span style={{ color: '#1d4ed8' }}>{metadata.partner_name}</span></p>
                    <p className="uppercase tracking-widest font-normal" style={{ fontSize: '9px', color: '#d1d5db' }}>DESIGNMECHA PRODUCTION MANAGEMENT</p>
                </div>
                <div className="text-right space-y-1">
                    <h2 className="text-lg font-bold">{company?.name || '디자인메카'}</h2>
                    <p>수주일 : <span>{metadata.order_date}</span></p>
                    <p>납기일 : <span>{metadata.delivery_date}</span></p>
                </div>
            </div>

            {/* Product Summary */}
            <div className="border-2 border-black mb-4">
                <div className="p-2 border-b border-black flex justify-between font-bold text-[11px]" style={{ backgroundColor: '#f3f4f6' }}>
                    <span className="flex-1">[품명] {group.product_name}</span>
                    <span className="flex-1 text-center font-mono">[규격] {group.product_spec}</span>
                    <span className="w-24 text-right">[수량] {group.quantity} EA</span>
                </div>
            </div>

            {/* Table Area - Width Adjusted for 190mm inner width */}
            <div className="w-full">
                <ResizableTable
                    columns={columns}
                    data={tableData}
                    colWidths={colWidths}
                    storageKey={PRODUCTION_STORAGE_KEY}
                    onUpdateWidths={onUpdateWidths}
                    onUpdateData={(rIdx, key, val) => onUpdateData(groupIdx, rIdx, key, val)}
                    className="text-[9px]"
                />
            </div>

            {/* Empty space pusher */}
            <div className="flex-1"></div>

            {/* Footer */}
            <div className="mt-4 flex justify-between items-end shrink-0" style={{ fontSize: '9px', color: '#9ca3af' }}>
                <span>Page {pageNum} of {totalPages}</span>
                <span className="font-bold uppercase tracking-widest leading-none">{company?.name || '디자인메카'}</span>
            </div>
        </div>
    );
});

const ProductionSheetModal = ({ isOpen, onClose, plan, onSave }) => {
    const [company, setCompany] = useState(null);
    const [saving, setSaving] = useState(false);

    // Initial widths for the 9 columns - Fine-tuned to sum up to approx 718px (190mm)
    const [colWidths, setColWidths] = useState([30, 80, 40, 110, 80, 150, 70, 70, 80]);

    const [metadata, setMetadata] = useState({
        order_no: "",
        partner_name: "",
        order_date: "",
        delivery_date: "",
        groups: []
    });

    const pageRefs = useRef([]);

    useEffect(() => {
        if (isOpen && plan) {
            fetchCompany();
            initializeData();
        }
    }, [isOpen, plan]);

    useEffect(() => {
        const handleBefore = () => { if (isOpen) document.body.classList.add('a4-print-mode'); };
        const handleAfter = () => { document.body.classList.remove('a4-print-mode'); };
        window.addEventListener('beforeprint', handleBefore);
        window.addEventListener('afterprint', handleAfter);
        return () => {
            window.removeEventListener('beforeprint', handleBefore);
            window.removeEventListener('afterprint', handleAfter);
            document.body.classList.remove('a4-print-mode');
        };
    }, [isOpen]);

    const fetchCompany = async () => {
        try {
            const res = await api.get('/basics/company');
            setCompany(res.data);
        } catch (err) { console.error('Failed to fetch company', err); }
    };

    const initializeData = () => {
        if (!plan) return;

        const groupedMap = new Map();
        const sortedItems = [...(plan.items || [])].sort((a, b) => a.sequence - b.sequence);

        sortedItems.forEach(item => {
            const pid = item.product_id;
            if (!groupedMap.has(pid)) {
                groupedMap.set(pid, {
                    product_id: pid,
                    product_name: item.product?.name || item.process_name,
                    product_spec: item.product?.specification || item.product?.code || "",
                    quantity: item.quantity,
                    processes: []
                });
            }
            groupedMap.get(pid).processes.push({
                sequence: item.sequence,
                name: item.process_name,
                course: item.course_type,
                partner_worker: item.partner_name || item.worker?.name || "-",
                equipment: item.equipment?.code || item.work_center || "-",
                detail: item.note || "",
                start_date: item.start_date || "-",
                end_date: item.end_date || "-",
                status: item.status,
                note: ""
            });
        });

        const groups = Array.from(groupedMap.values());

        let savedColWidths;
        try {
            if (plan.sheet_metadata) {
                const sm = safeParseJSON(plan.sheet_metadata, {});
                if (
                    Array.isArray(sm.colWidths) &&
                    sm.colWidths.length === 9 &&
                    sm.colWidths.every((n) => Number(n) > 0)
                ) {
                    savedColWidths = sm.colWidths;
                }
            }
        } catch (e) { }

        const allRows = groups.flatMap(g =>
            (g.processes || []).map((proc, pIdx) => ({
                ...proc,
                idx: pIdx + 1,
                course_label: proc.course === 'INTERNAL' ? '사내' : '사외'
            }))
        );
        const autoWidths = computeAutoFitColumnWidths(PRODUCTION_COLUMNS, allRows, {
            totalWidth: 710,
            minColWidth: 26
        });
        const localColWidths = loadSavedDocColWidths(PRODUCTION_STORAGE_KEY, PRODUCTION_COLUMNS.length);

        if (savedColWidths) {
            setColWidths(savedColWidths);
        } else if (localColWidths) {
            setColWidths(localColWidths);
        } else {
            setColWidths(autoWidths);
        }

        setMetadata(prev => ({
            ...prev,
            order_no: plan.order?.order_no || plan.stock_production?.production_no || "PLAN-" + plan.id,
            partner_name: plan.order?.partner?.name || "사내 생산",
            order_date: plan.order?.order_date || plan.plan_date || "-",
            delivery_date: plan.order?.delivery_date || plan.target_date || "-",
            groups: groups
        }));
    };

    const handleAutoFitColumns = () => {
        const allRows = (metadata.groups || []).flatMap(g =>
            (g.processes || []).map((proc, pIdx) => ({
                ...proc,
                idx: pIdx + 1,
                course_label: proc.course === 'INTERNAL' ? '사내' : '사외'
            }))
        );
        const autoWidths = computeAutoFitColumnWidths(PRODUCTION_COLUMNS, allRows, {
            totalWidth: 710,
            minColWidth: 26
        });
        clearSavedDocColWidths(PRODUCTION_STORAGE_KEY);
        setColWidths(autoWidths);
    };

    const handleUpdateData = (gIdx, rIdx, key, val) => {
        const newGroups = [...metadata.groups];
        if (newGroups[gIdx].processes[rIdx]) {
            newGroups[gIdx].processes[rIdx][key] = val;
        }
        setMetadata(prev => ({ ...prev, groups: newGroups }));
    };

    // 인쇄 전용 창 방식 - 메뉴/스크롤 배경 없이 A4만 인쇄
    const handlePrintWindow = async () => {
        await printMultiPageAsImage(pageRefs.current, { title: '생산관리시트', orientation: 'portrait' });
    };

    const generatePDF = async (action = 'save') => {
        if (pageRefs.current.length === 0) return;
        setSaving(true);
        try {
            const partnerName = plan.order?.partner?.name || '사내생산';
            const groups = metadata.groups || [];
            const firstItemName = groups[0]?.product_name || '품명';
            const extraCount = groups.length > 1 ? ` 외 ${groups.length - 1}건` : '';
            const date = plan.plan_date || '날짜';
            const fileName = `생산관리시트-${partnerName}-${firstItemName}${extraCount}-${date}.pdf`;
            const blob = await generateMultiPageA4PDF(pageRefs.current, {
                fileName,
                orientation: 'portrait',
                action: 'blob',
                pixelRatio: 3
            });

            if (action === 'download') {
                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url; a.download = fileName; a.click();
            } else {
                const file = new File([blob], fileName, { type: 'application/pdf' });
                const formData = new FormData();
                formData.append('file', file);
                const uploadRes = await api.post('/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });

                const currentAttachments = safeParseJSON(plan.attachment_file, []);
                const newAttachments = [...(Array.isArray(currentAttachments) ? currentAttachments : []), { name: uploadRes.data.filename, url: uploadRes.data.url }];

                await api.put(`/production/plans/${plan.id}`, { attachment_file: newAttachments, sheet_metadata: { colWidths } });
                alert('저장 및 첨부되었습니다.');
                if (onSave) onSave();
                onClose();
            }
        } catch (err) {
            console.error(err);
            alert('PDF 생성 실패: ' + err.message);
        } finally { setSaving(false); }
    };

    pageRefs.current = [];

    if (!isOpen || !plan) return null;

    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 overflow-y-auto">
            <div className="bg-gray-900 w-full max-w-5xl rounded-xl shadow-2xl flex flex-col h-[95vh]">
                <div className="flex items-center justify-between p-4 border-b border-gray-700">
                    <h3 className="text-white font-bold flex items-center gap-2">생산관리시트 편집 ({metadata.groups.length} 페이지)</h3>
                    <div className="flex items-center gap-2 text-[11px] text-gray-400 mr-4 italic">
                        * 표 선을 드래그하거나 더블클릭하여 간격을 조절할 수 있습니다.
                    </div>
                    <div className="flex items-center gap-2">
                        <button onClick={handleAutoFitColumns} title="내용에 맞게 표 칸 너비 자동 맞춤" className="bg-slate-700 hover:bg-slate-600 text-white px-3 py-1.5 rounded-lg text-sm font-medium transition-colors shadow-lg flex items-center gap-1.5"><ArrowLeftRight className="w-4 h-4" /> 칸 자동맞춤</button>
                        <button onClick={handlePrintWindow} className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-1.5 rounded-lg text-sm font-medium transition-colors shadow-lg flex items-center gap-1"><Printer className="w-4 h-4" /> 인쇄</button>
                        <button onClick={() => generatePDF('save')} disabled={saving} className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-1.5 rounded-lg text-sm font-medium transition-colors shadow-lg flex items-center gap-1"><Save className="w-4 h-4" /> {saving ? '처리 중...' : 'PDF 저장 및 첨부'}</button>
                        <button onClick={onClose} className="text-gray-400 hover:text-white p-2 flex items-center justify-center"><X className="w-6 h-6" /></button>
                    </div>
                </div>

                <div className="flex-1 overflow-auto bg-[#525659] p-8 space-y-8">
                    {(metadata.groups || []).map((group, idx) => (
                        <PageFrame
                            key={idx}
                            ref={el => pageRefs.current[idx] = el}
                            metadata={metadata}
                            group={group}
                            company={company}
                            pageNum={idx + 1}
                            totalPages={metadata.groups.length}
                            colWidths={colWidths}
                            onUpdateWidths={setColWidths}
                            onUpdateData={handleUpdateData}
                            groupIdx={idx}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
};

export default ProductionSheetModal;
