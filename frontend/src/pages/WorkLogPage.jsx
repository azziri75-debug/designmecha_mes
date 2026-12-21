import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Box, Typography, Button, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, IconButton, Collapse, TextField, Select, MenuItem, FormControl, InputLabel } from '@mui/material';
import { Add as AddIcon, Edit as EditIcon, Delete as DeleteIcon, KeyboardArrowDown, KeyboardArrowUp, AttachFile as AttachFileIcon, TrendingUp as PerformanceIcon, List as ListIcon, Save as SaveIcon } from '@mui/icons-material';
import { Download as DownloadIcon } from 'lucide-react';
import * as XLSX from 'xlsx';
import { format } from 'date-fns';
import { applyNumberFormatToSheet } from '../lib/excelUtils';
import api from '../lib/api';
import useSSE from '../hooks/useSSE';
import { cn, safeParseJSON } from '../lib/utils';
import ResizableTable from '../components/ResizableTable';
import LoadMoreFooter from '../components/LoadMoreFooter';
import WorkLogModal from '../components/WorkLogModal';
import FileViewerModal from '../components/FileViewerModal';
import { Tabs, Tab } from '@mui/material';

const Card = ({ children, className }) => (
    <div className={cn("bg-gray-800 rounded-xl border border-gray-700", className)}>
        {children}
    </div>
);



const LOG_COLS = [
    { key: 'expand', label: '', width: 50, noResize: true },
    { key: 'date', label: '작업일자', width: 120 },
    { key: 'worker', label: '작성자', width: 120 },
    { key: 'count', label: '세부 작업 수', width: 120 },
    { key: 'note', label: '비고', width: 300 },
    { key: 'actions', label: '관리', width: 100, noResize: true },
];

const PERF_COLS = [
    { key: 'expand', label: '', width: 50, noResize: true },
    { key: 'worker', label: '작업자', width: 180 },
    { key: 'cost', label: '누적 공정비용 (실적)', width: 250 },
    { key: 'days', label: '작업 일수', width: 120 },
    { key: 'note', label: '비고', width: 250 },
];

const getMonthDateRange = (year, month) => {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const end = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { start, end };
};

const WorkLogPage = () => {
    const [workLogs, setWorkLogs] = useState([]);
    const [modalOpen, setModalOpen] = useState(false);
    const [selectedLog, setSelectedLog] = useState(null);

    const [staffList, setStaffList] = useState([]);

    // Filters (default: current month)
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    const initialRange = getMonthDateRange(currentYear, currentMonth);
    const [filterMode, setFilterMode] = useState('month'); // 'all' | 'month'
    const [filterYear, setFilterYear] = useState(currentYear);
    const [filterMonth, setFilterMonth] = useState(currentMonth);
    const [startDate, setStartDate] = useState(initialRange.start);
    const [endDate, setEndDate] = useState(initialRange.end);
    const [selectedWorker, setSelectedWorker] = useState('');

    // 년/월 변경 시 startDate/endDate 자동 계산
    const applyMonthFilter = (year, month) => {
        const { start, end } = getMonthDateRange(year, month);
        setStartDate(start);
        setEndDate(end);
    };

    // File Viewer
    const [fileViewerOpen, setFileViewerOpen] = useState(false);
    const [currentFilesToView, setCurrentFilesToView] = useState([]);

    const LOGS_PAGE_SIZE = 50;

    const [tabValue, setTabValue] = useState(0);
    const [performanceData, setPerformanceData] = useState([]);
    const [loadingLogs, setLoadingLogs] = useState(true);
    const [loadingMoreLogs, setLoadingMoreLogs] = useState(false);
    const [hasMoreLogs, setHasMoreLogs] = useState(false);
    const [loadingPerf, setLoadingPerf] = useState(false);
    const [logDetailsCache, setLogDetailsCache] = useState({});
    const [loadingDetailIds, setLoadingDetailIds] = useState({});
    const logsAbortRef = useRef(null);

    const fetchWorkLogs = useCallback(async ({ append = false } = {}) => {
        if (logsAbortRef.current) logsAbortRef.current.abort();
        const controller = new AbortController();
        logsAbortRef.current = controller;

        const skip = append ? workLogs.length : 0;
        if (append) {
            setLoadingMoreLogs(true);
        } else {
            setLoadingLogs(true);
            setLogDetailsCache({});
        }
        try {
            const params = {
                lite: true,
                skip,
                limit: LOGS_PAGE_SIZE,
            };
            if (startDate) params.start_date = startDate;
            if (endDate) params.end_date = endDate;
            if (selectedWorker) params.worker_id = selectedWorker;

            const response = await api.get('/production/work-logs', {
                params,
                signal: controller.signal,
            });
            const list = Array.isArray(response.data) ? response.data : [];
            setHasMoreLogs(list.length === LOGS_PAGE_SIZE);
            if (append) {
                setWorkLogs(prev => {
                    const seen = new Set(prev.map(l => l.id));
                    return [...prev, ...list.filter(l => !seen.has(l.id))];
                });
            } else {
                setWorkLogs(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch work logs", error);
        } finally {
            if (append) setLoadingMoreLogs(false);
            else setLoadingLogs(false);
        }
    }, [startDate, endDate, selectedWorker, workLogs.length]);

    const loadWorkLogDetail = useCallback(async (logId) => {
        if (logDetailsCache[logId]) return logDetailsCache[logId];
        setLoadingDetailIds(prev => ({ ...prev, [logId]: true }));
        try {
            const res = await api.get(`/production/work-logs/${logId}`);
            setLogDetailsCache(prev => ({ ...prev, [logId]: res.data }));
            return res.data;
        } catch (error) {
            console.error("Failed to fetch work log detail", error);
            return null;
        } finally {
            setLoadingDetailIds(prev => {
                const next = { ...prev };
                delete next[logId];
                return next;
            });
        }
    }, [logDetailsCache]);

    const fetchStaffList = async () => {
        try {
            const response = await api.get('/basics/staff/');
            setStaffList(response.data);
        } catch (error) {
            console.error("Failed to fetch staff list", error);
        }
    };

    const fetchPerformanceData = useCallback(async () => {
        setLoadingPerf(true);
        try {
            const params = new URLSearchParams();
            if (startDate) params.append('start_date', startDate);
            if (endDate) params.append('end_date', endDate);
            if (selectedWorker) params.append('worker_id', selectedWorker);

            const response = await api.get(`/production/performance/workers?${params.toString()}`);
            setPerformanceData(response.data);
        } catch (error) {
            console.error("Failed to fetch performance data", error);
        } finally {
            setLoadingPerf(false);
        }
    }, [startDate, endDate, selectedWorker]);

    useEffect(() => {
        fetchStaffList();
        return () => {
            if (logsAbortRef.current) logsAbortRef.current.abort();
        };
    }, []);

    useEffect(() => {
        fetchWorkLogs({ append: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [startDate, endDate, selectedWorker]);

    useEffect(() => {
        if (tabValue === 1) {
            fetchPerformanceData();
        }
    }, [tabValue, fetchPerformanceData]);

    // SSE: 작업일지 등록/수정 시 활성 탭 목록 자동 갱신
    useSSE((eventType) => {
        if (eventType === 'production_updated') {
            fetchWorkLogs({ append: false });
            if (tabValue === 1) fetchPerformanceData();
        }
    });

    const filteredLogs = workLogs;

    const handleViewFiles = (files) => {
        let parsedFiles = files;
        if (typeof files === 'string') {
            try {
                parsedFiles = safeParseJSON(files, []);
            } catch (e) {
                console.error("Failed to parse attachment files", e);
                parsedFiles = [];
            }
        }
        if (parsedFiles && parsedFiles.length > 0) {
            setCurrentFilesToView(parsedFiles);
            setFileViewerOpen(true);
        }
    };

    const handleCreateClick = () => {
        setSelectedLog(null);
        setModalOpen(true);
    };

    const handleEditClick = async (log) => {
        const fullLog = await loadWorkLogDetail(log.id);
        setSelectedLog(fullLog || log);
        setModalOpen(true);
    };

    const handleDeleteClick = async (id) => {
        if (!window.confirm("정말로 이 작업일지를 삭제하시겠습니까?")) return;
        try {
            await api.delete(`/production/work-logs/${id}`);
            alert('삭제되었습니다.');
            fetchWorkLogs({ append: false });
            if (tabValue === 1) fetchPerformanceData();
        } catch (error) {
            console.error("Failed to delete work log", error);
            alert('삭제 실패: ' + (error.response?.data?.detail || error.message));
        }
    };

    const handleSuccess = () => {
        fetchWorkLogs({ append: false });
        if (tabValue === 1) fetchPerformanceData();
    };

    const handleDownloadExcel = async () => {
        if (performanceData.length === 0) {
            alert('다운로드할 실적 데이터가 없습니다.');
            return;
        }
        try {
            // 모든 작업자 상세 실적을 병렬 조회
            const params = new URLSearchParams();
            if (startDate) params.append('start_date', startDate);
            if (endDate) params.append('end_date', endDate);
            const qs = params.toString();

            const allDetails = [];
            const results = await Promise.all(
                performanceData.map(w =>
                    api.get(`/production/performance/workers/${w.worker_id}/details${qs ? '?' + qs : ''}`)
                        .then(res => res.data.map(item => ({ ...item, _worker_name: w.worker_name })))
                )
            );
            results.forEach(rows => allDetails.push(...rows));

            const headers = [
                '작업일자', '작업자', '수주/재고번호', '고객사',
                '수주일', '납기일', '품명', '규격', '공정명',
                '양품수량', '공정단가', '합계금액'
            ];

            const body = allDetails.map(item => {
                const plan = item.plan_item?.plan;
                let orderNo = '-';
                if (plan?.order?.order_no) orderNo = `[수주] ${plan.order.order_no}`;
                else if (plan?.stock_production?.production_no) orderNo = `[재고] ${plan.stock_production.production_no}`;
                else if (plan?.stock_production_order?.order_no) orderNo = `[재고] ${plan.stock_production_order.order_no}`;
                const partner = plan?.order?.partner?.name
                    || plan?.stock_production?.partner?.name
                    || plan?.stock_production_order?.partner?.name
                    || '-';
                const qty = item.good_quantity || 0;
                const price = item.unit_price || 0;
                return [
                    item.work_log?.work_date || '-',
                    item._worker_name || '-',
                    orderNo,
                    partner,
                    plan?.order?.order_date || (plan?.stock_production ? '재고생산' : '-'),
                    plan?.order?.delivery_date || '-',
                    item.plan_item?.product?.name || '-',
                    item.plan_item?.product?.specification || '-',
                    item.plan_item?.process_name || '-',
                    qty,
                    price,
                    qty * price,
                ];
            });

            // 합계 행
            const totalAmt = body.reduce((s, r) => s + (r[11] || 0), 0);
            body.push(['합계', '', '', '', '', '', '', '', '', '', '', totalAmt]);

            const dateLabel = startDate && endDate
                ? `${startDate}~${endDate}`
                : format(new Date(), 'yyyy-MM');
            const title = [`실적관리 (${dateLabel})`];

            const ws = XLSX.utils.aoa_to_sheet([title, [], headers, ...body]);
            applyNumberFormatToSheet(ws, { colIndices: [9, 10, 11], startRow: 3 });
            ws['!cols'] = [110,80,130,110,90,90,150,130,110,70,90,110].map(w => ({ wch: Math.round(w / 7) }));
            ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: headers.length - 1 } }];

            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, '실적관리');
            XLSX.writeFile(wb, `실적관리_${dateLabel.replace(/[~:]/g, '_')}.xlsx`);
        } catch (e) {
            console.error(e);
            alert('엑셀 다운로드 실패: ' + (e?.message || ''));
        }
    };

    return (
        <div className="space-y-6">
            {/* Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-700 print-safe-area">
                <div className="flex gap-2">
                    {['작업일지 목록', '실적 관리 (작업자별)'].map((label, index) => (
                        <button
                            key={index}
                            className={cn(
                                "px-4 py-2 text-sm font-medium transition-colors relative flex items-center gap-2",
                                tabValue === index ? "text-blue-400" : "text-gray-400 hover:text-gray-300"
                            )}
                            onClick={() => setTabValue(index)}
                        >
                            {index === 0 ? <ListIcon fontSize="small" /> : <PerformanceIcon fontSize="small" />}
                            {label}
                            {tabValue === index && (
                                <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-400" />
                            )}
                        </button>
                    ))}
                </div>
                <button
                    onClick={handleCreateClick}
                    className="mb-1.5 flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors no-print"
                >
                    <AddIcon fontSize="small" />
                    새 작업일지 등록
                </button>
            </div>

            <Card className="p-4 flex flex-wrap gap-4 items-end mb-4 print-safe-area">
                {/* 기간 선택 */}
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">검색 기간</label>
                    <div className="flex gap-2">
                        <button
                            onClick={() => { setFilterMode('all'); setStartDate(''); setEndDate(''); }}
                            className={`px-3 py-2 rounded text-sm h-[38px] font-medium border transition-colors ${
                                filterMode === 'all'
                                    ? 'bg-blue-600 text-white border-blue-500'
                                    : 'bg-gray-700 text-gray-300 border-gray-600 hover:bg-gray-600'
                            }`}
                        >
                            전체기간
                        </button>
                        <button
                            onClick={() => { setFilterMode('month'); applyMonthFilter(filterYear, filterMonth); }}
                            className={`px-3 py-2 rounded text-sm h-[38px] font-medium border transition-colors ${
                                filterMode === 'month'
                                    ? 'bg-blue-600 text-white border-blue-500'
                                    : 'bg-gray-700 text-gray-300 border-gray-600 hover:bg-gray-600'
                            }`}
                        >
                            년/월 선택
                        </button>
                    </div>
                </div>
                {filterMode === 'month' && (
                    <>
                        <div className="space-y-1">
                            <label className="text-xs text-gray-400">년도</label>
                            <select
                                value={filterYear}
                                onChange={(e) => {
                                    const y = Number(e.target.value);
                                    setFilterYear(y);
                                    applyMonthFilter(y, filterMonth);
                                }}
                                className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px] outline-none focus:border-blue-500"
                            >
                                {Array.from({ length: 6 }, (_, i) => new Date().getFullYear() - 2 + i).map(y => (
                                    <option key={y} value={y}>{y}년</option>
                                ))}
                            </select>
                        </div>
                        <div className="space-y-1">
                            <label className="text-xs text-gray-400">월</label>
                            <select
                                value={filterMonth}
                                onChange={(e) => {
                                    const m = Number(e.target.value);
                                    setFilterMonth(m);
                                    applyMonthFilter(filterYear, m);
                                }}
                                className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px] outline-none focus:border-blue-500"
                            >
                                {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
                                    <option key={m} value={m}>{m}월</option>
                                ))}
                            </select>
                        </div>
                    </>
                )}
                <div className="flex-1 min-w-[200px] space-y-1">
                    <label className="text-xs text-gray-400">작업자</label>
                    <select
                        value={selectedWorker}
                        onChange={(e) => setSelectedWorker(e.target.value)}
                        className="w-full bg-gray-700 border-gray-600 outline-none focus:border-blue-500 rounded text-white px-3 py-2 text-sm h-[38px]"
                    >
                        <option value="">전체 작업자</option>
                        {staffList.filter(s => s.is_active).map(staff => (
                            <option key={staff.id} value={staff.id}>{staff.name}</option>
                        ))}
                    </select>
                </div>
                <button
                    onClick={() => {
                        const today = new Date();
                        const y = today.getFullYear();
                        const m = today.getMonth() + 1;
                        setFilterMode('month');
                        setFilterYear(y);
                        setFilterMonth(m);
                        applyMonthFilter(y, m);
                        setSelectedWorker('');
                    }}
                    className="px-4 py-2 bg-gray-700 hover:bg-gray-600 text-gray-200 rounded text-sm h-[38px] transition-colors font-medium border border-gray-600"
                >
                    초기화
                </button>
            </Card>

            <Card className="p-0 overflow-hidden min-h-[500px]">
                <div className="overflow-x-auto p-3">
                    {tabValue === 0 ? (
                        <>
                            <ResizableTable
                                columns={LOG_COLS}
                                className="w-full text-left text-sm"
                                theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                                thClassName="px-4 py-3"
                            >
                                {loadingLogs ? (
                                    <tr><td colSpan={LOG_COLS.length} className="px-4 py-12 text-center text-gray-400 animate-pulse">데이터 로딩 중...</td></tr>
                                ) : filteredLogs.length === 0 ? (
                                    <tr><td colSpan={LOG_COLS.length} className="px-4 py-12 text-center text-gray-500">등록된 (또는 검색된) 작업일지가 없습니다.</td></tr>
                                ) : (
                                    filteredLogs.map(log => (
                                        <WorkLogRow
                                            key={log.id}
                                            log={log}
                                            detailLog={logDetailsCache[log.id]}
                                            loadingDetail={!!loadingDetailIds[log.id]}
                                            onLoadDetail={() => loadWorkLogDetail(log.id)}
                                            onEdit={() => handleEditClick(log)}
                                            onDelete={() => handleDeleteClick(log.id)}
                                        />
                                    ))
                                )}
                            </ResizableTable>
                            {!loadingLogs && (
                                <LoadMoreFooter
                                    hasMore={hasMoreLogs}
                                    loadingMore={loadingMoreLogs}
                                    onLoadMore={() => fetchWorkLogs({ append: true })}
                                    loadedCount={filteredLogs.length}
                                />
                            )}
                        </>
                    ) : (
                        <>
                            <div className="flex justify-end mb-3">
                                <button
                                    onClick={handleDownloadExcel}
                                    className="flex items-center gap-2 px-4 py-2 bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg text-sm font-medium transition-colors shadow"
                                >
                                    <DownloadIcon size={15} />
                                    엑셀 다운로드
                                </button>
                            </div>
                            <PerformanceManagementList
                                data={performanceData}
                                loading={loadingPerf}
                                onUpdate={() => { fetchPerformanceData(); fetchWorkLogs(); }}
                                startDate={startDate}
                                endDate={endDate}
                            />
                        </>
                    )}
                </div>
            </Card>

            {modalOpen && (
                <WorkLogModal
                    isOpen={modalOpen}
                    onClose={() => setModalOpen(false)}
                    log={selectedLog}
                    onSuccess={handleSuccess}
                />
            )}
        </div>
    );
};

const WorkLogRow = ({ log, detailLog, loadingDetail, onLoadDetail, onEdit, onDelete }) => {
    const [open, setOpen] = useState(false);
    const [fileViewerOpen, setFileViewerOpen] = useState(false);
    const [currentFiles, setCurrentFiles] = useState([]);

    const displayLog = detailLog || log;
    const itemCount = log.item_count ?? displayLog.items?.length ?? 0;

    const handleToggle = () => {
        const nextOpen = !open;
        setOpen(nextOpen);
        if (nextOpen && !detailLog && itemCount > 0) {
            onLoadDetail?.();
        }
    };

    const openFiles = (rawFiles) => {
        let files = rawFiles;
        if (typeof rawFiles === 'string') {
            try { files = JSON.parse(rawFiles); } catch { files = []; }
        }
        if (Array.isArray(files) && files.length > 0) {
            setCurrentFiles(files);
            setFileViewerOpen(true);
        }
    };

    return (
        <React.Fragment>
            <tr 
                className={cn(
                    "hover:bg-gray-800/40 transition-colors cursor-pointer select-none divide-x divide-gray-700/30 text-gray-300",
                    open && "bg-gray-800/30"
                )}
                onClick={handleToggle}
            >
                <td className="px-4 py-4 w-[50px] text-center">
                    <IconButton size="small" onClick={(e) => { e.stopPropagation(); handleToggle(); }}>
                        {open ? <KeyboardArrowUp /> : <KeyboardArrowDown />}
                    </IconButton>
                </td>
                <td className="px-4 py-4 font-bold text-gray-200">{log.work_date}</td>
                <td className="px-4 py-4 text-gray-300">{log.worker?.name || '<미지정>'}</td>
                <td className="px-4 py-4 font-semibold text-blue-400">{itemCount}건</td>
                <td className="px-4 py-4">
                    <span className="truncate max-w-[300px]" title={log.note}>{log.note || '-'}</span>
                </td>
                <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                    <div className="flex gap-1 justify-center">
                        <IconButton size="small" color="primary" onClick={onEdit} title="수정">
                            <EditIcon fontSize="small" />
                        </IconButton>
                        <IconButton size="small" color="error" onClick={onDelete} title="삭제">
                            <DeleteIcon fontSize="small" />
                        </IconButton>
                    </div>
                </td>
            </tr>
            {open && (
                <tr className="bg-gray-800/50">
                    <td colSpan={LOG_COLS.length} className="p-0 border-none">
                        <Collapse in={open} timeout="auto" unmountOnExit>
                            <div className="p-4 bg-gray-900 rounded-lg border border-gray-700 mx-4 my-2">
                                <h4 className="text-sm font-semibold mb-2 text-gray-300">세부 작업 내역</h4>
                                <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded-md">
                                    <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                        <tr>
                                            <th className="px-3 py-2">수주/재고번호</th>
                                            <th className="px-3 py-2">고객사</th>
                                            <th className="px-3 py-2">수주일/납기일</th>
                                            <th className="px-3 py-2">품명</th>
                                            <th className="px-3 py-2">규격</th>
                                            <th className="px-3 py-2">공정명</th>
                                            <th className="px-3 py-2 text-right">양품</th>
                                            <th className="px-3 py-2 text-right">불량</th>
                                            <th className="px-3 py-2 text-center">첨부</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-700 text-gray-300">
                                        {loadingDetail ? (
                                            <tr><td colSpan={9} className="px-3 py-8 text-center text-gray-400 animate-pulse">세부 작업 내역을 불러오는 중...</td></tr>
                                        ) : (!displayLog.items || displayLog.items.length === 0) ? (
                                            <tr><td colSpan={9} className="px-3 py-8 text-center text-gray-500">세부 작업 내역이 없습니다.</td></tr>
                                        ) : (
                                            displayLog.items.map(item => {
                                                const isInternal = !item.plan_item_id && !item.plan_item;
                                                const attachFiles = (() => {
                                                    // 공정별 첨부(item.attachment_file) 우선, 없으면 WorkLog 헤더(log.attachment_file) fallback
                                                    const raw = item.attachment_file || log.attachment_file;
                                                    if (!raw) return [];
                                                    if (Array.isArray(raw)) return raw;
                                                    try { return JSON.parse(raw); } catch { return []; }
                                                })();
                                                const hasFile = attachFiles.length > 0;

                                                if (isInternal) {
                                                    return (
                                                        <tr key={item.id} className="hover:bg-gray-700/40 bg-green-950/30">
                                                            <td className="px-3 py-2">
                                                                <span className="text-green-400 font-bold text-[0.7rem] bg-green-900/40 px-1.5 py-0.5 rounded">내부작업</span>
                                                            </td>
                                                            <td className="px-3 py-2 text-gray-400">-</td>
                                                            <td className="px-3 py-2 text-gray-400">-</td>
                                                            <td className="px-3 py-2 font-bold text-green-300" colSpan={2}>
                                                                🔧 {item.note || '-'}
                                                            </td>
                                                            <td className="px-3 py-2 text-gray-400">-</td>
                                                            <td className="px-3 py-2 text-right font-bold text-green-400">{item.good_quantity}</td>
                                                            <td className="px-3 py-2 text-right text-gray-500">-</td>
                                                            <td className="px-3 py-2 text-center">
                                                                {hasFile && (
                                                                    <IconButton size="small" color="info" onClick={() => openFiles(attachFiles)} title="첨부파일 보기">
                                                                        <AttachFileIcon fontSize="small" />
                                                                    </IconButton>
                                                                )}
                                                            </td>
                                                        </tr>
                                                    );
                                                }

                                                const plan = item.plan_item?.plan;
                                                let orderNo = '-';
                                                if (plan?.order?.order_no) {
                                                    orderNo = `[수주] ${plan.order.order_no}`;
                                                } else if (plan?.stock_production?.production_no) {
                                                    orderNo = `[재고] ${plan.stock_production.production_no}`;
                                                }

                                                const partnerName = plan?.order?.partner?.name
                                                    || plan?.stock_production?.partner?.name
                                                    || '-';
                                                return (
                                                    <tr key={item.id} className="hover:bg-gray-700/40">
                                                        <td className="px-3 py-2">{orderNo}</td>
                                                        <td className="px-3 py-2">{partnerName}</td>
                                                        <td className="px-3 py-2 text-[0.7rem] leading-tight">
                                                            {plan?.order?.order_date ? (
                                                                <div>
                                                                    <div>오더: {plan.order.order_date}</div>
                                                                    <div className="text-blue-700">납기: {plan.order.delivery_date || '-'}</div>
                                                                </div>
                                                            ) : (plan?.stock_production ? '재고생산' : '-')}
                                                        </td>
                                                        <td className="px-3 py-2 font-bold">{item.plan_item?.product?.name || '-'}</td>
                                                        <td className="px-3 py-2 text-gray-400">{item.plan_item?.product?.specification || '-'}</td>
                                                        <td className="px-3 py-2">{item.plan_item?.process_name || '-'}</td>
                                                        <td className="px-3 py-2 text-right font-bold text-green-700">{item.good_quantity}</td>
                                                        <td className="px-3 py-2 text-right font-bold text-red-600">{item.bad_quantity}</td>
                                                        <td className="px-3 py-2 text-center">
                                                            {hasFile && (
                                                                <IconButton size="small" color="info" onClick={() => openFiles(attachFiles)} title="첨부파일 보기">
                                                                    <AttachFileIcon fontSize="small" />
                                                                </IconButton>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </Collapse>
                    </td>
                </tr>
            )}
            <FileViewerModal
                isOpen={fileViewerOpen}
                onClose={() => setFileViewerOpen(false)}
                files={currentFiles}
                title="작업일지 첨부파일"
                readOnly={true}
            />
        </React.Fragment>
    );
};

const PerformanceManagementList = ({ data, loading, onUpdate, startDate, endDate }) => {
    return (
        <ResizableTable
            columns={PERF_COLS}
            className="w-full text-left text-sm"
            theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
            thClassName="px-4 py-3"
        >
            {loading ? (
                <tr><td colSpan={PERF_COLS.length} className="px-4 py-12 text-center text-gray-400 animate-pulse">데이터 로딩 중...</td></tr>
            ) : data.length === 0 ? (
                <tr><td colSpan={PERF_COLS.length} className="px-4 py-12 text-center text-gray-500">표시할 실적 데이터가 없습니다.</td></tr>
            ) : (
                data.map(row => (
                    <PerformanceRow key={row.worker_id} row={row} onUpdate={onUpdate} startDate={startDate} endDate={endDate} />
                ))
            )}
        </ResizableTable>
    );
};

const PerformanceRow = ({ row, onUpdate, startDate, endDate }) => {
    const [open, setOpen] = useState(false);
    const [details, setDetails] = useState([]);
    const [loadingDetails, setLoadingDetails] = useState(false);
    const [detailError, setDetailError] = useState(null);

    const fetchDetails = async () => {
        setLoadingDetails(true);
        setDetailError(null);
        try {
            const params = new URLSearchParams();
            if (startDate) params.append('start_date', startDate);
            if (endDate) params.append('end_date', endDate);

            const res = await api.get(`/production/performance/workers/${row.worker_id}/details?${params.toString()}`);
            setDetails(Array.isArray(res.data) ? res.data : []);
        } catch (error) {
            console.error("Failed to fetch performance details", error);
            setDetails([]);
            setDetailError(error.response?.data?.detail || '상세 내역을 불러오는 중 오류가 발생했습니다.');
        } finally {
            setLoadingDetails(false);
        }
    };

    useEffect(() => {
        if (open) fetchDetails();
    }, [open, startDate, endDate]);

    return (
        <React.Fragment>
            <tr 
                className={cn(
                    "hover:bg-gray-800/40 transition-colors cursor-pointer select-none divide-x divide-gray-700/30 text-gray-300",
                    open && "bg-gray-800/30"
                )}
                onClick={() => setOpen(!open)}
            >
                <td className="px-4 py-4 w-[50px] text-center">
                    <IconButton size="small" sx={{ color: '#9ca3af' }}>
                        {open ? <KeyboardArrowUp /> : <KeyboardArrowDown />}
                    </IconButton>
                </td>
                <td className="px-4 py-4 font-bold text-gray-200">{row.worker_name}</td>
                <td className="px-4 py-4 text-right font-bold text-blue-400">
                    {(row.total_cost || 0).toLocaleString()}원
                </td>
                <td className="px-4 py-4 text-right font-medium text-gray-300">{row.log_days}일</td>
                <td className="px-4 py-4 text-gray-500">-</td>
            </tr>
            {open && (
                <tr className="bg-gray-800/50">
                    <td colSpan={PERF_COLS.length} className="p-0 border-none">
                        <Collapse in={open} timeout="auto" unmountOnExit>
                            <div className="p-4 bg-gray-900 rounded-lg border border-gray-700 mx-4 my-2">
                                <h4 className="text-sm font-semibold mb-2 text-gray-300">[{row.worker_name}] 상세 실적 내역 및 단가 수정</h4>
                                <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded-md">
                                    <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                        <tr>
                                            <th className="px-3 py-2">작업일자</th>
                                            <th className="px-3 py-2">수주/재고번호</th>
                                            <th className="px-3 py-2">고객사</th>
                                            <th className="px-3 py-2 text-right">수주일/납기일</th>
                                            <th className="px-3 py-2">품명</th>
                                            <th className="px-3 py-2">규격</th>
                                            <th className="px-3 py-2">공정명</th>
                                            <th className="px-3 py-2 text-right">양품수량</th>
                                            <th className="px-3 py-2 text-right">공정단가</th>
                                            <th className="px-3 py-2 text-right">합계</th>
                                            <th className="px-3 py-2 text-center">첨부</th>
                                            <th className="px-3 py-2 text-center">저장</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-700 text-gray-300">
                                        {loadingDetails ? (
                                            <tr><td colSpan={12} className="px-3 py-8 text-center text-gray-400 animate-pulse">데이터 로딩 중...</td></tr>
                                        ) : detailError ? (
                                            <tr><td colSpan={12} className="px-3 py-8 text-center text-red-400">{detailError}</td></tr>
                                        ) : details.length === 0 ? (
                                            <tr><td colSpan={12} className="px-3 py-8 text-center text-gray-500">조회된 상세 내역이 없습니다.</td></tr>
                                        ) : (
                                            details.map(item => (
                                                <PerformanceDetailRow key={item.id} item={item} onUpdate={() => { fetchDetails(); onUpdate(); }} />
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </Collapse>
                    </td>
                </tr>
            )}
        </React.Fragment>
    );
};

const PerformanceDetailRow = ({ item, onUpdate }) => {
    const [editQty, setEditQty] = useState(item.good_quantity);

    // Fallback to plan_item cost if unit_price is 0
    const defaultPrice = item.unit_price || (item.plan_item?.cost / (item.plan_item?.quantity || 1)) || 0;
    const [editPrice, setEditPrice] = useState(defaultPrice);
    const [saving, setSaving] = useState(false);
    const [fileViewerOpen, setFileViewerOpen] = useState(false);
    const [currentFiles, setCurrentFiles] = useState([]);

    const isInternal = !item.plan_item_id && !item.plan_item;

    const plan = item.plan_item?.plan;
    let orderNo = isInternal ? '[내부작업]' : '-';
    if (!isInternal) {
        if (plan?.order?.order_no) orderNo = plan.order.order_no;
        else if (plan?.stock_production?.production_no) orderNo = plan.stock_production.production_no;
        else if (plan?.stock_production_order?.order_no) orderNo = plan.stock_production_order.order_no;
    }

    const handleSave = async () => {
        setSaving(true);
        try {
            await api.patch(`/production/work-log-items/${item.id}`, {
                good_quantity: parseInt(editQty),
                unit_price: parseFloat(editPrice)
            });
            alert('수정되었습니다.');
            onUpdate();
        } catch (error) {
            console.error("Update failed", error);
            alert("수정 실패");
        } finally {
            setSaving(false);
        }
    };

    const perfPartnerName = plan?.order?.partner?.name
        || plan?.stock_production?.partner?.name
        || plan?.stock_production_order?.partner?.name
        || '-';

    // 첨부파일 파싱 — 공정별(item.attachment_file) 우선, 없으면 work_log 헤더 fallback
    const attachFiles = (() => {
        const raw = item.attachment_file || item.work_log?.attachment_file;
        if (!raw) return [];
        if (Array.isArray(raw)) return raw;
        try { return JSON.parse(raw); } catch { return []; }
    })();
    const hasFile = attachFiles.length > 0;

    return (
        <>
            <tr className={`hover:bg-gray-800/40 text-gray-300 ${isInternal ? 'bg-green-900/20' : ''}`}>
                <td className="px-3 py-2 text-gray-400 font-medium">{item.work_log?.work_date}</td>
                <td className="px-3 py-2 text-[0.75rem]">
                    {isInternal ? <span className="text-green-400 font-bold">[내부작업]</span> : orderNo}
                </td>
                <td className="px-3 py-2 text-[0.75rem]">{isInternal ? '-' : perfPartnerName}</td>
                <td className="px-3 py-2 text-[0.7rem] leading-tight text-right">
                    {isInternal ? '-' : (plan?.order?.order_date ? (
                        <div>
                            <div>{plan.order.order_date}</div>
                            <div className="text-blue-400">({plan.order.delivery_date || '-'})</div>
                        </div>
                    ) : (plan?.stock_production ? '재고생산' : '-'))}
                </td>
                <td className="px-3 py-2 font-bold text-gray-200">
                    {isInternal ? (
                        <span className="text-green-300">{item.note || '-'}</span>
                    ) : (item.plan_item?.product?.name || '-')}
                </td>
                <td className="px-3 py-2 text-gray-400">{isInternal ? '-' : (item.plan_item?.product?.specification || '-')}</td>
                <td className="px-3 py-2">{isInternal ? '-' : (item.plan_item?.process_name || '-')}</td>
                <td className="px-3 py-2 text-right">
                    <input
                        type="number"
                        value={editQty}
                        onChange={(e) => setEditQty(e.target.value)}
                        className="w-16 px-1 py-1 bg-gray-700 border border-gray-600 rounded text-right text-xs text-white focus:ring-1 focus:ring-blue-500 outline-none"
                    />
                </td>
                <td className="px-3 py-2 text-right">
                    <input
                        type="number"
                        value={editPrice}
                        onChange={(e) => setEditPrice(e.target.value)}
                        className="w-20 px-1 py-1 bg-gray-700 border border-gray-600 rounded text-right text-xs text-white focus:ring-1 focus:ring-blue-500 outline-none"
                    />
                </td>
                <td className="px-3 py-2 text-right font-bold text-blue-400">
                    {(editQty * editPrice).toLocaleString()}원
                </td>
                <td className="px-3 py-2 text-center">
                    {hasFile && (
                        <IconButton size="small" color="info" onClick={() => { setCurrentFiles(attachFiles); setFileViewerOpen(true); }} title="첨부파일 보기">
                            <AttachFileIcon fontSize="small" />
                        </IconButton>
                    )}
                </td>
                <td className="px-3 py-2 text-center">
                    <IconButton size="small" color="primary" onClick={handleSave} disabled={saving}>
                        <SaveIcon fontSize="small" />
                    </IconButton>
                </td>
            </tr>
            <FileViewerModal
                isOpen={fileViewerOpen}
                onClose={() => setFileViewerOpen(false)}
                files={currentFiles}
                title="작업일지 첨부파일"
                readOnly={true}
            />
        </>
    );
};

export default WorkLogPage;
