import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { safeParseJSON } from '../lib/utils';
import api from '../lib/api';
import { Plus, Search, FileText, Calendar, DollarSign, User, Package, Save, Download, Printer, X, Globe, Truck } from 'lucide-react';
import { cn } from '../lib/utils';
import Select from 'react-select';
import FileViewerModal from '../components/FileViewerModal';
import EstimateModal from '../components/EstimateModal';
import OrderModal from '../components/OrderModal';
import EstimateSheetModal from '../components/EstimateSheetModal';
import ExportQuotationPrintModal from '../components/ExportQuotationPrintModal';
import ResizableTable from '../components/ResizableTable';
import LoadMoreFooter from '../components/LoadMoreFooter';
import DeliveryPage from './DeliveryPage';
import { formatCurrency } from '../utils/currency';

const VALID_SALES_TABS = ['estimates', 'orders', 'delivery_list', 'undelivered'];

const SALES_PAGE_SIZE = 50;

const Card = ({ children, className }) => (
    <div className={cn("bg-gray-800 rounded-xl border border-gray-700", className)}>
        {children}
    </div>
);

const ESTIMATE_COLS = [
    { key: 'expand', label: '', width: 32, noResize: true },
    { key: 'date',   label: '견적일자',  width: 110 },
    { key: 'partner',label: '거래처',   width: 160 },
    { key: 'product_name', label: '품목명', width: 220 },
    { key: 'amount', label: '총 금액',  width: 130 },
    { key: 'items',  label: '품목 수',  width: 80 },
    { key: 'attach', label: '첨부파일', width: 90 },
    { key: 'note',   label: '비고',    width: 200 },
    { key: 'actions',label: '관리',   width: 120, noResize: true },
];
const ORDER_COLS = [
    { key: 'expand',  label: '', width: 32, noResize: true },
    { key: 'order_no',label: '수주번호',   width: 130 },
    { key: 'order_date',label:'수주일자', width: 110 },
    { key: 'delivery',label: '납품요청일', width: 110 },
    { key: 'actual',  label: '실 납품일', width: 110 },
    { key: 'partner', label: '거래처',   width: 150 },
    { key: 'product_name', label: '품목명', width: 220 },
    { key: 'status',  label: '상태 / 생산현황', width: 135 },
    { key: 'amount',  label: '총 금액',  width: 130 },
    { key: 'items',   label: '품목 수',  width: 80 },
    { key: 'attach',  label: '첨부파일', width: 90 },
    { key: 'note',    label: '비고',    width: 150 },
    { key: 'actions', label: '관리',   width: 145, noResize: true },
];

const SalesPage = () => {
    const [searchParams, setSearchParams] = useSearchParams();
    const [activeTab, setActiveTab] = useState(() => {
        const t = searchParams.get('tab');
        return VALID_SALES_TABS.includes(t) ? t : 'estimates';
    }); // 'estimates' | 'orders' | 'delivery_list' | 'undelivered'

    const rawOrderId = searchParams.get('orderId');
    const focusedOrderId = rawOrderId && !Number.isNaN(Number(rawOrderId)) ? Number(rawOrderId) : null;

    useEffect(() => {
        const t = searchParams.get('tab');
        if (t && VALID_SALES_TABS.includes(t) && t !== activeTab) {
            setActiveTab(t);
        }
    }, [searchParams, activeTab]);

    const handleTabChange = (tab) => {
        setActiveTab(tab);
        setSearchParams({ tab }, { replace: true });
    };

    const handleNavigateToDelivery = (ord) => {
        setActiveTab('delivery_list');
        setSearchParams({ tab: 'delivery_list', orderId: String(ord.id) }, { replace: true });
    };

    const handleNavigateToOrder = (ord) => {
        setActiveTab('orders');
        setSearchParams({ tab: 'orders', orderId: String(ord.id) }, { replace: true });
    };

    const handleClearFocusOrder = useCallback(() => {
        setSearchParams({ tab: activeTab }, { replace: true });
    }, [activeTab, setSearchParams]);
    const [estimates, setEstimates] = useState([]);
    const [orders, setOrders] = useState([]);
    const [loading, setLoading] = useState(true);
    const [hasMoreEstimates, setHasMoreEstimates] = useState(false);
    const [loadingMoreEstimates, setLoadingMoreEstimates] = useState(false);
    const [hasMoreOrders, setHasMoreOrders] = useState(false);
    const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
    const [partners, setPartners] = useState([]); // For filters
    const fetchAbortRef = useRef(null);

    // Modal States
    const [showEstimateModal, setShowEstimateModal] = useState(false);
    const [showOrderModal, setShowOrderModal] = useState(false);
    const [editingEstimate, setEditingEstimate] = useState(null);
    const [editingOrder, setEditingOrder] = useState(null);

    // Sheet Modal
    const [showSheetModal, setShowSheetModal] = useState(false);
    const [sheetEstimate, setSheetEstimate] = useState(null);

    // Export Quotation Print Modal
    const [showExportPrintModal, setShowExportPrintModal] = useState(false);
    const [exportPrintEstimate, setExportPrintEstimate] = useState(null);

    // Expand States
    const [expandedEstimates, setExpandedEstimates] = useState(new Set());
    const [expandedOrders, setExpandedOrders] = useState(new Set());

    const toggleEstimate = (id) => {
        const newSet = new Set(expandedEstimates);
        if (newSet.has(id)) newSet.delete(id);
        else newSet.add(id);
        setExpandedEstimates(newSet);
    };

    const toggleOrder = (id) => {
        const newSet = new Set(expandedOrders);
        if (newSet.has(id)) newSet.delete(id);
        else newSet.add(id);
        setExpandedOrders(newSet);
    };

    // File Viewer
    const [showFileModal, setShowFileModal] = useState(false);
    const [viewingFiles, setViewingFiles] = useState([]);
    const [viewingTargetId, setViewingTargetId] = useState(null); // Track ID for deletion
    const [viewingTargetType, setViewingTargetType] = useState('estimate'); // 'estimate' or 'order'

    // Filters
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [statusFilter, setStatusFilter] = useState('');
    const [selectedPartnerId, setSelectedPartnerId] = useState("");
    const [searchQuery, setSearchQuery] = useState("");
    const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
    const [selectedMajorGroupId, setSelectedMajorGroupId] = useState("");
    const [groups, setGroups] = useState([]);


    useEffect(() => {
        fetchPartners();
        fetchGroups();
        return () => {
            if (fetchAbortRef.current) fetchAbortRef.current.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => {
            setDebouncedSearchQuery(searchQuery);
        }, 300);
        return () => clearTimeout(timer);
    }, [searchQuery]);

    const fetchEstimates = useCallback(async ({ append = false } = {}) => {
        if (fetchAbortRef.current) fetchAbortRef.current.abort();
        const controller = new AbortController();
        fetchAbortRef.current = controller;

        const skip = append ? estimates.length : 0;
        if (append) setLoadingMoreEstimates(true);
        else setLoading(true);
        try {
            const params = { skip, limit: SALES_PAGE_SIZE };
            if (startDate) params.start_date = startDate;
            if (endDate) params.end_date = endDate;
            if (statusFilter) params.status = statusFilter;
            if (selectedPartnerId) params.partner_id = selectedPartnerId;
            if (debouncedSearchQuery) params.product_name = debouncedSearchQuery;
            if (selectedMajorGroupId) params.major_group_id = selectedMajorGroupId;

            const res = await api.get('/sales/estimates/', { params, signal: controller.signal });
            const list = Array.isArray(res.data) ? res.data : [];
            setHasMoreEstimates(list.length === SALES_PAGE_SIZE);
            if (append) {
                setEstimates(prev => {
                    const seen = new Set(prev.map(e => e.id));
                    return [...prev, ...list.filter(e => !seen.has(e.id))];
                });
            } else {
                setEstimates(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch estimates", error);
        } finally {
            if (append) setLoadingMoreEstimates(false);
            else setLoading(false);
        }
    }, [startDate, endDate, statusFilter, selectedPartnerId, debouncedSearchQuery, selectedMajorGroupId, estimates.length]);

    const fetchOrders = useCallback(async ({ append = false } = {}) => {
        if (fetchAbortRef.current) fetchAbortRef.current.abort();
        const controller = new AbortController();
        fetchAbortRef.current = controller;

        const isFocused = activeTab === 'orders' && Boolean(focusedOrderId);
        const skip = (append && !isFocused) ? orders.length : 0;
        if (append && !isFocused) setLoadingMoreOrders(true);
        else setLoading(true);
        try {
            const params = isFocused
                ? { order_id: focusedOrderId, skip: 0, limit: 1 }
                : { skip, limit: SALES_PAGE_SIZE };
            if (!isFocused) {
                if (startDate) params.start_date = startDate;
                if (endDate) params.end_date = endDate;
                if (statusFilter) params.status = statusFilter;
                if (selectedPartnerId) params.partner_id = selectedPartnerId;
                if (debouncedSearchQuery) params.product_name = debouncedSearchQuery;
                if (selectedMajorGroupId) params.major_group_id = selectedMajorGroupId;
            }

            const res = await api.get('/sales/orders/', { params, signal: controller.signal });
            const list = Array.isArray(res.data) ? res.data : [];
            setHasMoreOrders(!isFocused && list.length === SALES_PAGE_SIZE);
            if (isFocused) {
                setOrders(list);
                setExpandedOrders(list.length > 0 ? new Set([list[0].id]) : new Set());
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
    }, [activeTab, focusedOrderId, startDate, endDate, statusFilter, selectedPartnerId, debouncedSearchQuery, selectedMajorGroupId, orders.length]);

    useEffect(() => {
        if (activeTab === 'estimates') {
            fetchEstimates({ append: false });
        } else if (activeTab === 'orders') {
            fetchOrders({ append: false });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, focusedOrderId, startDate, endDate, statusFilter, selectedPartnerId, debouncedSearchQuery, selectedMajorGroupId]);

    // Note: Re-fetching on filter change

    const fetchPartners = async () => {
        try {
            const res = await api.get('/basics/partners/', { params: { type: 'CUSTOMER' } });
            setPartners(res.data);
        } catch (error) {
            console.error("Failed to fetch partners", error);
        }
    };
    
    const fetchGroups = async () => {
        try {
            const res = await api.get('/product/groups/');
            setGroups(res.data || []);
        } catch (error) {
            console.error("Failed to fetch groups", error);
        }
    };

    const handleEdit = (estimate) => {
        setEditingEstimate(estimate);
        setShowEstimateModal(true);
    };

    const handleDelete = async (estimateId) => {
        if (!window.confirm("정말로 삭제하시겠습니까?")) return;
        try {
            await api.delete(`/sales/estimates/${estimateId}`);
            alert("삭제되었습니다.");
            fetchEstimates({ append: false });
        } catch (error) {
            console.error("Delete failed", error);
            alert("삭제 실패");
        }
    };

    const handleEditOrder = (order) => {
        setEditingOrder(order);
        setShowOrderModal(true);
    };

    const handleDeleteOrder = async (orderId) => {
        if (!window.confirm("정말로 삭제하시겠습니까? 관련 생산 계획도 함께 삭제됩니다.")) return;
        try {
            await api.delete(`/sales/orders/${orderId}`);
            alert("삭제되었습니다.");
            fetchOrders({ append: false });
        } catch (error) {
            console.error("Delete failed", error);
            alert("삭제 실패");
        }
    };

    const handleDeleteAttachment = async (targetId, indexToRemove) => {
        if (!targetId) return;
        if (!window.confirm("정말로 이 첨부파일을 삭제하시겠습니까? (이 작업은 되돌릴 수 없습니다)")) return;

        try {
            const isEstimate = viewingTargetType === 'estimate';
            const endpoint = isEstimate ? `/sales/estimates/${targetId}` : `/sales/orders/${targetId}`;
            const targetList = isEstimate ? estimates : orders;
            const setList = isEstimate ? setEstimates : setOrders;

            const item = targetList.find(i => i.id === targetId);
            if (!item) return;

            const files = safeParseJSON(item.attachment_file, []);
            const currentFiles = Array.isArray(files) ? files : [files];
            const newFiles = currentFiles.filter((_, idx) => idx !== indexToRemove);

            const res = await api.put(endpoint, {
                attachment_file: newFiles
            });

            const updatedItem = res.data;
            setList(prev => prev.map(i => i.id === targetId ? updatedItem : i));

            if (viewingTargetId === targetId) {
                setViewingFiles(newFiles);
                if (newFiles.length === 0) setShowFileModal(false);
            }

            alert("첨부파일이 삭제되었습니다.");
        } catch (error) {
            console.error("Failed to delete attachment", error);
            alert("첨부파일 삭제 실패");
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex justify-between items-center">
                <h1 className="text-2xl font-bold text-white">영업 및 납품 관리</h1>
                {(activeTab === 'estimates' || activeTab === 'orders') && (
                    <button
                        onClick={() => activeTab === 'estimates' ? setShowEstimateModal(true) : setShowOrderModal(true)}
                        className="flex items-center gap-2 px-4 py-2 bg-blue-600 rounded-lg hover:bg-blue-500 text-white font-medium"
                    >
                        <Plus className="w-4 h-4" />
                        {activeTab === 'estimates' ? '신규 견적 등록' : '신규 수주 등록'}
                    </button>
                )}
            </div>

            {/* Tabs */}
            <div className="flex flex-wrap gap-2 border-b border-gray-700">
                <button
                    className={cn(
                        "px-4 py-2 text-sm font-medium transition-colors relative whitespace-nowrap",
                        activeTab === 'estimates' ? "text-blue-400" : "text-gray-400 hover:text-gray-300"
                    )}
                    onClick={() => handleTabChange('estimates')}
                >
                    견적 관리
                    {activeTab === 'estimates' && (
                        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-400" />
                    )}
                </button>
                <button
                    className={cn(
                        "px-4 py-2 text-sm font-medium transition-colors relative whitespace-nowrap",
                        activeTab === 'orders' ? "text-blue-400" : "text-gray-400 hover:text-gray-300"
                    )}
                    onClick={() => handleTabChange('orders')}
                >
                    수주 관리
                    {activeTab === 'orders' && (
                        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-400" />
                    )}
                </button>
                <button
                    className={cn(
                        "px-4 py-2 text-sm font-medium transition-colors relative whitespace-nowrap flex items-center gap-1.5",
                        activeTab === 'delivery_list' ? "text-blue-400" : "text-gray-400 hover:text-gray-300"
                    )}
                    onClick={() => handleTabChange('delivery_list')}
                >
                    <Truck className="w-4 h-4" />
                    <span>납품현황 리스트</span>
                    {activeTab === 'delivery_list' && (
                        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-400" />
                    )}
                </button>
                <button
                    className={cn(
                        "px-4 py-2 text-sm font-medium transition-colors relative whitespace-nowrap flex items-center gap-1.5",
                        activeTab === 'undelivered' ? "text-amber-300" : "text-gray-400 hover:text-gray-300"
                    )}
                    onClick={() => handleTabChange('undelivered')}
                >
                    <Package className="w-4 h-4" />
                    <span>품목별 미납현황</span>
                    {activeTab === 'undelivered' && (
                        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-amber-400" />
                    )}
                </button>
            </div>

            {(activeTab === 'delivery_list' || activeTab === 'undelivered') ? (
                <DeliveryPage
                    embedded
                    forcedTab={activeTab === 'undelivered' ? 'undelivered' : 'list'}
                    focusOrderId={activeTab === 'delivery_list' ? focusedOrderId : null}
                    onClearFocusOrder={handleClearFocusOrder}
                    onNavigateToOrder={handleNavigateToOrder}
                />
            ) : (
                <>
            {/* Content & Filters */}
            <Card className="p-4 flex flex-wrap gap-4 items-end mb-4">
                <div className="flex-1 min-w-[150px] space-y-1">
                    <label className="text-xs text-gray-400">사업부</label>
                    <Select
                        isClearable
                        placeholder="전체 사업부"
                        options={groups.filter(g => g.type === 'MAJOR').map(g => ({ value: g.id, label: g.name }))}
                        value={groups.find(g => g.id === selectedMajorGroupId) ? { value: selectedMajorGroupId, label: groups.find(g => g.id === selectedMajorGroupId).name } : null}
                        onChange={(opt) => {
                            if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                            setSelectedMajorGroupId(opt ? opt.value : "");
                        }}
                        styles={{
                            control: (base) => ({
                                ...base,
                                backgroundColor: '#374151',
                                borderColor: '#4b5563',
                                color: 'white',
                                fontSize: '0.875rem'
                            }),
                            input: (base) => ({ ...base, color: 'white' }),
                            placeholder: (base) => ({ ...base, color: '#9ca3af' }),
                            menu: (base) => ({ ...base, backgroundColor: '#1f2937', color: 'white', zIndex: 99 }),
                            option: (base, state) => ({
                                ...base,
                                backgroundColor: state.isFocused ? '#374151' : 'transparent',
                                color: 'white'
                            }),
                            singleValue: (base) => ({ ...base, color: 'white' })
                        }}
                    />
                </div>
                <div className="flex-1 min-w-[200px] space-y-1">
                    <label className="text-xs text-gray-400">거래처 검색</label>
                    <Select
                        isClearable
                        isSearchable
                        placeholder="거래처 선택 또는 타이핑 검색..."
                        noOptionsMessage={() => "거래처가 없습니다"}
                        options={partners.map(p => ({ value: p.id, label: p.name }))}
                        value={partners.find(p => p.id === selectedPartnerId) ? { value: selectedPartnerId, label: partners.find(p => p.id === selectedPartnerId).name } : null}
                        onChange={(opt) => {
                            if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                            setSelectedPartnerId(opt ? opt.value : "");
                        }}
                        styles={{
                            control: (base) => ({
                                ...base,
                                backgroundColor: '#374151',
                                borderColor: '#4b5563',
                                color: 'white',
                                fontSize: '0.875rem'
                            }),
                            input: (base) => ({ ...base, color: 'white' }),
                            placeholder: (base) => ({ ...base, color: '#9ca3af' }),
                            menu: (base) => ({ ...base, backgroundColor: '#1f2937', color: 'white', zIndex: 99 }),
                            option: (base, state) => ({
                                ...base,
                                backgroundColor: state.isFocused ? '#374151' : 'transparent',
                                color: 'white'
                            }),
                            singleValue: (base) => ({ ...base, color: 'white' })
                        }}
                    />
                </div>
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">품명/규격</label>
                    <div className="relative">
                        <input
                            type="text"
                            placeholder="검색어 입력..."
                            className="w-full bg-gray-700 border-gray-600 rounded text-white pl-9 pr-3 py-2 text-sm h-[38px]"
                            value={searchQuery}
                            onChange={(e) => {
                                if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                                setSearchQuery(e.target.value);
                            }}
                        />
                        <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    </div>
                </div>
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">시작일</label>
                    <input
                        type="date"
                        className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]"
                        value={startDate}
                        onChange={(e) => {
                            if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                            setStartDate(e.target.value);
                        }}
                    />
                </div>
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">종료일</label>
                    <input
                        type="date"
                        className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]"
                        value={endDate}
                        onChange={(e) => {
                            if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                            setEndDate(e.target.value);
                        }}
                    />
                </div>

                {activeTab === 'orders' && (
                    <div className="space-y-1">
                        <label className="text-xs text-gray-400">상태</label>
                        <select
                            className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]"
                            value={statusFilter}
                            onChange={(e) => {
                                if (activeTab === 'orders' && focusedOrderId) handleClearFocusOrder();
                                setStatusFilter(e.target.value);
                            }}
                        >
                            <option value="">전체 (Status)</option>
                            <option value="PENDING">대기</option>
                            <option value="CONFIRMED">확정</option>
                            <option value="PRODUCTION_COMPLETED">생산 완료</option>
                            <option value="PARTIALLY_DELIVERED">부분 납품</option>
                            <option value="DELIVERED">납품 완료</option>
                            <option value="CANCELLED">취소</option>
                        </select>
                    </div>
                )}
            </Card>

            {activeTab === 'orders' && focusedOrderId && (
                <div className="mb-3 px-4 py-2.5 rounded-lg bg-blue-950/40 border border-blue-700/60 flex items-center justify-between gap-3 text-sm">
                    <span className="text-blue-200">
                        선택한 수주 내역만 표시 중입니다
                        {orders[0] ? ` (${orders[0].order_no || `#${orders[0].id}`}${orders[0].partner?.name ? ` · ${orders[0].partner.name}` : ''})` : ''}
                    </span>
                    <button
                        type="button"
                        onClick={handleClearFocusOrder}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-blue-600/30 hover:bg-blue-600/50 text-blue-100 border border-blue-500/50 text-xs font-medium transition-colors whitespace-nowrap"
                    >
                        <X className="w-3.5 h-3.5" />
                        전체 수주 보기
                    </button>
                </div>
            )}

            <Card className="p-0 overflow-hidden min-h-[500px]">
                {loading ? (
                    <div className="p-8 text-center text-gray-400">로딩 중...</div>
                ) : (
                    <div className="overflow-x-auto">
                        <ResizableTable
                            columns={activeTab === 'estimates' ? ESTIMATE_COLS : ORDER_COLS}
                            className="text-left text-sm text-gray-400"
                            theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                            thClassName="px-4 py-3"
                        >
                            {activeTab === 'estimates' ? (
                                estimates.map((est) => (
                                    <React.Fragment key={est.id}>
                                        <tr
                                            className="hover:bg-gray-800/40 transition-colors cursor-pointer select-none divide-x divide-gray-700/30 text-gray-300 border-b border-gray-700/50"
                                            onClick={() => toggleEstimate(est.id)}
                                            onDoubleClick={() => handleEdit(est)}
                                        >
                                            <td className="px-2 py-4 text-center">{expandedEstimates.has(est.id) ? '▼' : '▶'}</td>
                                            <td className="px-4 py-4 whitespace-nowrap">{est.estimate_date}</td>
                                            <td className="px-4 py-4 font-medium text-white truncate">{est.partner?.name}</td>
                                            <td className="px-4 py-4 truncate text-gray-300">
                                                {est.items?.[0]?.product?.name || est.items?.[0]?.product_name || est.items?.[0]?.name}
                                                {est.items?.length > 1 ? ` 외 ${est.items.length - 1}건` : ''}
                                            </td>
                                            <td className="px-4 py-4 whitespace-nowrap">{formatCurrency(est.total_amount, est.items?.[0]?.currency || 'KRW')}</td>
                                            <td className="px-4 py-4 truncate">
                                                {est.is_export ? (
                                                    <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-emerald-900/40 text-emerald-400 border border-emerald-700/50">
                                                        <Globe className="w-3 h-3" /> {est.items?.length || 0}건
                                                    </span>
                                                ) : (
                                                    <span>{est.items?.length || 0} 건</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                                                {(() => {
                                                    const files = safeParseJSON(est.attachment_file, []);
                                                    if (Array.isArray(files) && files.length > 0) {
                                                        return (
                                                            <button onClick={(e) => { e.stopPropagation(); setViewingFiles(files); setViewingTargetId(est.id); setViewingTargetType('estimate'); setShowFileModal(true); }} className="flex items-center gap-1.5 text-blue-400 hover:text-blue-300 text-xs px-2 py-1 rounded bg-blue-900/20 hover:bg-blue-900/40 border border-blue-800/40 transition-colors" title="첨부파일 보기/다운로드">
                                                                <FileText className="w-3 h-3" />{files.length}개
                                                            </button>
                                                        );
                                                    }
                                                    return <span className="text-gray-600 text-xs">-</span>;
                                                })()}
                                            </td>
                                            <td className="px-4 py-4 truncate">{est.note}</td>
                                            <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                                                <div className="flex items-center gap-1">
                                                    {est.is_export ? (
                                                        <button onClick={() => { setExportPrintEstimate(est); setShowExportPrintModal(true); }} className="p-1 text-emerald-400 hover:text-emerald-300 hover:bg-gray-700 rounded" title="수출견적서 인쇄">
                                                            <Globe className="w-4 h-4" />
                                                        </button>
                                                    ) : (
                                                        <button onClick={() => { setSheetEstimate(est); setShowSheetModal(true); }} className="p-1 text-gray-400 hover:text-white hover:bg-gray-700 rounded" title="견적서 인쇄">
                                                            <Printer className="w-4 h-4" />
                                                        </button>
                                                    )}
                                                    <button onClick={() => handleEdit(est)} className="text-blue-400 hover:underline text-xs">수정</button>
                                                    <button onClick={() => handleDelete(est.id)} className="text-red-400 hover:underline text-xs ml-1">삭제</button>
                                                </div>
                                            </td>
                                        </tr>
                                        {expandedEstimates.has(est.id) && (
                                            <tr className="bg-gray-800/50">
                                                <td colSpan={ESTIMATE_COLS.length} className="px-6 py-4">
                                                    <div className="ml-4 p-4 bg-gray-900 rounded-lg border border-gray-700">
                                                        <h4 className="text-sm font-semibold mb-2 text-gray-300">견적 품목 상세</h4>
                                                        <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded">
                                                            <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                                                <tr>
                                                                    <th className="px-3 py-2 text-left">품목명</th>
                                                                    <th className="px-3 py-2 text-left">규격</th>
                                                                    <th className="px-3 py-2 text-right">수량</th>
                                                                    <th className="px-3 py-2 text-right">단가</th>
                                                                    <th className="px-3 py-2 text-right">공급가액</th>
                                                                </tr>
                                                            </thead>
                                                            <tbody className="divide-y divide-gray-800">
                                                                {est.items?.map((item, idx) => (
                                                                    <tr key={idx} className="hover:bg-gray-800/30 border-b border-gray-800">
                                                                        <td className="px-3 py-2">{item.product?.name || item.product_name || item.name}</td>
                                                                        <td className="px-3 py-2">{item.specification || item.product?.specification || '-'}</td>
                                                                        <td className="px-3 py-2 text-right">{item.quantity}</td>
                                                                        <td className="px-3 py-2 text-right">{formatCurrency(item.unit_price, item.currency || 'KRW')}</td>
                                                                        <td className="px-3 py-2 text-right">{formatCurrency(item.quantity * item.unit_price, item.currency || 'KRW')}</td>
                                                                    </tr>
                                                                ))}
                                                            </tbody>
                                                        </table>
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                ))
                            ) : (
                                orders.map((ord) => (
                                    <React.Fragment key={ord.id}>
                                        <tr
                                            className={cn(
                                                "hover:bg-gray-800/40 transition-colors cursor-pointer select-none divide-x divide-gray-700/30 text-gray-300 border-b border-gray-700/50",
                                                focusedOrderId === ord.id && "ring-1 ring-inset ring-blue-500/70 bg-blue-950/25"
                                            )}
                                            onClick={() => toggleOrder(ord.id)}
                                            onDoubleClick={() => handleEditOrder(ord)}
                                        >
                                            <td className="px-2 py-4 text-center">{expandedOrders.has(ord.id) ? '▼' : '▶'}</td>
                                            <td className="px-4 py-4 font-mono text-xs text-gray-300 whitespace-nowrap">{ord.order_no}</td>
                                            <td className="px-4 py-4 whitespace-nowrap">{ord.order_date}</td>
                                            <td className="px-4 py-4 text-orange-400 whitespace-nowrap">{ord.delivery_date || '-'}</td>
                                            <td className="px-4 py-4 text-emerald-400 whitespace-nowrap">{ord.actual_delivery_date || '-'}</td>
                                            <td className="px-4 py-4 font-medium text-white truncate">{ord.partner?.name}</td>
                                            <td className="px-4 py-4 truncate text-gray-300">
                                                {ord.items?.[0]?.product?.name || ord.items?.[0]?.product_name || ord.items?.[0]?.name}
                                                {ord.items?.length > 1 ? ` 외 ${ord.items.length - 1}건` : ''}
                                            </td>
                                            <td className="px-4 py-3">
                                                {(ord.status === 'DELIVERED' || ord.status === 'DELIVERY_COMPLETED') ? (
                                                    <span className="px-2 py-0.5 rounded text-xs font-medium bg-green-900/50 text-green-400 border border-green-700">
                                                        납품완료
                                                    </span>
                                                ) : ord.status === 'PRODUCTION_COMPLETED' ? (
                                                    <span className="px-2 py-0.5 rounded text-xs font-medium bg-blue-900/50 text-blue-400 border border-blue-700">
                                                        생산완료
                                                    </span>
                                                ) : ord.status === 'CANCELLED' ? (
                                                    <span className="px-2 py-0.5 rounded text-xs font-medium bg-gray-800 text-gray-400 border border-gray-700">
                                                        취소
                                                    </span>
                                                ) : (() => {
                                                    const pct = ord.production_progress ?? 0;
                                                    return (
                                                        <div className="w-full min-w-[96px] space-y-1">
                                                            <div className="flex items-center justify-between gap-1 text-[11px]">
                                                                <span className={cn(
                                                                    "font-medium truncate",
                                                                    ord.status === 'PARTIALLY_DELIVERED'
                                                                        ? "text-orange-400"
                                                                        : ord.has_production_plan
                                                                            ? "text-cyan-300"
                                                                            : "text-gray-400"
                                                                )}>
                                                                    {ord.status === 'PARTIALLY_DELIVERED'
                                                                        ? '부분납품'
                                                                        : ord.has_production_plan
                                                                            ? '생산진행'
                                                                            : '미계획'}
                                                                </span>
                                                                <span className={cn(
                                                                    "font-bold font-mono",
                                                                    pct > 0 ? "text-cyan-300" : "text-gray-400"
                                                                )}>
                                                                    {pct}%
                                                                </span>
                                                            </div>
                                                            <div className="w-full h-1.5 bg-gray-700 rounded-full overflow-hidden">
                                                                <div
                                                                    className={cn(
                                                                        "h-full rounded-full transition-all",
                                                                        pct >= 100 ? "bg-emerald-500" : "bg-blue-500"
                                                                    )}
                                                                    style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                                                                />
                                                            </div>
                                                        </div>
                                                    );
                                                })()}
                                            </td>
                                            <td className="px-4 py-4 whitespace-nowrap">{formatCurrency(ord.total_amount, ord.items?.[0]?.currency || 'KRW')}</td>
                                            <td className="px-4 py-4 truncate">{ord.items?.length || 0} 건</td>
                                            <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                                                {(() => {
                                                    const files = safeParseJSON(ord.attachment_file, []);
                                                    if (Array.isArray(files) && files.length > 0) {
                                                        return <button onClick={(e) => { e.stopPropagation(); setViewingFiles(files); setViewingTargetId(ord.id); setViewingTargetType('order'); setShowFileModal(true); }} className="flex items-center gap-1.5 text-blue-400 hover:text-blue-300 text-xs px-2 py-1 rounded bg-blue-900/20 hover:bg-blue-900/40 border border-blue-800/40 transition-colors" title="첨부파일 보기/다운로드"><FileText className="w-3 h-3" />{files.length}개</button>;
                                                    }
                                                    return <span className="text-gray-600 text-xs">-</span>;
                                                })()}
                                            </td>
                                            <td className="px-4 py-4 truncate">{ord.note}</td>
                                            <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                                                <div className="flex items-center gap-2 whitespace-nowrap">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleNavigateToDelivery(ord)}
                                                        className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300 hover:underline text-xs whitespace-nowrap"
                                                        title="납품현황 리스트에서 해당 수주 보기"
                                                    >
                                                        <Truck className="w-3.5 h-3.5" />
                                                        납품
                                                    </button>
                                                    <button onClick={() => handleEditOrder(ord)} className="text-blue-400 hover:underline text-xs">수정</button>
                                                    <button onClick={() => handleDeleteOrder(ord.id)} className="text-red-400 hover:underline text-xs">삭제</button>
                                                </div>
                                            </td>
                                        </tr>
                                        {expandedOrders.has(ord.id) && (
                                            <tr className="bg-gray-800/50">
                                                <td colSpan={ORDER_COLS.length} className="px-6 py-4">
                                                    <div className="ml-4 p-4 bg-gray-900 rounded-lg border border-gray-700">
                                                        <h4 className="text-sm font-semibold mb-2 text-gray-300">수주 품목 상세</h4>
                                                        <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded">
                                                            <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                                                <tr>
                                                                    <th className="px-3 py-2 text-left">품목명</th>
                                                                    <th className="px-3 py-2 text-left">규격</th>
                                                                    <th className="px-3 py-2 text-right">수량</th>
                                                                    <th className="px-3 py-2 text-right">단가</th>
                                                                    <th className="px-3 py-2 text-right">공급가액</th>
                                                                    <th className="px-3 py-2 text-center w-44">진행현황</th>
                                                                </tr>
                                                            </thead>
                                                            <tbody className="divide-y divide-gray-800">
                                                                {ord.items?.map((item, idx) => {
                                                                    const pStatus = item.production_status || (
                                                                        ord.status === 'CANCELLED' ? 'CANCELLED'
                                                                        : (ord.status === 'DELIVERED' || ord.status === 'DELIVERY_COMPLETED' || ((item.quantity || 0) > 0 && (item.delivered_quantity || 0) >= item.quantity)) ? 'DELIVERY_COMPLETED'
                                                                        : ord.status === 'PRODUCTION_COMPLETED' ? 'PRODUCTION_COMPLETED'
                                                                        : 'NO_PLAN'
                                                                    );
                                                                    const pct = item.production_progress ?? 0;
                                                                    const hasPartialDeliv = (item.delivered_quantity || 0) > 0 && (item.delivered_quantity || 0) < (item.quantity || 0);
                                                                    return (
                                                                    <tr key={idx} className="hover:bg-gray-800/30 border-b border-gray-800">
                                                                        <td className="px-3 py-2">{item.product?.name || item.product_name || item.name}</td>
                                                                        <td className="px-3 py-2">{item.specification || item.product?.specification || '-'}</td>
                                                                        <td className="px-3 py-2 text-right">{item.quantity}</td>
                                                                        <td className="px-3 py-2 text-right">{formatCurrency(item.unit_price, item.currency || 'KRW')}</td>
                                                                        <td className="px-3 py-2 text-right">{formatCurrency(item.quantity * item.unit_price, item.currency || 'KRW')}</td>
                                                                        <td className="px-3 py-2 text-center">
                                                                            {pStatus === 'CANCELLED' ? (
                                                                                <span className="inline-block px-2 py-0.5 rounded text-[11px] font-medium bg-gray-800 text-gray-400 border border-gray-700">
                                                                                    취소
                                                                                </span>
                                                                            ) : pStatus === 'DELIVERY_COMPLETED' ? (
                                                                                <span className="inline-block px-2 py-0.5 rounded text-[11px] font-medium bg-green-900/50 text-green-400 border border-green-700">
                                                                                    납품완료
                                                                                </span>
                                                                            ) : pStatus === 'PRODUCTION_COMPLETED' ? (
                                                                                <div className="inline-flex flex-col items-center gap-0.5">
                                                                                    <span className="inline-block px-2 py-0.5 rounded text-[11px] font-medium bg-blue-900/50 text-blue-400 border border-blue-700">
                                                                                        생산완료
                                                                                    </span>
                                                                                    {hasPartialDeliv && (
                                                                                        <span className="text-[10px] text-orange-400">
                                                                                            부분납품 ({item.delivered_quantity}/{item.quantity})
                                                                                        </span>
                                                                                    )}
                                                                                </div>
                                                                            ) : (
                                                                                <div className="w-full max-w-[160px] mx-auto space-y-1 text-left">
                                                                                    <div className="flex items-center gap-2">
                                                                                        <div className="flex-1 h-1.5 bg-gray-700 rounded-full overflow-hidden">
                                                                                            <div
                                                                                                className="h-full bg-blue-500 rounded-full transition-all"
                                                                                                style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                                                                                            />
                                                                                        </div>
                                                                                        <span className={cn(
                                                                                            "text-[11px] font-bold font-mono shrink-0",
                                                                                            pct > 0 ? "text-cyan-300" : "text-gray-400"
                                                                                        )}>
                                                                                            {pct}%
                                                                                        </span>
                                                                                    </div>
                                                                                    <div className="text-[10px] text-gray-400 truncate">
                                                                                        {(item.total_processes || 0) > 0
                                                                                            ? `${item.completed_processes || 0}/${item.total_processes} 공정`
                                                                                            : '생산 미계획'}
                                                                                        {hasPartialDeliv && (
                                                                                            <span className="text-orange-400 ml-1">
                                                                                                · 납품 {item.delivered_quantity}/{item.quantity}
                                                                                            </span>
                                                                                        )}
                                                                                    </div>
                                                                                </div>
                                                                            )}
                                                                        </td>
                                                                    </tr>
                                                                    );
                                                                })}
                                                            </tbody>
                                                        </table>
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                ))
                            )}
                            {(!loading && ((activeTab === 'estimates' && estimates.length === 0) || (activeTab === 'orders' && orders.length === 0))) && (
                                <tr><td colSpan={activeTab === 'estimates' ? ESTIMATE_COLS.length : ORDER_COLS.length} className="px-6 py-12 text-center text-gray-500">데이터가 없습니다.</td></tr>
                            )}
                        </ResizableTable>
                        <LoadMoreFooter
                            hasMore={activeTab === 'estimates' ? hasMoreEstimates : hasMoreOrders}
                            loadingMore={activeTab === 'estimates' ? loadingMoreEstimates : loadingMoreOrders}
                            onLoadMore={() => activeTab === 'estimates' ? fetchEstimates({ append: true }) : fetchOrders({ append: true })}
                            loadedCount={activeTab === 'estimates' ? estimates.length : orders.length}
                        />
                    </div>
                )}
            </Card>
                </>
            )}

            <FileViewerModal
                isOpen={showFileModal}
                onClose={() => {
                    setShowFileModal(false);
                    setViewingTargetId(null);
                }}
                files={viewingFiles}
                onDeleteFile={(index) => handleDeleteAttachment(viewingTargetId, index)}
            />

            <ExportQuotationPrintModal
                isOpen={showExportPrintModal}
                onClose={() => { setShowExportPrintModal(false); setExportPrintEstimate(null); }}
                estimate={exportPrintEstimate}
            />

            <EstimateModal
                isOpen={showEstimateModal}
                onClose={() => {
                    setShowEstimateModal(false);
                    setEditingEstimate(null);
                }}
                onSuccess={() => fetchEstimates({ append: false })}
                partners={partners}
                estimateToEdit={editingEstimate}
            />

            <OrderModal
                isOpen={showOrderModal}
                onClose={() => {
                    setShowOrderModal(false);
                    setEditingOrder(null);
                }}
                onSuccess={() => fetchOrders({ append: false })}
                partners={partners}
                orderToEdit={editingOrder}
            />

            <EstimateSheetModal
                isOpen={showSheetModal}
                onClose={() => {
                    setShowSheetModal(false);
                    setSheetEstimate(null);
                }}
                estimate={sheetEstimate}
                onSave={() => fetchEstimates({ append: false })}
            />
        </div>
    );
};

export default SalesPage;
