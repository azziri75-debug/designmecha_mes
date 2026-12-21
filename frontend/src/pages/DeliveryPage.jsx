import React, { useState, useEffect, useRef, useCallback } from 'react';

import { Card, Button, Typography, TextField, Grid, Divider, CircularProgress, IconButton, Tooltip, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Paper } from '@mui/material';
import { Search, Plus, Printer, FileText, Paperclip, CheckCircle2, Clock, AlertCircle, TrendingUp, Package, Truck, ChevronDown, ChevronRight, FileDown, X } from 'lucide-react';
import * as XLSX from 'xlsx';
import { applyNumberFormatToSheet, formatDisplayWidth } from '../lib/excelUtils';
import { format } from 'date-fns';
import api from '../lib/api';
import { cn, safeParseJSON } from '../lib/utils';
import { useTheme } from '../contexts/ThemeContext';
import ResizableTable from '../components/ResizableTable';
import DeliveryModal from '../components/DeliveryModal';
import FileViewerModal from '../components/FileViewerModal';
import TransactionStatementModal from '../components/TransactionStatementModal';
import CommercialInvoiceModal from '../components/CommercialInvoiceModal';
import LoadMoreFooter from '../components/LoadMoreFooter';
import UndeliveredItemsTab from '../components/UndeliveredItemsTab';
import { formatCurrency } from '../utils/currency';

const DELIVERY_PAGE_SIZE = 50;

const DELIVERY_COLS = [
    { key: 'customer',     label: '고객사',     width: 150 },
    { key: 'product',      label: '품목명', width: 200 },
    { key: 'order_date',   label: '수주일',   width: 120 },
    { key: 'due_date',     label: '납품예정일',     width: 120 },
    { key: 'actual_date',  label: '실제납품일',  width: 120 },
    { key: 'note',         label: '비고',           width: 150 },
    { key: 'total_items',  label: '품목수',  width: 80 },
    { key: 'order_amount', label: '수주금액', width: 150 },
    { key: 'deliv_amount', label: '납품금액',width: 150 },
    { key: 'status',       label: '상태',       width: 100 },
    { key: 'attach',       label: '첨부파일',   width: 85 },
    { key: 'actions',      label: '납품등록',      width: 100, noResize: true },
    { key: 'details',      label: '상세',      width: 80,  noResize: true },
];

const DeliveryPage = ({
    embedded = false,
    forcedTab = null,
    focusOrderId = null,
    onClearFocusOrder = null,
    onNavigateToOrder = null,
}) => {
    const { isDark } = useTheme();
    const [activeTab, setActiveTab] = useState('list'); // 'list' | 'undelivered'
    const currentTab = forcedTab || activeTab;
    const [undeliveredRefreshKey, setUndeliveredRefreshKey] = useState(0);
    const [orders, setOrders] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
    const [hasMoreOrders, setHasMoreOrders] = useState(false);
    const [totalCount, setTotalCount] = useState(null);
    const [hideCompleted, setHideCompleted] = useState(false);
    const fetchAbortRef = useRef(null);

    // 👇 [수정할 코드] 상태값을 DELIVERY_COMPLETED 로 정확히 타겟팅 👇
    const displayedOrders = (!focusOrderId && hideCompleted)
        ? orders.filter(o => o.status !== 'DELIVERY_COMPLETED' && o.status !== 'DELIVERED' && o.status !== 'COMPLETED')
        : orders;

    const [showDeliveryModal, setShowDeliveryModal] = useState(false);
    const [selectedOrder, setSelectedOrder] = useState(null);
    const [expandedOrder, setExpandedOrder] = useState(null);

    // File Viewer
    const [showFileModal, setShowFileModal] = useState(false);
    const [currentFiles, setCurrentFiles] = useState([]);
    const [fileModalTitle, setFileModalTitle] = useState('수주 관련 문서');

    // Transaction Statement Modal
    const [showStatementModal, setShowStatementModal] = useState(false);
    const [statementData, setStatementData] = useState(null);

    // Delivery History Edit Modal
    const [editHistoryModal, setEditHistoryModal] = useState(null); // { id, delivery_date, note }

    // Commercial Invoice / Packing List Modal (수출)
    const [showCiModal, setShowCiModal] = useState(false);
    const [ciModalOrder, setCiModalOrder] = useState(null);
    const [ciModalDeliveryId, setCiModalDeliveryId] = useState(null);
    const [ciModalInvoiceNo, setCiModalInvoiceNo] = useState('');
    const [ciModalDeliveryDate, setCiModalDeliveryDate] = useState('');

    // 환율 (USD→KRW) — 엑셀 출력 시 원화 환산용
    const [exchangeRate, setExchangeRate] = useState(1350);
    useEffect(() => {
        fetch('https://open.er-api.com/v6/latest/USD')
            .then(r => r.json())
            .then(j => { if (j?.rates?.KRW) setExchangeRate(Math.round(j.rates.KRW)); })
            .catch(() => {});
    }, []);

    // Filters
    const [dateRange, setDateRange] = useState({ start: '', end: '' });
    const [dateType, setDateType] = useState('order'); // 'order' or 'delivery'
    const [partnerFilter, setPartnerFilter] = useState('');
    const [debouncedPartnerFilter, setDebouncedPartnerFilter] = useState('');
    const [statusFilter, setStatusFilter] = useState('ALL');
    const [selectedMajorGroupId, setSelectedMajorGroupId] = useState('');
    const [groups, setGroups] = useState([]);

    const fetchOrders = useCallback(async ({ append = false } = {}) => {
        if (fetchAbortRef.current) fetchAbortRef.current.abort();
        const controller = new AbortController();
        fetchAbortRef.current = controller;

        const isFocused = Boolean(focusOrderId);
        const skip = (append && !isFocused) ? orders.length : 0;
        if (append && !isFocused) setLoadingMoreOrders(true);
        else setLoading(true);
        try {
            const params = new URLSearchParams();
            if (isFocused) {
                params.append('order_id', String(focusOrderId));
                params.append('skip', '0');
                params.append('limit', '1');
            } else {
                if (dateRange.start) params.append('start_date', dateRange.start);
                if (dateRange.end) params.append('end_date', dateRange.end);
                params.append('date_type', dateType);
                if (debouncedPartnerFilter) params.append('partner_name', debouncedPartnerFilter);
                if (statusFilter !== 'ALL') params.append('status', statusFilter);
                if (selectedMajorGroupId) params.append('major_group_id', selectedMajorGroupId);
                if (hideCompleted) params.append('hide_completed', 'true');
                params.append('skip', String(skip));
                params.append('limit', String(DELIVERY_PAGE_SIZE));
            }

            const response = await api.get(`/sales/delivery-status?${params.toString()}`, {
                signal: controller.signal,
            });
            const list = Array.isArray(response.data) ? response.data : [];
            const headerTotal = response.headers?.['x-total-count'];
            if (headerTotal !== undefined) {
                const parsed = Number(headerTotal);
                if (!Number.isNaN(parsed)) setTotalCount(parsed);
            }
            setHasMoreOrders(!isFocused && list.length === DELIVERY_PAGE_SIZE);
            if (isFocused) {
                setOrders(list);
                setExpandedOrder(list.length > 0 ? list[0].id : null);
            } else if (append) {
                setOrders(prev => {
                    const seen = new Set(prev.map(o => o.id));
                    return [...prev, ...list.filter(o => !seen.has(o.id))];
                });
            } else {
                setOrders(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch orders", error);
        } finally {
            if (append && !isFocused) setLoadingMoreOrders(false);
            else setLoading(false);
        }
    }, [focusOrderId, dateRange.start, dateRange.end, dateType, debouncedPartnerFilter, statusFilter, selectedMajorGroupId, hideCompleted, orders.length]);

    const fetchGroups = async () => {
        try {
            const res = await api.get('/product/groups/');
            setGroups(res.data || []);
        } catch (error) {
            console.error("Failed to fetch groups", error);
        }
    };

    useEffect(() => {
        fetchGroups();
        return () => {
            if (fetchAbortRef.current) fetchAbortRef.current.abort();
        };
    }, []);

    // 고객사 필터: 400ms debounce
    useEffect(() => {
        const timer = setTimeout(() => {
            setDebouncedPartnerFilter(partnerFilter);
        }, 400);
        return () => clearTimeout(timer);
    }, [partnerFilter]);

    // 필터 변경 시 1페이지 재조회 (납품현황 리스트 탭일 때만)
    useEffect(() => {
        if (currentTab === 'list') {
            fetchOrders({ append: false });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentTab, focusOrderId, debouncedPartnerFilter, selectedMajorGroupId, dateRange.start, dateRange.end, dateType, statusFilter, hideCompleted]);

    const handleDownloadExcel = async () => {
        let exportOrders = displayedOrders;
        try {
            const params = new URLSearchParams();
            if (dateRange.start) params.append('start_date', dateRange.start);
            if (dateRange.end) params.append('end_date', dateRange.end);
            params.append('date_type', dateType);
            if (debouncedPartnerFilter) params.append('partner_name', debouncedPartnerFilter);
            if (statusFilter !== 'ALL') params.append('status', statusFilter);
            if (selectedMajorGroupId) params.append('major_group_id', selectedMajorGroupId);
            if (hideCompleted) params.append('hide_completed', 'true');
            const res = await api.get(`/sales/delivery-status?${params.toString()}`);
            if (Array.isArray(res.data)) {
                exportOrders = hideCompleted
                    ? res.data.filter(o => o.status !== 'DELIVERY_COMPLETED' && o.status !== 'DELIVERED' && o.status !== 'COMPLETED')
                    : res.data;
            }
        } catch (error) {
            console.error("Failed to fetch full delivery list for excel", error);
        }
        if (exportOrders.length === 0) {
            alert('다운로드할 데이터가 없습니다.');
            return;
        }
        const today = format(new Date(), 'yyyy-MM-dd');
        const periodLabel = dateRange.start && dateRange.end
            ? `${dateRange.start} ~ ${dateRange.end}`
            : '전체 기간';
        // 사업부명 (미선택이면 '전체')
        const groupName = selectedMajorGroupId
            ? (groups.find(g => g.id === Number(selectedMajorGroupId))?.name || '전체')
            : '전체';
        // 납품완료 숨김이면 '미납내역', 아니면 '납품관리'
        const docLabel = hideCompleted ? '미납내역' : '납품관리';
        const fileName = `${docLabel}-${groupName}-${periodLabel.replace(/[~:\s]/g, '_')}-${today.replace(/-/g, '')}.xlsx`;

        const header1 = [`${docLabel} 현황 (${groupName})`];
        const header2 = [`기간: ${periodLabel}`, `사업부: ${groupName}`, `작성일: ${today}`, `적용환율: 1 USD = ${exchangeRate.toLocaleString()} KRW (수출건 원화 환산 적용)`];
        const header3 = ['No', '고객사', '수주번호', '수주일', '납품예정일', '실납품일',
            '품명', '규격', '수주수량', '단가(원)', '수주금액(원)',
            '기납품수량', '잔량', '상태', '비고'];

        const statusLabel = (s) =>
            (s === 'DELIVERY_COMPLETED' || s === 'DELIVERED') ? '납품완료' :
            s === 'PARTIALLY_DELIVERED' ? '부분납품' :
            s === 'PRODUCTION_COMPLETED' ? '생산완료' :
            s === 'CONFIRMED' ? '확정' : (s || '-');

        const body = [];
        let no = 1;
        for (const ord of exportOrders) {
            const sLabel = statusLabel(ord.status);
            const latestDH = (ord.delivery_histories || []).reduce(
                (a, b) => ((a.delivery_date || '') > (b.delivery_date || '') ? a : b), {}
            );
            const actualDate = latestDH.delivery_date || '-';

            if (!ord.items || ord.items.length === 0) {
                body.push([no++, ord.partner?.name || '-', ord.order_no || '-',
                    ord.order_date || '-', ord.delivery_date || '-', actualDate,
                    '-', '-', 0, 0, 0, 0, 0, sLabel, ord.note || '']);
            } else {
                for (const it of ord.items) {
                    const qty = it.quantity || 0;
                    const delivered = it.delivered_quantity || 0;
                    const rawUnitPrice = it.unit_price || 0;
                    const isUSD = (it.currency || 'KRW') === 'USD';
                    // USD 통화인 경우 환율 적용하여 원화로 환산
                    const unitPrice = isUSD ? Math.round(rawUnitPrice * exchangeRate) : rawUnitPrice;
                    body.push([no++, ord.partner?.name || '-', ord.order_no || '-',
                        ord.order_date || '-', ord.delivery_date || '-', actualDate,
                        it.product?.name || '-',
                        it.specification || it.product?.specification || '-',
                        qty, unitPrice, qty * unitPrice, delivered, qty - delivered,
                        sLabel, ord.note || '']);
                }
            }
        }

        // 합계행
        const totalOrderAmt = body.reduce((s, r) => s + (r[10] || 0), 0);
        const totalDelivered = body.reduce((s, r) => s + (r[11] || 0), 0);
        body.push(['합계', '', '', '', '', '', '', '', '', '', totalOrderAmt, totalDelivered, '', '', '']);

        const ws = XLSX.utils.aoa_to_sheet([header1, [], header2, header3, ...body]);
        applyNumberFormatToSheet(ws, { colIndices: [8, 9, 10, 11, 12], startRow: 4 });

        const colWidths = header3.map((h, i) => {
            const maxLen = Math.max(
                h.length * 2,
                ...body.map(row => {
                    const val = formatDisplayWidth(row[i]);
                    return val.split('').reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
                })
            );
            return { wch: Math.min(maxLen + 2, 50) };
        });
        ws['!cols'] = colWidths;
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: header3.length - 1 } }];

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '납품관리');
        XLSX.writeFile(wb, fileName);
    };

    const handleDeliveryClick = (order) => {
        setSelectedOrder(order);
        setShowDeliveryModal(true);
    };

    const handleOpenDeliveryByOrderId = async (orderId) => {
        if (!orderId) return;
        const found = orders.find((o) => o.id === orderId);
        if (found) {
            handleDeliveryClick(found);
            return;
        }
        try {
            const res = await api.get(`/sales/delivery-status?order_id=${orderId}`);
            const orderObj = Array.isArray(res.data) ? res.data[0] : null;
            if (orderObj) {
                handleDeliveryClick(orderObj);
            } else {
                alert('해당 수주 정보를 찾을 수 없습니다.');
            }
        } catch (err) {
            console.error('Failed to fetch order for delivery modal', err);
            alert('수주 정보를 불러오는 데 실패했습니다.');
        }
    };

    const handleExpandToggle = (orderId) => {
        setExpandedOrder(expandedOrder === orderId ? null : orderId);
    };

    const openStatementModal = (ord, dh, initialTabId = 'original') => {
        const origItems = (dh.items || []).map(it => ({
            date: dh.delivery_date,
            item_name: it.order_item?.product?.name || '',
            product: it.order_item?.product || {},
            quantity: it.quantity,
            unit_price: it.order_item?.unit_price || 0,
        }));
        setStatementData({
            id: dh.id,
            delivery_id: dh.id,
            order_id: ord.id,
            delivery_no: dh.delivery_no,
            delivery_date: dh.delivery_date,
            order_no: ord.order_no,
            partner: ord.partner,
            override_partner_name: dh.override_partner_name || null,
            note: dh.note || '',
            remarks: dh.note || '',
            original_delivery_items: origItems,
            items: origItems,
            ...(dh.statement_json || {}),
            statement_json: dh.statement_json || {},
            initialTabId,
        });
        setShowStatementModal(true);
    };

    const handleDeleteDelivery = async (dhId) => {
        if (!window.confirm('이 납품 이력을 삭제하시겠습니까?\n\n삭제하면 수주의 납품 수량이 원래대로 복원됩니다.')) return;
        try {
            await api.delete(`/sales/delivery-histories/${dhId}`);
            fetchOrders({ append: false });
            setUndeliveredRefreshKey((k) => k + 1);
        } catch (err) {
            alert('삭제 실패: ' + (err?.response?.data?.detail || err.message));
        }
    };

    const handleForceComplete = async (ord) => {
        const msg = `[${ord.order_no}] ${ord.partner?.name}\n\n부분납품 상태의 수주를 납품완료로 강제 처리합니다.\n잔여 수량이 남아있더라도 납품완료 처리됩니다.\n\n계속하시겠습니까?`;
        if (!window.confirm(msg)) return;
        try {
            await api.patch(`/sales/orders/${ord.id}/status`, { status: 'DELIVERY_COMPLETED' });
            fetchOrders({ append: false });
            setUndeliveredRefreshKey((k) => k + 1);
        } catch (err) {
            alert('처리 실패: ' + (err?.response?.data?.detail || err.message));
        }
    };

    const handleSaveDeliveryEdit = async () => {
        if (!editHistoryModal) return;
        try {
            await api.put(`/sales/delivery-histories/${editHistoryModal.id}`, {
                note: editHistoryModal.note,
                delivery_date: editHistoryModal.delivery_date,
                tax_invoice_date: editHistoryModal.tax_invoice_date || null,
                items: editHistoryModal.items.map(it => ({
                    order_item_id: it.order_item_id,
                    quantity: it.quantity
                }))
            });
            setEditHistoryModal(null);
            fetchOrders({ append: false });
            setUndeliveredRefreshKey((k) => k + 1);
        } catch (err) {
            alert('수정 실패: ' + (err?.response?.data?.detail || err.message));
        }
    };

    return (
        <div className={embedded ? "w-full text-gray-100" : "min-h-screen bg-gray-900 text-gray-100 p-4 md:p-6"}>
            <div className={embedded ? "w-full space-y-4" : "w-full space-y-6"}>
                {!embedded && (
                    <>
                {/* Header Section */}
                <div className="flex flex-wrap justify-between items-center gap-4">
                    <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-3">
                            <div className="p-2 bg-blue-500/20 rounded-lg shrink-0">
                                <Truck className="w-7 h-7 text-blue-500" />
                            </div>
                            <h1 className="text-2xl lg:text-3xl font-black tracking-tight text-white whitespace-nowrap">
                                납품현황 및 관리
                            </h1>
                        </div>
                        <p className="text-sm text-gray-500 font-medium">Delivery & Shipments Management System</p>
                    </div>

                    {/* Stats Cards */}
                    <div className="flex flex-wrap gap-3 shrink-0">
                        <div className="bg-gray-900 border border-gray-800 p-3.5 rounded-2xl min-w-[165px]">
                            <p className="text-[10px] font-black text-gray-500 uppercase tracking-widest mb-1">Total Active Orders</p>
                            <div className="flex items-center justify-between">
                                <span className="text-2xl font-black text-white">{totalCount ?? displayedOrders.length}</span>
                                <Package className="w-5 h-5 text-blue-500" />
                            </div>
                        </div>
                        <div className="bg-gray-900 border border-gray-800 p-3.5 rounded-2xl min-w-[165px]">
                            <p className="text-[10px] font-black text-gray-500 uppercase tracking-widest mb-1">Delivered Today</p>
                            <div className="flex items-center justify-between">
                                <span className="text-2xl font-black text-green-500">0</span>
                                <CheckCircle2 className="w-5 h-5 text-green-500" />
                            </div>
                        </div>
                    </div>
                </div>

                {/* Tabs */}
                <div className="flex items-center gap-2 border-b border-gray-800 pb-0">
                    <button
                        type="button"
                        onClick={() => setActiveTab('list')}
                        className={cn(
                            "px-4 py-2.5 text-sm font-bold border-b-2 transition-colors whitespace-nowrap",
                            currentTab === 'list'
                                ? "border-blue-500 text-blue-400"
                                : "border-transparent text-gray-400 hover:text-gray-200"
                        )}
                    >
                        납품현황 리스트
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('undelivered')}
                        className={cn(
                            "px-4 py-2.5 text-sm font-bold border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5",
                            currentTab === 'undelivered'
                                ? "border-amber-400 text-amber-300"
                                : "border-transparent text-gray-400 hover:text-gray-200"
                        )}
                    >
                        <Package className="w-4 h-4" />
                        <span>품목별 미납현황</span>
                    </button>
                </div>
                    </>
                )}

                {currentTab === 'undelivered' ? (
                    <UndeliveredItemsTab
                        groups={groups}
                        refreshKey={undeliveredRefreshKey}
                        onOpenDeliveryByOrderId={handleOpenDeliveryByOrderId}
                    />
                ) : (
                    <>
                {/* Filter section */}
                <Card sx={{
                    bgcolor: isDark ? '#111' : '#f8fafc',
                    border: isDark ? '1px solid #333' : '1px solid #cbd5e1',
                    borderRadius: '1.5rem',
                    p: 3
                }}>
                    <Grid container spacing={4} alignItems="center">
                        <Grid item xs={12} md={2}>
                            <div className="space-y-1">
                                <label className="text-[10px] font-black text-gray-500 uppercase tracking-widest ml-1">Business Unit</label>
                                <select
                                    value={selectedMajorGroupId}
                                    onChange={(e) => setSelectedMajorGroupId(e.target.value)}
                                    className={cn(
                                        "w-full border rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-blue-500 transition-all font-bold",
                                        isDark
                                            ? "bg-gray-900 border-gray-800 text-white"
                                            : "bg-white border-slate-300 text-slate-800"
                                    )}
                                >
                                    <option value="">전체 사업부</option>
                                    {groups.filter(g => g.type === 'MAJOR').map(g => (
                                        <option key={g.id} value={g.id}>{g.name}</option>
                                    ))}
                                </select>
                            </div>
                        </Grid>
                        <Grid item xs={12} md={2}>
                            <TextField
                                label="고객사명"
                                fullWidth
                                size="small"
                                value={partnerFilter}
                                onChange={(e) => setPartnerFilter(e.target.value)}
                                sx={{
                                    '& .MuiOutlinedInput-root': {
                                        color: isDark ? '#fff' : '#1e293b',
                                        '& fieldset': { borderColor: isDark ? '#333' : '#cbd5e1' }
                                    },
                                    '& .MuiInputLabel-root': { color: isDark ? '#666' : '#64748b' }
                                }}
                            />
                        </Grid>
                        <Grid item xs={12} md={5}>
                            <div className="flex items-center gap-3">
                                <select
                                    value={dateType}
                                    onChange={(e) => setDateType(e.target.value)}
                                    className={cn(
                                        "border rounded-xl px-2 py-2 text-xs focus:outline-none focus:border-blue-500 transition-all font-bold",
                                        isDark
                                            ? "bg-gray-900 border-gray-800 text-gray-400"
                                            : "bg-white border-slate-300 text-slate-600"
                                    )}
                                >
                                    <option value="order">수주일 기준</option>
                                    <option value="delivery">납품일 기준</option>
                                </select>
                                <TextField
                                    type="date"
                                    size="small"
                                    value={dateRange.start}
                                    onChange={(e) => setDateRange({ ...dateRange, start: e.target.value })}
                                    sx={{ '& .MuiOutlinedInput-root': { color: isDark ? '#fff' : '#1e293b', '& fieldset': { borderColor: isDark ? '#333' : '#cbd5e1' } } }}
                                />
                                <span className="text-gray-600">to</span>
                                <TextField
                                    type="date"
                                    size="small"
                                    value={dateRange.end}
                                    onChange={(e) => setDateRange({ ...dateRange, end: e.target.value })}
                                    sx={{ '& .MuiOutlinedInput-root': { color: isDark ? '#fff' : '#1e293b', '& fieldset': { borderColor: isDark ? '#333' : '#cbd5e1' } } }}
                                />
                            </div>
                        </Grid>
                        <Grid item xs={12} md={4} className="flex justify-end gap-4 items-center">
                            {/* 👇 체크박스 UI 추가 👇 */}
                            <label className="flex items-center gap-2 cursor-pointer text-sm font-bold text-gray-300 bg-gray-900/50 px-3 py-1.5 rounded-lg border border-gray-700 hover:bg-gray-800 transition-colors">
                                <input 
                                    type="checkbox" 
                                    checked={hideCompleted} 
                                    onChange={(e) => setHideCompleted(e.target.checked)} 
                                    className="w-4 h-4 rounded border-gray-600 text-blue-500 bg-gray-950 focus:ring-blue-500"
                                />
                                납품완료 숨기기
                            </label>
                            
                            <Button
                                variant="contained"
                                onClick={() => fetchOrders({ append: false })}
                                startIcon={<Search className="w-4 h-4" />}
                                sx={{ bgcolor: '#3b82f6', '&:hover': { bgcolor: '#2563eb' }, borderRadius: '0.75rem', px: 4, py: 1 }}
                            >
                                SEARCH
                            </Button>
                            <Button
                                variant="outlined"
                                onClick={handleDownloadExcel}
                                startIcon={<FileDown className="w-4 h-4" />}
                                sx={{ color: '#10b981', borderColor: '#10b981', '&:hover': { bgcolor: '#10b98120', borderColor: '#10b981' }, borderRadius: '0.75rem', px: 3, py: 1 }}
                            >
                                EXCEL
                            </Button>
                        </Grid>
                    </Grid>
                </Card>

                {focusOrderId && (
                    <div className="mb-3 px-4 py-2.5 rounded-lg bg-blue-950/40 border border-blue-700/60 flex items-center justify-between gap-3 text-sm">
                        <span className="text-blue-200">
                            선택한 수주 내역만 표시 중입니다
                            {orders[0] ? ` (${orders[0].order_no || `#${orders[0].id}`}${orders[0].partner?.name ? ` · ${orders[0].partner.name}` : ''})` : ''}
                        </span>
                        {onClearFocusOrder && (
                            <button
                                type="button"
                                onClick={onClearFocusOrder}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-blue-600/30 hover:bg-blue-600/50 text-blue-100 border border-blue-500/50 text-xs font-medium transition-colors whitespace-nowrap"
                            >
                                <X className="w-3.5 h-3.5" />
                                전체 납품현황 보기
                            </button>
                        )}
                    </div>
                )}

                {/* Orders List */}
                <Card sx={{ bgcolor: '#0a0a0a', border: '1px solid #222', borderRadius: '2rem', overflow: 'hidden' }}>
                    {loading ? (
                        <div className="p-20 flex flex-col items-center justify-center gap-4">
                            <CircularProgress sx={{ color: '#3b82f6' }} />
                            <p className="text-gray-500 animate-pulse font-black italic tracking-widest text-xs">PROCESSING DATA...</p>
                        </div>
                    ) : (
                        <div className="overflow-x-auto">
                            <ResizableTable
                                columns={DELIVERY_COLS}
                                className="w-full text-left"
                                theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                                thClassName="px-6 py-4"
                            >
                                    {displayedOrders.map((ord) => (
                                        <React.Fragment key={ord.id}>
                                            <tr 
                                                onClick={() => handleExpandToggle(ord.id)} 
                                                className={cn(
                                                    "cursor-pointer group transition-all duration-300 hover:bg-gray-800/40 border-b border-gray-800 text-gray-300",
                                                    expandedOrder === ord.id && "bg-gray-800/30",
                                                    focusOrderId && Number(focusOrderId) === ord.id && "ring-1 ring-inset ring-blue-500/70 bg-blue-950/25"
                                                )}
                                            >
                                                <td className="px-6 py-5">
                                                    <div className="font-bold text-gray-200">{ord.partner?.name}</div>
                                                    {onNavigateToOrder ? (
                                                        <button
                                                            type="button"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                onNavigateToOrder(ord);
                                                            }}
                                                            className="block text-[11px] text-blue-400 hover:text-blue-300 hover:underline font-mono mt-0.5 text-left"
                                                            title="수주관리에서 해당 수주 보기"
                                                        >
                                                            {ord.order_no}
                                                        </button>
                                                    ) : (
                                                        <div className="text-[10px] text-gray-600 font-mono mt-0.5">{ord.order_no}</div>
                                                    )}
                                                </td>
                                                <td className="px-6 py-5 text-sm font-bold text-gray-300">
                                                    {(() => {
                                                        const pNames = ord.items?.map(it => it.product?.name).filter(Boolean);
                                                        if (!pNames || pNames.length === 0) return '-';
                                                        const first = pNames[0];
                                                        const cnt = pNames.length - 1;
                                                        return cnt > 0 ? `${first} 외 ${cnt}건` : first;
                                                    })()}
                                                </td>
                                                <td className="px-6 py-5 text-sm font-mono text-gray-400 whitespace-nowrap">{ord.order_date}</td>
                                                <td className="px-6 py-5 text-sm font-mono text-blue-400 font-bold whitespace-nowrap">{ord.delivery_date || '-'}</td>
                                                <td className="px-6 py-5 text-sm font-mono font-bold whitespace-nowrap">
                                                    {(() => {
                                                        // 납품이력 중 가장 최신 delivery_date 표시
                                                        const histories = ord.delivery_histories || [];
                                                        if (histories.length === 0) return <span className="text-gray-600">-</span>;
                                                        const latest = histories.reduce((a, b) =>
                                                            (a.delivery_date || '') > (b.delivery_date || '') ? a : b
                                                        );
                                                        return <span className="text-green-400">{latest.delivery_date || '-'}</span>;
                                                    })()}
                                                </td>
                                                <td className="px-6 py-5 text-sm max-w-[150px] truncate text-gray-400" title={ord.note}>{ord.note || '-'}</td>
                                                <td className="px-6 py-5 text-sm text-gray-400 whitespace-nowrap">{ord.items?.length || 0}</td>
                                                <td className="px-6 py-5 whitespace-nowrap">
                                                    <span className="text-sm font-black text-white">{formatCurrency(ord.total_amount || 0, ord.items?.[0]?.currency || 'KRW')}</span>
                                                </td>
                                                <td className="px-6 py-5 whitespace-nowrap">
                                                    <span className="text-sm font-black text-blue-400">{formatCurrency(ord.total_delivered_amount || 0, ord.items?.[0]?.currency || 'KRW')}</span>
                                                </td>
                                                <td className="px-6 py-5">
                                                    {/* 상태 배지 */}
                                                    <div className={`inline-flex items-center px-2 py-1 rounded text-[10px] font-black italic tracking-tighter ${
                                                        (ord.status === 'COMPLETED' || ord.status === 'DELIVERY_COMPLETED' || ord.status === 'DELIVERED') ? 'bg-green-500/10 text-green-500' :
                                                        (ord.status === 'PARTIALLY_DELIVERED' || ord.status === 'PRODUCTION_COMPLETED' || ord.status === 'CONFIRMED') ? 'bg-blue-500/10 text-blue-500' :
                                                        'bg-gray-800 text-gray-500'
                                                    }`}>
                                                        { (ord.status === 'DELIVERY_COMPLETED' || ord.status === 'DELIVERED') ? '납품완료' : 
                                                          ord.status === 'PARTIALLY_DELIVERED' ? '부분납품' :
                                                          ord.status === 'PRODUCTION_COMPLETED' ? '생산완료' :
                                                          ord.status === 'CONFIRMED' ? '확정' : ord.status}
                                                    </div>
                                                    {/* 부분납품 → 납품완료 강제처리 버튼 */}
                                                    {ord.status === 'PARTIALLY_DELIVERED' && (
                                                        <button
                                                            onClick={(e) => { e.stopPropagation(); handleForceComplete(ord); }}
                                                            title="부분납품 상태를 납품완료로 강제 처리"
                                                            className="mt-1 block px-2 py-0.5 bg-green-900/40 hover:bg-green-700/60 text-green-400 border border-green-800/60 rounded text-[9px] font-black tracking-tight transition-all active:scale-95"
                                                        >
                                                            ✓ 납품완료 처리
                                                        </button>
                                                    )}
                                                </td>
                                                <td className="px-4 py-5 text-center" onClick={(e) => e.stopPropagation()}>
                                                    {(() => {
                                                        const parsed = safeParseJSON(ord.attachment_file, []);
                                                        const files = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
                                                        if (files.length > 0) {
                                                            return (
                                                                <button
                                                                    type="button"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        setCurrentFiles(files);
                                                                        setFileModalTitle(`${ord.order_no || '수주'} 첨부파일`);
                                                                        setShowFileModal(true);
                                                                    }}
                                                                    className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 text-xs px-2 py-1 rounded bg-blue-900/20 hover:bg-blue-900/40 border border-blue-800/40 transition-colors whitespace-nowrap"
                                                                    title={`수주 첨부파일 보기 (${files.length}건)`}
                                                                >
                                                                    <Paperclip className="w-3.5 h-3.5" />
                                                                    <span>{files.length}</span>
                                                                </button>
                                                            );
                                                        }
                                                        return <span className="text-gray-600 text-xs">-</span>;
                                                    })()}
                                                </td>
                                                <td className="px-6 py-5 text-center">
                                                    <button
                                                        onClick={(e) => { e.stopPropagation(); handleDeliveryClick(ord); }}
                                                        className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-[10px] font-black italic shadow-lg shadow-blue-900/20 active:scale-95 transition-all"
                                                    >
                                                        DELIVERY
                                                    </button>
                                                </td>
                                                <td className="px-6 py-5 text-right">
                                                    <IconButton
                                                        size="small"
                                                        onClick={(e) => { e.stopPropagation(); handleExpandToggle(ord.id); }}
                                                        sx={{ color: expandedOrder === ord.id ? '#3b82f6' : '#555' }}
                                                    >
                                                        {expandedOrder === ord.id ? <ChevronDown /> : <ChevronRight />}
                                                    </IconButton>
                                                </td>
                                            </tr>

                                            {/* Expanded Detail Panel */}
                                            {expandedOrder === ord.id && (
                                                <tr className="bg-gray-900/30">
                                                    <td colSpan={DELIVERY_COLS.length} className="px-8 py-0 border-none">
                                                        <div className="py-6 grid grid-cols-2 gap-8 border-t border-gray-800/50">
                                                            {/* Items Detail Table */}
                                                            <div className="bg-gray-950/50 rounded-xl border border-gray-700 p-4 shadow-xl">
                                                                <h4 className="text-sm font-bold text-blue-400 mb-3 flex items-center gap-2">
                                                                    <Package className="w-4 h-4" /> 수주 품목 및 납품 잔량
                                                                </h4>
                                                                <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded">
                                                                    <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                                                        <tr>
                                                                            <th className="px-3 py-2 text-left">품목명</th>
                                                                            <th className="px-3 py-2 text-left">규격</th>
                                                                            <th className="px-3 py-2 text-right">수주량</th>
                                                                            <th className="px-3 py-2 text-right">기납품</th>
                                                                            <th className="px-3 py-2 text-right text-orange-400">잔량</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody className="divide-y divide-gray-800">
                                                                        {ord.items?.map(it => (
                                                                            <tr key={it.id} className="hover:bg-gray-800/30 border-b border-gray-800">
                                                                                <td className="py-2.5 font-medium text-gray-300">
                                                                                    {it.product?.name}
                                                                                </td>
                                                                                <td className="py-2.5 text-gray-400">
                                                                                    {it.specification || it.product?.specification || "-"}
                                                                                </td>
                                                                                <td className="py-2.5 text-right">{it.quantity?.toLocaleString()}</td>
                                                                                <td className="py-2.5 text-right text-green-500">{(it.delivered_quantity || 0).toLocaleString()}</td>
                                                                                <td className="py-2.5 text-right font-bold text-orange-400">{(it.quantity - (it.delivered_quantity || 0)).toLocaleString()}</td>
                                                                            </tr>
                                                                        ))}
                                                                    </tbody>
                                                                </table>
                                                            </div>

                                                            {/* Delivery History Section */}
                                                            <div className="bg-gray-950/50 rounded-xl border border-gray-700 p-4 shadow-xl">
                                                                <h4 className="text-sm font-bold text-green-400 mb-3 flex items-center gap-2">
                                                                    <Truck className="w-4 h-4" /> 납품 이력 (Delivery History)
                                                                </h4>
                                                                {ord.delivery_histories?.length > 0 ? (
                                                                    <div className="space-y-3 max-h-[240px] overflow-y-auto pr-2 scrollbar-thin scrollbar-thumb-gray-800">
                                                                        {ord.delivery_histories.map((dh) => {
                                                                            const extraStmts = dh.statement_json?.extra_statements || [];
                                                                            return (
                                                                            <div key={dh.id} className="bg-gray-900 border border-gray-800 rounded-lg p-3 flex flex-col gap-2 group">
                                                                                <div className="flex justify-between items-start gap-3">
                                                                                    <div className="w-full">
                                                                                        <div className="flex justify-between items-center mb-2">
                                                                                            <div>
                                                                                                <div className="flex items-center gap-2 flex-wrap">
                                                                                                    <span className="text-xs font-bold text-gray-300">{dh.delivery_date}</span>
                                                                                                    {dh.tax_invoice_date && (
                                                                                                        <span
                                                                                                            title="결산 매출 집계 시 이 세금계산서 발행일 기준으로 집계됩니다 (원본 거래명세서 날짜 유지)"
                                                                                                            className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/40"
                                                                                                        >
                                                                                                            🧾 계산서(매출기준): {dh.tax_invoice_date}
                                                                                                        </span>
                                                                                                    )}
                                                                                                </div>
                                                                                                <div className="text-[10px] text-gray-500 font-mono italic">{dh.delivery_no}</div>
                                                                                            </div>
                                                                                            <div className="text-right">
                                                                                                <div className="text-[10px] text-gray-400">총 납품액</div>
                                                                                                <div className="text-sm font-black text-blue-400">{formatCurrency(dh.delivery_amount || 0, dh.items?.[0]?.order_item?.currency || 'KRW')}</div>
                                                                                            </div>
                                                                                        </div>
                                                                                        {/* Minimal Items List */}
                                                                                        <div className="bg-black/20 rounded border border-gray-800/50 p-2 text-[10px] text-gray-400">
                                                                                            {dh.items?.map(it => {
                                                                                                const prodName = it.order_item?.product?.name || it.order_item?.product_name || '품목명 없음';
                                                                                                const prodSpec = it.order_item?.specification || it.order_item?.product?.specification;
                                                                                                return (
                                                                                                    <div key={it.id} className="flex items-center justify-between gap-2 py-0.5">
                                                                                                        <div
                                                                                                            className="min-w-0 flex-1 truncate"
                                                                                                            title={prodSpec ? `${prodName} | ${prodSpec}` : prodName}
                                                                                                        >
                                                                                                            <span className="text-gray-200 font-medium">{prodName}</span>
                                                                                                            {prodSpec && (
                                                                                                                <>
                                                                                                                    <span className="text-gray-600 mx-1.5">|</span>
                                                                                                                    <span className="text-gray-400">{prodSpec}</span>
                                                                                                                </>
                                                                                                            )}
                                                                                                        </div>
                                                                                                        <span className="w-12 text-right shrink-0">{it.quantity?.toLocaleString()}개</span>
                                                                                                        <span className="w-20 text-right font-bold text-gray-300 shrink-0">{formatCurrency(it.delivery_amount || 0, it.order_item?.currency || 'KRW')}</span>
                                                                                                    </div>
                                                                                                );
                                                                                            })}
                                                                                        </div>
                                                                                    </div>
                                                                                    <div className="flex flex-col gap-1.5 shrink-0">
                                                                                        <div className="flex gap-1.5">
                                                                                            <button
                                                                                                className="text-[10px] bg-blue-900/30 text-blue-400 border border-blue-900/50 px-2 py-1 rounded hover:bg-blue-900/50 flex items-center gap-1 whitespace-nowrap"
                                                                                                onClick={() => {
                                                                                                    if (dh.is_export) {
                                                                                                        setCiModalOrder(ord);
                                                                                                        setCiModalDeliveryId(dh.id);
                                                                                                        setCiModalInvoiceNo(dh.invoice_no || '');
                                                                                                        setCiModalDeliveryDate(dh.delivery_date || '');
                                                                                                        setShowCiModal(true);
                                                                                                    } else {
                                                                                                        openStatementModal(ord, dh, 'original');
                                                                                                    }
                                                                                                }}
                                                                                            >
                                                                                                <FileText className="w-3 h-3" /> {dh.is_export ? 'Invoice/PL' : '원본 명세서'}
                                                                                            </button>
                                                                                            {!dh.is_export && (
                                                                                                <button
                                                                                                    title="기존 명세서는 유지하고 결산·재고에 산정되지 않는 행정처리용 명세서를 추가합니다"
                                                                                                    className="text-[10px] bg-purple-900/30 text-purple-300 border border-purple-700/50 px-2 py-1 rounded hover:bg-purple-900/50 flex items-center gap-1 whitespace-nowrap"
                                                                                                    onClick={() => openStatementModal(ord, dh, '__new_extra__')}
                                                                                                >
                                                                                                    <Plus className="w-3 h-3" /> 행정용 추가
                                                                                                </button>
                                                                                            )}
                                                                                        </div>
                                                                                        <div className="flex gap-1.5 justify-end">
                                                                                            <button
                                                                                                className="text-[10px] bg-yellow-900/30 text-yellow-400 border border-yellow-900/50 px-2 py-1 rounded hover:bg-yellow-900/50 flex items-center gap-1 whitespace-nowrap"
                                                                                                onClick={() => setEditHistoryModal({
                                                                                                    id: dh.id,
                                                                                                    delivery_date: dh.delivery_date || '',
                                                                                                    tax_invoice_date: dh.tax_invoice_date || '',
                                                                                                    note: dh.note || '',
                                                                                                    items: dh.items.map(it => ({ ...it })) // clone items for editing
                                                                                                })}
                                                                                            >
                                                                                                ✏️ 수정
                                                                                            </button>
                                                                                            <button
                                                                                                className="text-[10px] bg-red-900/30 text-red-400 border border-red-900/50 px-2 py-1 rounded hover:bg-red-900/50 flex items-center gap-1 whitespace-nowrap"
                                                                                                onClick={() => handleDeleteDelivery(dh.id)}
                                                                                            >
                                                                                                🗑 삭제
                                                                                            </button>
                                                                                        </div>
                                                                                    </div>
                                                                                </div>

                                                                                {/* 저장된 행정처리용 추가 명세서 목록 (결산 미반영) */}
                                                                                {extraStmts.length > 0 && (
                                                                                    <div className="pt-1.5 border-t border-gray-800/80 flex items-center flex-wrap gap-1.5">
                                                                                        <span className="text-[10px] font-bold text-purple-400 mr-1">
                                                                                            📑 행정처리용 명세서 (결산 미반영):
                                                                                        </span>
                                                                                        {extraStmts.map((ext, idx) => (
                                                                                            <button
                                                                                                key={ext.id || idx}
                                                                                                onClick={() => openStatementModal(ord, dh, ext.id)}
                                                                                                className="text-[10px] bg-purple-950/60 hover:bg-purple-900/70 text-purple-200 border border-purple-700/60 px-2 py-0.5 rounded-md flex items-center gap-1 transition-colors"
                                                                                            >
                                                                                                <span>{ext.title || `행정용 #${idx + 1}`}</span>
                                                                                                {ext.totalSupply !== undefined && (
                                                                                                    <span className="text-purple-400 font-mono">
                                                                                                        (공급가 ₩{Number(ext.totalSupply || 0).toLocaleString()})
                                                                                                    </span>
                                                                                                )}
                                                                                            </button>
                                                                                        ))}
                                                                                    </div>
                                                                                )}
                                                                            </div>
                                                                            );
                                                                        })}
                                                                    </div>
                                                                ) : (
                                                                    <div className="text-center py-8 text-gray-600 text-xs italic">
                                                                        납품 이력이 없습니다.
                                                                    </div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </td>
                                                </tr>
                                            )}
                                        </React.Fragment>
                                    ))}
                                    {displayedOrders.length === 0 && (
                                        <tr>
                                            <td colSpan={DELIVERY_COLS.length} className="px-6 py-12 text-center text-gray-500">
                                                데이터가 없습니다.
                                            </td>
                                        </tr>
                                    )}
                            </ResizableTable>
                            <LoadMoreFooter
                                hasMore={hasMoreOrders}
                                loadingMore={loadingMoreOrders}
                                onLoadMore={() => fetchOrders({ append: true })}
                                loadedCount={displayedOrders.length}
                            />
                        </div>
                    )}
                </Card>
                    </>
                )}
            </div>

            {showDeliveryModal && selectedOrder && (
                <DeliveryModal
                    isOpen={showDeliveryModal}
                    onClose={() => {
                        setShowDeliveryModal(false);
                        setSelectedOrder(null);
                    }}
                    onSuccess={() => {
                        fetchOrders({ append: false });
                        setUndeliveredRefreshKey((k) => k + 1);
                    }}
                    order={selectedOrder}
                />
            )}
            {showFileModal && (
                <FileViewerModal
                    isOpen={showFileModal}
                    onClose={() => setShowFileModal(false)}
                    files={currentFiles}
                    title={fileModalTitle}
                />
            )}

            {showStatementModal && statementData && (
                <TransactionStatementModal
                    open={showStatementModal}
                    onClose={() => {
                        setShowStatementModal(false);
                        setStatementData(null);
                    }}
                    data={statementData}
                    onSuccess={() => {
                        fetchOrders({ append: false });
                    }}
                />
            )}
            {showCiModal && ciModalOrder && (
                <CommercialInvoiceModal
                    open={showCiModal}
                    onClose={() => { setShowCiModal(false); setCiModalOrder(null); }}
                    order={ciModalOrder}
                    deliveryId={ciModalDeliveryId}
                    deliveryDate={ciModalDeliveryDate}
                    initialInvoiceNo={ciModalInvoiceNo}
                    onSaved={() => fetchOrders({ append: false })}
                />
            )}
            {/* Delivery History Edit Modal */}
            {editHistoryModal && (
                <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center">
                    <div className="bg-gray-900 border border-gray-700 rounded-2xl p-8 w-full max-w-md shadow-2xl">
                        <h3 className="text-lg font-black text-white mb-6">📝 납품 이력 수정</h3>
                        <div className="space-y-4">
                            <div>
                                <label className="text-xs text-gray-400 font-bold block mb-1">납품 일자</label>
                                <input
                                    type="date"
                                    value={editHistoryModal.delivery_date}
                                    onChange={e => setEditHistoryModal(p => ({ ...p, delivery_date: e.target.value }))}
                                    className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-blue-500"
                                />
                            </div>
                            <div>
                                <div className="flex items-center justify-between mb-1">
                                    <label className="text-xs text-amber-400 font-bold">세금계산서 발행일 (매출귀속일 · 선택)</label>
                                    {editHistoryModal.tax_invoice_date && (
                                        <button
                                            type="button"
                                            onClick={() => setEditHistoryModal(p => ({ ...p, tax_invoice_date: '' }))}
                                            className="text-[11px] text-gray-400 hover:text-white underline"
                                        >
                                            초기화
                                        </button>
                                    )}
                                </div>
                                <input
                                    type="date"
                                    value={editHistoryModal.tax_invoice_date || ''}
                                    onChange={e => setEditHistoryModal(p => ({ ...p, tax_invoice_date: e.target.value }))}
                                    className="w-full bg-gray-800 border border-amber-500/40 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-amber-500"
                                />
                                <p className="mt-1 text-[11px] text-gray-400 leading-snug">
                                    ※ 비워두면 납품 일자 기준으로 결산 매출에 집계됩니다. 입력 시 원본 거래명세서 날짜는 그대로 유지되고 결산 매출만 이 날짜의 연·월로 집계됩니다.
                                </p>
                            </div>
                            <div>
                                <label className="text-xs text-gray-400 font-bold block mb-1">비고</label>
                                <textarea
                                    value={editHistoryModal.note}
                                    onChange={e => setEditHistoryModal(p => ({ ...p, note: e.target.value }))}
                                    rows={2}
                                    placeholder="비고 입력..."
                                    className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-blue-500 resize-none"
                                />
                            </div>

                            <Divider sx={{ bgcolor: '#333', my: 2 }} />

                            <div className="space-y-3">
                                <label className="text-xs text-blue-400 font-black uppercase tracking-widest block mb-2">납품 품목 수량 수정</label>
                                {editHistoryModal.items?.map((item, idx) => {
                                    const itemName = item.order_item?.product?.name || item.order_item?.product_name || '품목명 없음';
                                    const itemSpec = item.order_item?.specification || item.order_item?.product?.specification;
                                    return (
                                    <div key={item.id || idx} className="flex items-center justify-between gap-4 bg-gray-800/50 p-3 rounded-xl border border-gray-700">
                                        <div className="flex-1 min-w-0">
                                            <div className="text-xs font-bold text-gray-200 truncate" title={itemSpec ? `${itemName} | ${itemSpec}` : itemName}>
                                                {itemName}
                                                {itemSpec && <span className="ml-1.5 font-normal text-gray-400">| {itemSpec}</span>}
                                            </div>
                                            <div className="text-[10px] text-gray-500">
                                                단가: {formatCurrency(item.order_item?.unit_price || 0, item.order_item?.currency || 'KRW')} ·
                                                <span className="text-blue-400 font-bold ml-1">계: {formatCurrency(item.quantity * (item.order_item?.unit_price || 0), item.order_item?.currency || 'KRW')}</span>
                                            </div>
                                        </div>
                                        <div className="w-24">
                                            <input
                                                type="number"
                                                value={item.quantity}
                                                onChange={e => {
                                                    const newItems = [...editHistoryModal.items];
                                                    newItems[idx].quantity = Number(e.target.value);
                                                    setEditHistoryModal(p => ({ ...p, items: newItems }));
                                                }}
                                                className="w-full bg-gray-950 border border-gray-600 rounded-lg px-2 py-1.5 text-right text-white text-sm font-black focus:outline-none focus:border-blue-500"
                                            />
                                        </div>
                                    </div>
                                    );
                                })}
                            </div>
                        </div>
                        <div className="flex gap-3 mt-6 justify-end">
                            <button
                                onClick={() => setEditHistoryModal(null)}
                                className="px-4 py-2 rounded-lg text-sm text-gray-400 border border-gray-600 hover:bg-gray-800"
                            >
                                취소
                            </button>
                            <button
                                onClick={handleSaveDeliveryEdit}
                                className="px-5 py-2 rounded-lg text-sm font-bold bg-blue-600 hover:bg-blue-500 text-white"
                            >
                                저장
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default DeliveryPage;
