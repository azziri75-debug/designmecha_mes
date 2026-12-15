import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Card, Button, Grid, TextField, CircularProgress } from '@mui/material';
import {
    Search,
    FileDown,
    RefreshCw,
    AlertTriangle,
    Package,
    Building2,
    ClipboardList,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { format } from 'date-fns';
import api from '../lib/api';
import { cn } from '../lib/utils';
import { useTheme } from '../contexts/ThemeContext';
import { applyNumberFormatToSheet, formatDisplayWidth } from '../lib/excelUtils';

const STATUS_META = {
    PENDING: { label: '대기', cls: 'bg-gray-800 text-gray-300 border-gray-700' },
    CONFIRMED: { label: '확정', cls: 'bg-blue-500/15 text-blue-300 border-blue-500/40' },
    PRODUCTION_COMPLETED: { label: '생산완료', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
    PARTIALLY_DELIVERED: { label: '부분납품', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
};

const renderDueBadge = (daysDiff) => {
    if (daysDiff === null || daysDiff === undefined) return null;
    if (daysDiff < 0) {
        return (
            <span className="ml-1.5 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-500/20 text-red-400 border border-red-500/40 whitespace-nowrap">
                지연 +{Math.abs(daysDiff)}일
            </span>
        );
    }
    if (daysDiff === 0) {
        return (
            <span className="ml-1.5 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 whitespace-nowrap">
                오늘납기
            </span>
        );
    }
    if (daysDiff <= 3) {
        return (
            <span className="ml-1.5 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 whitespace-nowrap">
                D-{daysDiff}
            </span>
        );
    }
    return null;
};

const renderProductionProgressCell = (row) => {
    const st = row.production_status;
    const pct = row.production_progress ?? 0;
    const done = row.completed_processes ?? 0;
    const total = row.total_processes ?? 0;

    if (st === 'PRODUCTION_COMPLETED') {
        return (
            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold bg-blue-500/15 text-blue-300 border border-blue-500/40 whitespace-nowrap">
                생산완료{total > 0 ? ` (${done}/${total})` : ''}
            </span>
        );
    }
    if (st === 'IN_PROGRESS') {
        return (
            <div className="flex items-center gap-2 min-w-[130px]">
                <div className="flex-1 h-1.5 bg-gray-700 rounded-full overflow-hidden min-w-[54px]">
                    <div
                        className="h-full bg-emerald-500 rounded-full transition-all"
                        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                    />
                </div>
                <span className="text-[11px] font-mono font-bold text-emerald-400 whitespace-nowrap">
                    {pct}%
                </span>
                {total > 0 && (
                    <span className="text-[10px] text-gray-400 font-mono whitespace-nowrap">
                        ({done}/{total})
                    </span>
                )}
            </div>
        );
    }
    return (
        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] bg-gray-800/80 text-gray-400 border border-gray-700 whitespace-nowrap">
            계획없음
        </span>
    );
};

const UndeliveredItemsTab = ({ groups = [], refreshKey = 0, onOpenDeliveryByOrderId }) => {
    const { isDark } = useTheme();
    const [loading, setLoading] = useState(true);
    const [summary, setSummary] = useState({
        partner_count: 0,
        product_count: 0,
        item_count: 0,
        total_remaining_qty: 0,
        overdue_count: 0,
    });
    const [items, setItems] = useState([]);

    // Filters
    const [majorGroupId, setMajorGroupId] = useState('');
    const [partnerFilter, setPartnerFilter] = useState('');
    const [debouncedPartnerFilter, setDebouncedPartnerFilter] = useState('');
    const [productQuery, setProductQuery] = useState('');
    const [debouncedProductQuery, setDebouncedProductQuery] = useState('');
    const [dateType, setDateType] = useState('order'); // 'order' | 'due'
    const [dateRange, setDateRange] = useState({ start: '', end: '' });
    const [overdueOnly, setOverdueOnly] = useState(false);

    const abortRef = useRef(null);

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedPartnerFilter(partnerFilter), 350);
        return () => clearTimeout(timer);
    }, [partnerFilter]);

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedProductQuery(productQuery), 350);
        return () => clearTimeout(timer);
    }, [productQuery]);

    const fetchUndelivered = useCallback(async () => {
        if (abortRef.current) abortRef.current.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        setLoading(true);
        try {
            const params = new URLSearchParams();
            if (majorGroupId) params.append('major_group_id', majorGroupId);
            if (debouncedPartnerFilter) params.append('partner_name', debouncedPartnerFilter);
            if (debouncedProductQuery) params.append('product_query', debouncedProductQuery);
            params.append('date_type', dateType);
            if (dateRange.start) params.append('start_date', dateRange.start);
            if (dateRange.end) params.append('end_date', dateRange.end);
            if (overdueOnly) params.append('overdue_only', 'true');

            const res = await api.get(`/sales/undelivered-items?${params.toString()}`, {
                signal: controller.signal,
            });
            setSummary(res.data?.summary || {
                partner_count: 0,
                product_count: 0,
                item_count: 0,
                total_remaining_qty: 0,
                overdue_count: 0,
            });
            setItems(Array.isArray(res.data?.items) ? res.data.items : []);
        } catch (err) {
            if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
            console.error('Failed to fetch undelivered items', err);
            setItems([]);
        } finally {
            setLoading(false);
        }
    }, [majorGroupId, debouncedPartnerFilter, debouncedProductQuery, dateType, dateRange.start, dateRange.end, overdueOnly]);

    useEffect(() => {
        fetchUndelivered();
        return () => {
            if (abortRef.current) abortRef.current.abort();
        };
    }, [fetchUndelivered, refreshKey]);

    // Group items: partner -> product -> order rows
    const groupedPartners = useMemo(() => {
        const pMap = new Map();
        for (const it of items) {
            const pKey = it.partner_id != null ? `id:${it.partner_id}` : `name:${it.partner_name}`;
            if (!pMap.has(pKey)) {
                pMap.set(pKey, {
                    partnerKey: pKey,
                    partnerName: it.partner_name || '-',
                    totalOrderQty: 0,
                    totalDeliveredQty: 0,
                    totalRemainingQty: 0,
                    itemCount: 0,
                    productsMap: new Map(),
                });
            }
            const pGrp = pMap.get(pKey);
            pGrp.totalOrderQty += it.order_quantity || 0;
            pGrp.totalDeliveredQty += it.delivered_quantity || 0;
            pGrp.totalRemainingQty += it.remaining_quantity || 0;
            pGrp.itemCount += 1;

            const prodKey = it.product_id != null
                ? `pid:${it.product_id}`
                : `pname:${it.product_name}::${it.specification || ''}`;
            if (!pGrp.productsMap.has(prodKey)) {
                pGrp.productsMap.set(prodKey, {
                    productKey: prodKey,
                    productName: it.product_name || '-',
                    specification: it.specification || '',
                    totalOrderQty: 0,
                    totalDeliveredQty: 0,
                    totalRemainingQty: 0,
                    rows: [],
                });
            }
            const prodGrp = pGrp.productsMap.get(prodKey);
            prodGrp.totalOrderQty += it.order_quantity || 0;
            prodGrp.totalDeliveredQty += it.delivered_quantity || 0;
            prodGrp.totalRemainingQty += it.remaining_quantity || 0;
            prodGrp.rows.push(it);
        }

        return Array.from(pMap.values()).map((p) => {
            const products = Array.from(p.productsMap.values());
            const partnerSpan = products.reduce(
                (sum, prod) => sum + prod.rows.length + (prod.rows.length > 1 ? 1 : 0),
                0
            );
            return { ...p, products, partnerSpan };
        });
    }, [items]);

    const grandTotals = useMemo(() => {
        return items.reduce(
            (acc, r) => {
                acc.orderQty += r.order_quantity || 0;
                acc.deliveredQty += r.delivered_quantity || 0;
                acc.remainingQty += r.remaining_quantity || 0;
                return acc;
            },
            { orderQty: 0, deliveredQty: 0, remainingQty: 0 }
        );
    }, [items]);

    const handleDownloadExcel = () => {
        if (!items.length) {
            alert('다운로드할 미납 데이터가 없습니다.');
            return;
        }
        const todayStr = format(new Date(), 'yyyy-MM-dd');
        const groupName = majorGroupId
            ? (groups.find((g) => g.id === Number(majorGroupId))?.name || '전체')
            : '전체';
        const periodLabel = dateRange.start && dateRange.end
            ? `${dateRange.start} ~ ${dateRange.end}`
            : '전체 기간';
        const fileName = `품목별미납현황-${groupName}-${todayStr.replace(/-/g, '')}.xlsx`;

        const head1 = [`품목별 미납현황 (${groupName})`];
        const head2 = [
            `기준일: ${todayStr}`,
            `기간(${dateType === 'due' ? '납기요청일' : '수주일'}): ${periodLabel}`,
            `업체수: ${summary.partner_count}`,
            `미납건수: ${summary.item_count}`,
            `총 미납수량: ${summary.total_remaining_qty.toLocaleString()}`,
        ];
        const head3 = [
            'No', '업체명', '품명', '규격', '수주번호', '수주일', '납기요청일',
            '납기상태', '수주수량', '기납품수량', '미납수량', '생산진행현황', '수주상태', '비고',
        ];

        const prodLabel = (r) => {
            if (r.production_status === 'PRODUCTION_COMPLETED') return '생산완료(100%)';
            if (r.production_status === 'IN_PROGRESS') {
                return `진행중 ${r.production_progress}% (${r.completed_processes}/${r.total_processes})`;
            }
            return '계획없음';
        };
        const dueLabel = (r) => {
            if (r.days_diff === null || r.days_diff === undefined) return '-';
            if (r.days_diff < 0) return `지연 +${Math.abs(r.days_diff)}일`;
            if (r.days_diff === 0) return '오늘납기';
            return `D-${r.days_diff}`;
        };

        const body = items.map((r, idx) => [
            idx + 1,
            r.partner_name || '-',
            r.product_name || '-',
            r.specification || '-',
            r.order_no || '-',
            r.order_date || '-',
            r.delivery_date || '-',
            dueLabel(r),
            r.order_quantity || 0,
            r.delivered_quantity || 0,
            r.remaining_quantity || 0,
            prodLabel(r),
            STATUS_META[r.order_status]?.label || r.order_status || '-',
            r.note || '',
        ]);

        body.push([
            '합계', '', '', '', '', '', '', '',
            grandTotals.orderQty,
            grandTotals.deliveredQty,
            grandTotals.remainingQty,
            '', '', '',
        ]);

        const ws = XLSX.utils.aoa_to_sheet([head1, [], head2, head3, ...body]);
        applyNumberFormatToSheet(ws, { colIndices: [8, 9, 10], startRow: 4 });
        ws['!cols'] = head3.map((h, i) => {
            const maxLen = Math.max(
                h.length * 2,
                ...body.map((row) => {
                    const val = formatDisplayWidth(row[i]);
                    return val.split('').reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
                })
            );
            return { wch: Math.min(maxLen + 2, 48) };
        });
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: head3.length - 1 } }];

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '품목별미납현황');
        XLSX.writeFile(wb, fileName);
    };

    return (
        <div className="space-y-5">
            {/* 상단 요약 카드 */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex items-center justify-between">
                    <div>
                        <p className="text-xs text-gray-400">미납 업체 수</p>
                        <p className="text-2xl font-extrabold text-white mt-1 tabular-nums">
                            {summary.partner_count.toLocaleString()}
                            <span className="text-xs font-normal text-gray-400 ml-1">개사</span>
                        </p>
                    </div>
                    <Building2 className="w-6 h-6 text-blue-400" />
                </div>
                <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex items-center justify-between">
                    <div>
                        <p className="text-xs text-gray-400">미납 발주(품목) 건수</p>
                        <p className="text-2xl font-extrabold text-blue-400 mt-1 tabular-nums">
                            {summary.item_count.toLocaleString()}
                            <span className="text-xs font-normal text-gray-400 ml-1">건 ({summary.product_count}종)</span>
                        </p>
                    </div>
                    <ClipboardList className="w-6 h-6 text-blue-400" />
                </div>
                <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex items-center justify-between">
                    <div>
                        <p className="text-xs text-gray-400">총 미납 수량</p>
                        <p className="text-2xl font-extrabold text-amber-300 mt-1 tabular-nums">
                            {summary.total_remaining_qty.toLocaleString()}
                            <span className="text-xs font-normal text-gray-400 ml-1">EA</span>
                        </p>
                    </div>
                    <Package className="w-6 h-6 text-amber-400" />
                </div>
                <div className={cn(
                    "border rounded-2xl p-4 flex items-center justify-between",
                    summary.overdue_count > 0
                        ? "bg-red-950/25 border-red-800/50"
                        : "bg-gray-900 border-gray-800"
                )}>
                    <div>
                        <p className="text-xs text-gray-400">납기 지연 건수</p>
                        <p className={cn(
                            "text-2xl font-extrabold mt-1 tabular-nums",
                            summary.overdue_count > 0 ? "text-red-400" : "text-gray-300"
                        )}>
                            {summary.overdue_count.toLocaleString()}
                            <span className="text-xs font-normal text-gray-400 ml-1">건</span>
                        </p>
                    </div>
                    <AlertTriangle className={cn("w-6 h-6", summary.overdue_count > 0 ? "text-red-400" : "text-gray-500")} />
                </div>
            </div>

            {/* 필터 카드 */}
            <Card sx={{
                bgcolor: isDark ? '#111' : '#f8fafc',
                border: isDark ? '1px solid #333' : '1px solid #cbd5e1',
                borderRadius: '1.25rem',
                p: 2.5,
            }}>
                <Grid container spacing={2} alignItems="center">
                    <Grid item xs={12} sm={6} md={2}>
                        <select
                            value={majorGroupId}
                            onChange={(e) => setMajorGroupId(e.target.value)}
                            className={cn(
                                "w-full border rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-blue-500 font-semibold",
                                isDark
                                    ? "bg-gray-900 border-gray-700 text-white"
                                    : "bg-white border-slate-300 text-slate-800"
                            )}
                        >
                            <option value="">전체 사업부</option>
                            {groups.filter((g) => g.type === 'MAJOR').map((g) => (
                                <option key={g.id} value={g.id}>{g.name}</option>
                            ))}
                        </select>
                    </Grid>
                    <Grid item xs={12} sm={6} md={2}>
                        <TextField
                            label="업체명 검색"
                            fullWidth
                            size="small"
                            value={partnerFilter}
                            onChange={(e) => setPartnerFilter(e.target.value)}
                            sx={{
                                '& .MuiOutlinedInput-root': {
                                    color: isDark ? '#fff' : '#1e293b',
                                    '& fieldset': { borderColor: isDark ? '#444' : '#cbd5e1' },
                                },
                                '& .MuiInputLabel-root': { color: isDark ? '#9ca3af' : '#64748b' },
                            }}
                        />
                    </Grid>
                    <Grid item xs={12} sm={6} md={2}>
                        <TextField
                            label="품명 / 규격 검색"
                            fullWidth
                            size="small"
                            value={productQuery}
                            onChange={(e) => setProductQuery(e.target.value)}
                            sx={{
                                '& .MuiOutlinedInput-root': {
                                    color: isDark ? '#fff' : '#1e293b',
                                    '& fieldset': { borderColor: isDark ? '#444' : '#cbd5e1' },
                                },
                                '& .MuiInputLabel-root': { color: isDark ? '#9ca3af' : '#64748b' },
                            }}
                        />
                    </Grid>
                    <Grid item xs={12} md={4}>
                        <div className="flex flex-wrap items-center gap-2">
                            <select
                                value={dateType}
                                onChange={(e) => setDateType(e.target.value)}
                                className={cn(
                                    "border rounded-xl px-2.5 py-2 text-xs font-bold focus:outline-none focus:border-blue-500",
                                    isDark
                                        ? "bg-gray-900 border-gray-700 text-gray-300"
                                        : "bg-white border-slate-300 text-slate-700"
                                )}
                            >
                                <option value="order">수주일 기준</option>
                                <option value="due">납기요청일 기준</option>
                            </select>
                            <TextField
                                type="date"
                                size="small"
                                value={dateRange.start}
                                onChange={(e) => setDateRange((prev) => ({ ...prev, start: e.target.value }))}
                                sx={{ '& .MuiOutlinedInput-root': { color: isDark ? '#fff' : '#1e293b', '& fieldset': { borderColor: isDark ? '#444' : '#cbd5e1' } } }}
                            />
                            <span className="text-gray-500 text-xs">~</span>
                            <TextField
                                type="date"
                                size="small"
                                value={dateRange.end}
                                onChange={(e) => setDateRange((prev) => ({ ...prev, end: e.target.value }))}
                                sx={{ '& .MuiOutlinedInput-root': { color: isDark ? '#fff' : '#1e293b', '& fieldset': { borderColor: isDark ? '#444' : '#cbd5e1' } } }}
                            />
                        </div>
                    </Grid>
                    <Grid item xs={12} md={2}>
                        <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-gray-300 bg-gray-900/60 px-3 py-2 rounded-xl border border-gray-700 hover:bg-gray-800 transition-colors">
                            <input
                                type="checkbox"
                                checked={overdueOnly}
                                onChange={(e) => setOverdueOnly(e.target.checked)}
                                className="w-4 h-4 rounded border-gray-600 text-red-500 bg-gray-950 focus:ring-red-500"
                            />
                            <span className={overdueOnly ? 'text-red-400' : ''}>납기지연만 보기</span>
                        </label>
                    </Grid>
                    <Grid item xs={12} className="flex justify-end gap-2 pt-1">
                        <Button
                            variant="outlined"
                            size="small"
                            onClick={fetchUndelivered}
                            startIcon={<RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />}
                            sx={{ color: '#93c5fd', borderColor: '#3b82f6', borderRadius: '0.75rem', px: 2.5 }}
                        >
                            새로고침
                        </Button>
                        <Button
                            variant="contained"
                            size="small"
                            onClick={fetchUndelivered}
                            startIcon={<Search className="w-4 h-4" />}
                            sx={{ bgcolor: '#3b82f6', '&:hover': { bgcolor: '#2563eb' }, borderRadius: '0.75rem', px: 2.5 }}
                        >
                            조회
                        </Button>
                        <Button
                            variant="outlined"
                            size="small"
                            onClick={handleDownloadExcel}
                            disabled={!items.length}
                            startIcon={<FileDown className="w-4 h-4" />}
                            sx={{ color: '#10b981', borderColor: '#10b981', '&:hover': { bgcolor: '#10b98120', borderColor: '#10b981' }, borderRadius: '0.75rem', px: 2.5 }}
                        >
                            엑셀
                        </Button>
                    </Grid>
                </Grid>
            </Card>

            {/* 업체별 · 품목별 미납현황 표 */}
            <div className="bg-gray-900 rounded-2xl border border-gray-800 shadow-xl overflow-hidden">
                {loading ? (
                    <div className="p-20 flex flex-col items-center justify-center gap-3">
                        <CircularProgress sx={{ color: '#3b82f6' }} />
                        <p className="text-xs text-gray-400 animate-pulse">업체별 · 품목별 미납현황을 조회하는 중...</p>
                    </div>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left border-collapse" data-no-auto-fit="true">
                            <thead className="bg-gray-800/80 text-gray-300 font-semibold uppercase tracking-wider border-b border-gray-700">
                                <tr>
                                    <th className="px-4 py-3 border-r border-gray-700 min-w-[140px]">업체명</th>
                                    <th className="px-4 py-3 border-r border-gray-700 min-w-[170px]">품명</th>
                                    <th className="px-3 py-3 border-r border-gray-700 min-w-[130px]">규격</th>
                                    <th className="px-3 py-3 border-r border-gray-700 min-w-[125px]">수주번호</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-center min-w-[95px]">수주일</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-center min-w-[145px]">납기요청일</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-right min-w-[72px]">수주량</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-right min-w-[72px]">기납품</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-right min-w-[82px] text-amber-300">미납수량</th>
                                    <th className="px-3 py-3 border-r border-gray-700 min-w-[145px]">생산진행현황</th>
                                    <th className="px-3 py-3 border-r border-gray-700 text-center min-w-[82px]">수주상태</th>
                                    <th className="px-3 py-3 text-center min-w-[88px]">납품등록</th>
                                </tr>
                            </thead>
                            <tbody className="text-gray-200 divide-y divide-gray-800">
                                {groupedPartners.length === 0 ? (
                                    <tr>
                                        <td colSpan={12} className="px-6 py-20 text-center text-gray-500">
                                            현재 조건에 해당하는 미납 내역이 없습니다.
                                        </td>
                                    </tr>
                                ) : (
                                    groupedPartners.map((partner) => (
                                        <React.Fragment key={partner.partnerKey}>
                                            {partner.products.map((prod, prodIdx) => (
                                                <React.Fragment key={prod.productKey}>
                                                    {prod.rows.map((row, rowIdx) => {
                                                        const stMeta = STATUS_META[row.order_status] || {
                                                            label: row.order_status || '-',
                                                            cls: 'bg-gray-800 text-gray-300 border-gray-700',
                                                        };
                                                        const isFirstPartnerRow = prodIdx === 0 && rowIdx === 0;
                                                        const isFirstProductRow = rowIdx === 0;
                                                        return (
                                                            <tr
                                                                key={row.order_item_id}
                                                                className={cn(
                                                                    "transition-colors border-b border-gray-800/80",
                                                                    row.is_overdue && "bg-red-950/15"
                                                                )}
                                                            >
                                                                {isFirstPartnerRow && (
                                                                    <td
                                                                        rowSpan={partner.partnerSpan}
                                                                        className="px-4 py-3 border-r border-gray-700 font-bold text-white align-top bg-gray-900/40"
                                                                    >
                                                                        <div>{partner.partnerName}</div>
                                                                        <div className="text-[11px] text-gray-400 font-normal mt-1">
                                                                            미납 {partner.itemCount}건
                                                                        </div>
                                                                    </td>
                                                                )}
                                                                {isFirstProductRow && (
                                                                    <>
                                                                        <td
                                                                            rowSpan={prod.rows.length}
                                                                            className="px-4 py-3 border-r border-gray-700 font-semibold text-gray-100 align-top"
                                                                        >
                                                                            {prod.productName}
                                                                        </td>
                                                                        <td
                                                                            rowSpan={prod.rows.length}
                                                                            className="px-3 py-3 border-r border-gray-700 text-gray-400 align-top"
                                                                        >
                                                                            {prod.specification || '-'}
                                                                        </td>
                                                                    </>
                                                                )}
                                                                <td className="px-3 py-2.5 border-r border-gray-800 font-mono text-blue-300 whitespace-nowrap">
                                                                    {row.order_no}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-center font-mono text-gray-300 whitespace-nowrap">
                                                                    {row.order_date || '-'}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-center font-mono whitespace-nowrap">
                                                                    <span className={cn(
                                                                        "font-bold",
                                                                        row.is_overdue ? "text-red-400" : "text-blue-400"
                                                                    )}>
                                                                        {row.delivery_date || '-'}
                                                                    </span>
                                                                    {renderDueBadge(row.days_diff)}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-right font-mono tabular-nums">
                                                                    {(row.order_quantity || 0).toLocaleString()}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-right font-mono tabular-nums text-emerald-400">
                                                                    {(row.delivered_quantity || 0).toLocaleString()}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-right font-mono tabular-nums font-extrabold text-amber-300 bg-amber-500/5">
                                                                    {(row.remaining_quantity || 0).toLocaleString()}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800">
                                                                    {renderProductionProgressCell(row)}
                                                                </td>
                                                                <td className="px-3 py-2.5 border-r border-gray-800 text-center">
                                                                    <span className={`inline-block px-2 py-0.5 rounded text-[11px] font-semibold border whitespace-nowrap ${stMeta.cls}`}>
                                                                        {stMeta.label}
                                                                    </span>
                                                                </td>
                                                                <td className="px-3 py-2.5 text-center">
                                                                    <button
                                                                        type="button"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation();
                                                                            onOpenDeliveryByOrderId?.(row.order_id);
                                                                        }}
                                                                        className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-md text-[11px] font-bold whitespace-nowrap transition-colors"
                                                                    >
                                                                        납품등록
                                                                    </button>
                                                                </td>
                                                            </tr>
                                                        );
                                                    })}
                                                    {/* 품목 소계 행 (동일 품목 발주건 2건 이상일 때만 표시) */}
                                                    {prod.rows.length > 1 && (
                                                        <tr className="bg-gray-800/35 border-b border-gray-700/80 font-semibold">
                                                            <td colSpan={5} className="px-3 py-2 text-right text-blue-300 border-r border-gray-700/70">
                                                                [{prod.productName}] 품목 미납 소계 ({prod.rows.length}건)
                                                            </td>
                                                            <td className="px-3 py-2 text-right font-mono tabular-nums border-r border-gray-700/70">
                                                                {prod.totalOrderQty.toLocaleString()}
                                                            </td>
                                                            <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-400 border-r border-gray-700/70">
                                                                {prod.totalDeliveredQty.toLocaleString()}
                                                            </td>
                                                            <td className="px-3 py-2 text-right font-mono tabular-nums font-extrabold text-amber-300 border-r border-gray-700/70 bg-amber-500/5">
                                                                {prod.totalRemainingQty.toLocaleString()}
                                                            </td>
                                                            <td colSpan={3} />
                                                        </tr>
                                                    )}
                                                </React.Fragment>
                                            ))}
                                            {/* 업체별 미납 합계 행 */}
                                            <tr className="bg-emerald-950/20 border-b-2 border-gray-700 font-bold">
                                                <td colSpan={6} className="px-4 py-2.5 text-right text-emerald-400 border-r border-gray-700">
                                                    {partner.partnerName} 미납 합계 ({partner.itemCount}건)
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-white border-r border-gray-700">
                                                    {partner.totalOrderQty.toLocaleString()}
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-400 border-r border-gray-700">
                                                    {partner.totalDeliveredQty.toLocaleString()}
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-mono tabular-nums font-black text-amber-300 border-r border-gray-700 bg-amber-500/10">
                                                    {partner.totalRemainingQty.toLocaleString()}
                                                </td>
                                                <td colSpan={3} />
                                            </tr>
                                        </React.Fragment>
                                    ))
                                )}
                            </tbody>
                            {items.length > 0 && (
                                <tfoot className="bg-blue-600/10 border-t-2 border-blue-500/50 font-bold">
                                    <tr>
                                        <td colSpan={6} className="px-4 py-3 text-center text-blue-300 border-r border-gray-700">
                                            전체 미납 총계 ({summary.partner_count}개사 · {summary.item_count}건)
                                        </td>
                                        <td className="px-3 py-3 text-right font-mono tabular-nums text-white border-r border-gray-700">
                                            {grandTotals.orderQty.toLocaleString()}
                                        </td>
                                        <td className="px-3 py-3 text-right font-mono tabular-nums text-emerald-400 border-r border-gray-700">
                                            {grandTotals.deliveredQty.toLocaleString()}
                                        </td>
                                        <td className="px-3 py-3 text-right font-mono tabular-nums text-sm font-black text-amber-300 border-r border-gray-700">
                                            {grandTotals.remainingQty.toLocaleString()}
                                        </td>
                                        <td colSpan={3} />
                                    </tr>
                                </tfoot>
                            )}
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
};

export default UndeliveredItemsTab;
