import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    Box, Typography, Button, Paper, Table, TableBody, TableCell,
    TableContainer, TableHead, TableRow, Chip, IconButton, Tabs, Tab, Checkbox, Tooltip, Collapse
} from '@mui/material';
import { 
    Add as AddIcon, Edit as EditIcon, Print as PrintIcon, Delete as DeleteIcon, 
    Description as DescIcon, AttachFile as AttachIcon, Send as SendIcon,
    CheckCircle as CheckCircleIcon
} from '@mui/icons-material';
import api from '../lib/api';
import { cn, safeParseJSON } from '../lib/utils';
import ResizableTable from '../components/ResizableTable';

const Card = ({ children, className }) => (
    <div className={cn("bg-gray-800 rounded-xl border border-gray-700", className)}>
        {children}
    </div>
);
import OutsourcingOrderModal from '../components/OutsourcingOrderModal';
import PurchaseSheetModal from '../components/PurchaseSheetModal';
import FileViewerModal from '../components/FileViewerModal';
import OrderModal from '../components/OrderModal';
import StockProductionModal from '../components/StockProductionModal';
import OrderReceiveModal from '../components/OrderReceiveModal';
import LoadMoreFooter from '../components/LoadMoreFooter';

const ORDERS_PAGE_SIZE = 50;



const PENDING_COLS = [
    { key: 'checkbox', label: '', width: 40, noResize: true },
    { key: 'order_no', label: '수주/재고번호', width: 150 },
    { key: 'client', label: '고객사', width: 120 },
    { key: 'target', label: '생산제품명', width: 200 },
    { key: 'process', label: '외주공정명', width: 200 },
    { key: 'partner', label: '외주처(계획)', width: 120 },
    { key: 'qty', label: '수량', width: 80 },
    { key: 'unit', label: '단위', width: 60 },
    { key: 'date', label: '계획일자', width: 100 },
    { key: 'remarks', label: '비고', width: 150 },
    { key: 'actions', label: '관리', width: 70, noResize: true },
];

const ORDER_COLS = [
    { key: 'order_no', label: '발주번호', width: 150 },
    { key: 'related_id', label: '수주정보', width: 180 },
    { key: 'order_date', label: '발주일자', width: 120 },
    { key: 'partner', label: '외주처', width: 150 },
    { key: 'process', label: '공정명', width: 150 },
    { key: 'count', label: '품목 수', width: 100 },
    { key: 'delivery', label: '납기일자', width: 120 },
    { key: 'actual_delivery', label: '실제납품일', width: 120 },
    { key: 'status', label: '상태', width: 115 },
    { key: 'actions', label: '관리', width: 250, noResize: true },
];

const OutsourcingPage = () => {
    const navigate = useNavigate();
    const [tabValue, setTabValue] = useState(0);
    const [orders, setOrders] = useState([]);
    const [pendingItems, setPendingItems] = useState([]);
    const [selectedPendingItems, setSelectedPendingItems] = useState([]);
    const [expandedOrderId, setExpandedOrderId] = useState(null);




    const [modalOpen, setModalOpen] = useState(false);
    const [selectedOrder, setSelectedOrder] = useState(null);
    const [initialModalItems, setInitialModalItems] = useState([]);

    // 견적의뢰서/구매발주서 모달
    const [sheetModalOpen, setSheetModalOpen] = useState(false);
    const [sheetOrder, setSheetOrder] = useState(null);
    const [sheetType, setSheetType] = useState('purchase_order');

    // 첨부파일 뷰어 모달
    const [showFileModal, setShowFileModal] = useState(false);
    const [viewingFiles, setViewingFiles] = useState([]);
    const [viewingFileTitle, setViewingFileTitle] = useState('');
    const [viewingTargetId, setViewingTargetId] = useState(null);

    // Source Information Modals
    const [sourceOrderModalOpen, setSourceOrderModalOpen] = useState(false);
    const [selectedSourceOrder, setSelectedSourceOrder] = useState(null);
    const [sourceStockModalOpen, setSourceStockModalOpen] = useState(false);
    const [selectedSourceStock, setSelectedSourceStock] = useState(null);

    // 품목별 입고 처리 다이얼로그
    const [receiveOrder, setReceiveOrder] = useState(null);
    const [receiveSubmitting, setReceiveSubmitting] = useState(false);

    // Filter states
    const [searchQuery, setSearchQuery] = useState('');
    const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
    const [hasMoreOrders, setHasMoreOrders] = useState(false);
    const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
    const ordersAbortRef = useRef(null);
    const [selectedPartnerId, setSelectedPartnerId] = useState(null);
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [partners, setPartners] = useState([]);
    const [selectedMajorGroupId, setSelectedMajorGroupId] = useState('');
    const [groups, setGroups] = useState([]);
    const [loading, setLoading] = useState(true);


    useEffect(() => {
        fetchPartners();
        fetchGroups();
        return () => {
            if (ordersAbortRef.current) ordersAbortRef.current.abort();
        };
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => {
            setDebouncedSearchQuery(searchQuery);
        }, 300);
        return () => clearTimeout(timer);
    }, [searchQuery]);

    const fetchGroups = async () => {
        try {
            const res = await api.get('/product/groups/');
            setGroups(res.data || []);
        } catch (error) {
            console.error("Failed to fetch groups", error);
        }
    };

    const fetchPartners = async () => {
        try {
            const res = await api.get('/basics/partners/');
            setPartners(res.data);
        } catch (err) {
            console.error("Fetch partners failed", err);
        }
    };

    const fetchOrders = useCallback(async ({ append = false } = {}) => {
        if (ordersAbortRef.current) ordersAbortRef.current.abort();
        const controller = new AbortController();
        ordersAbortRef.current = controller;

        const skip = append ? orders.length : 0;
        if (append) setLoadingMoreOrders(true);
        else setLoading(true);
        try {
            const params = {
                exclude_completed: true,
                skip,
                limit: ORDERS_PAGE_SIZE,
                product_name: debouncedSearchQuery || undefined,
                partner_id: selectedPartnerId || undefined,
                start_date: startDate || undefined,
                end_date: endDate || undefined,
                major_group_id: selectedMajorGroupId || undefined
            };

            const response = await api.get('/purchasing/outsourcing/orders/', { params, signal: controller.signal });
            const list = Array.isArray(response.data) ? response.data : [];
            setHasMoreOrders(list.length === ORDERS_PAGE_SIZE);
            if (append) {
                setOrders(prev => {
                    const seen = new Set(prev.map(o => o.id));
                    return [...prev, ...list.filter(o => !seen.has(o.id))];
                });
            } else {
                setOrders(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch outsourcing orders", error);
        } finally {
            if (append) setLoadingMoreOrders(false);
            else setLoading(false);
        }
    }, [debouncedSearchQuery, selectedPartnerId, startDate, endDate, selectedMajorGroupId, orders.length]);

    const fetchCompletedOrders = useCallback(async ({ append = false } = {}) => {
        if (ordersAbortRef.current) ordersAbortRef.current.abort();
        const controller = new AbortController();
        ordersAbortRef.current = controller;

        const skip = append ? orders.length : 0;
        if (append) setLoadingMoreOrders(true);
        else setLoading(true);
        try {
            const params = {
                status: 'COMPLETED',
                skip,
                limit: ORDERS_PAGE_SIZE,
                product_name: debouncedSearchQuery || undefined,
                partner_id: selectedPartnerId || undefined,
                start_date: startDate || undefined,
                end_date: endDate || undefined,
                major_group_id: selectedMajorGroupId || undefined
            };

            const response = await api.get('/purchasing/outsourcing/orders/', { params, signal: controller.signal });
            const list = Array.isArray(response.data) ? response.data : [];
            setHasMoreOrders(list.length === ORDERS_PAGE_SIZE);
            if (append) {
                setOrders(prev => {
                    const seen = new Set(prev.map(o => o.id));
                    return [...prev, ...list.filter(o => !seen.has(o.id))];
                });
            } else {
                setOrders(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch completed outsourcing orders", error);
        } finally {
            if (append) setLoadingMoreOrders(false);
            else setLoading(false);
        }
    }, [debouncedSearchQuery, selectedPartnerId, startDate, endDate, selectedMajorGroupId, orders.length]);

    useEffect(() => {
        if (tabValue === 0) {
            fetchPendingItems();
        } else if (tabValue === 1) {
            fetchOrders({ append: false });
        } else {
            fetchCompletedOrders({ append: false });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tabValue, debouncedSearchQuery, selectedPartnerId, startDate, endDate, selectedMajorGroupId]);


    const handleApprovalSubmit = async (order) => {
        if (!window.confirm("이 외주 발주서로 결재 요청을 진행하시겠습니까?")) return;

        const firstItemProcess = order.items?.[0]?.process_name || '외주공정';
        const customerName = order.related_customer_names || '재고용';
        const partnerName = order.partner?.name || '외주처미지정';

        let existingAttachments = [];
        try {
            if (order.attachment_file) {
                const parsed = safeParseJSON(order.attachment_file, []);
                existingAttachments = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
            }
        } catch (e) {
            console.error("Attachment parse error", e);
        }

        const isStockProduction = !!(order.items?.[0]?.plan?.stock_production);
        // 수주건: 고객사명 표시 (없으면 '고객사미지정')
        // 재고용: 고객사와 무관하게 '재고용' 고정 (ABC-재고용 형태 방지)
        const customerSuffix = isStockProduction
            ? '재고용'
            : (order.related_customer_names || '고객사미지정');

        const approvalPayload = {
            title: `[외주발주서] (${partnerName}) - ${firstItemProcess} - ${customerSuffix}`,
            doc_type: 'PURCHASE_ORDER',
            content: {
                title: '외 주 발 주 서',
                purchase_type: 'OUTSOURCING',
                order_no: order.order_no,
                partner_name: order.partner?.name,
                partner_phone: order.partner?.phone,
                partner_fax: order.partner?.fax,
                order_date: order.order_date,
                delivery_date: order.delivery_date,
                special_notes: order.note,
                items: (order.items || []).map((item, idx) => {
                    const baseName = item.product?.name || item.process_name || '';
                    const processName = item.process_name;
                    const displayName = (processName && item.product?.name && processName !== item.product?.name)
                        ? `${item.product.name} [${processName}]`
                        : baseName;
                    return {
                        idx: idx + 1,
                        name: displayName,
                        spec: item.product?.specification || '-',
                        qty: item.quantity,
                        price: item.unit_price,
                        pricing_type: item.pricing_type || 'UNIT',
                        unit_weight: item.unit_weight || 0,
                        total_weight: item.total_weight || 0,
                        weight_price: item.weight_price || 0,
                        total: item.pricing_type === 'WEIGHT'
                            ? (item.total_weight || 0) * (item.weight_price || item.unit_price || 0)
                            : item.quantity * (item.unit_price || 0)
                    };
                }),
                colWidths: [40, 200, 120, 60, 80, 100]
            },
            attachments_to_add: existingAttachments.map(a => ({
                filename: a.name || a.filename,
                url: a.url
            })),
            reference_id: order.id,
            reference_type: 'OUTSOURCING'
        };

        try {
            // 공통 결재선 로드 (설정된 결재선 없으면 결재선 없이 상신)
            const lineRes = await api.get('/approval/lines?doc_type=PURCHASE_ORDER');
            const customApprovers = (lineRes.data || []).map(line => ({
                staff_id: line.approver_id || line.staff_id || line.user_id || line.id || line.approver?.id || line.value,
                sequence: line.sequence
            })).filter(a => a.staff_id);

            const finalPayload = {
                ...approvalPayload,
                ...(customApprovers.length > 0 ? { custom_approvers: customApprovers } : {})
            };

            await api.post('/approval/documents', finalPayload);
            alert("결재 요청이 완료되었습니다.");
            navigate('/approval?mode=MY_WAITING');
        } catch (error) {
            console.error("Failed to submit approval", error);
            const errorMsg = error.response?.data?.detail
                ? (typeof error.response.data.detail === 'string' ? error.response.data.detail : JSON.stringify(error.response.data.detail))
                : error.message;
            alert("결재 요청 실패: " + errorMsg);
        }
    };
    const fetchPendingItems = async () => {
        setLoading(true);
        try {
            const params = {
                major_group_id: selectedMajorGroupId || undefined
            };
            const response = await api.get('/purchasing/outsourcing/pending-items/', { params });
            setPendingItems(response.data);
            setSelectedPendingItems([]);
        } catch (error) {
            console.error("Failed to fetch pending items", error);
        } finally {
            setLoading(false);
        }
    };

    const handleTabChange = (event, newValue) => {
        setTabValue(newValue);
    };

    const handleCreateClick = () => {
        setSelectedOrder(null);
        setInitialModalItems([]);
        setModalOpen(true);
    };

    const handleEditClick = (order) => {
        setSelectedOrder(order);
        setInitialModalItems([]);
        setModalOpen(true);
    };

    const handleDeleteOrder = async (orderId) => {
        if (!window.confirm("정말로 이 외주 발주를 삭제하시겠습니까?")) return;
        try {
            await api.delete(`/purchasing/outsourcing/orders/${orderId}`);
            alert("삭제되었습니다.");
            handleSuccess();
        } catch (error) {
            console.error("Delete failed", error);
            alert("삭제 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    const handleQuotationComplete = async (orderId) => {
        if (!window.confirm("견적 회신을 받으셨습니까? 견적완료 상태로 변경하시겠습니까? (완료 탭으로 이동하며, 재고는 변동되지 않습니다)")) return;
        try {
            await api.post(`/purchasing/outsourcing/orders/${orderId}/quotation-complete`);
            alert('견적완료 처리되었습니다.');
            handleSuccess();
        } catch (error) {
            console.error('Quotation complete failed', error);
            alert('처리 실패: ' + (error.response?.data?.detail || error.message));
        }
    };

    const handleCompleteOrder = (order) => {
        setReceiveOrder(order);
    };

    const handleCompleteConfirm = async ({ actual_delivery_date, items }) => {
        if (!receiveOrder) return;
        setReceiveSubmitting(true);
        try {
            const res = await api.post(`/purchasing/outsourcing/orders/${receiveOrder.id}/complete`, {
                actual_delivery_date,
                items,
            });
            alert(res.data?.message || '입고 처리되었습니다.');
            setReceiveOrder(null);
            handleSuccess();
        } catch (error) {
            console.error('Complete failed', error);
            alert('처리 실패: ' + (error.response?.data?.detail || error.message));
        } finally {
            setReceiveSubmitting(false);
        }
    };

    const handleDeleteAttachment = async (targetId, indexToRemove) => {
        if (!targetId) return;
        if (!window.confirm("정말로 이 첨부파일을 삭제하시겠습니까? (이 작업은 되돌릴 수 없습니다)")) return;

        try {
            const order = orders.find(o => o.id === targetId);
            if (!order) return;

            const files = safeParseJSON(order.attachment_file, []);
            const currentFiles = Array.isArray(files) ? files : [files];
            const newFiles = currentFiles.filter((_, idx) => idx !== indexToRemove);

            const res = await api.put(`/purchasing/outsourcing/orders/${targetId}`, { attachment_file: newFiles });
            const updatedOrder = res.data;

            setOrders(prev => prev.map(o => o.id === targetId ? updatedOrder : o));
            setViewingFiles(newFiles);
            if (newFiles.length === 0) setShowFileModal(false);

            alert("첨부파일이 삭제되었습니다.");
        } catch (error) {
            console.error("Failed to delete attachment", error);
            alert("첨부파일 삭제 실패");
        }
    };

    const handleCreateFromPending = () => {
        if (selectedPendingItems.length === 0) return;

        let itemsToOrder = pendingItems.filter(item => selectedPendingItems.includes(item.id));

        if (itemsToOrder.length === 1) {
            const refItem = itemsToOrder[0];
            const refOrderNo = refItem.plan?.order?.order_no || refItem.plan?.stock_production?.production_no;
            const refPartner = refItem.partner_name;

            if (refOrderNo && refPartner) {
                const relatedItems = pendingItems.filter(item => {
                    if (item.id === refItem.id) return false;
                    const orderNo = item.plan?.order?.order_no || item.plan?.stock_production?.production_no;
                    return orderNo === refOrderNo && item.partner_name === refPartner;
                });

                if (relatedItems.length > 0) {
                    if (window.confirm(`동일한 수주/재고 번호(${refOrderNo}) 및 외주처(${refPartner})를 가진 미발주 품목이 ${relatedItems.length}건 더 있습니다.\n\n하나의 발주서로 묶어서 처리하시겠습니까?`)) {
                        itemsToOrder = [...itemsToOrder, ...relatedItems];
                        setSelectedPendingItems(itemsToOrder.map(i => i.id));
                    }
                }
            }
        }

        setSelectedOrder(null);
        setInitialModalItems(itemsToOrder);
        setModalOpen(true);
    };

    const handleSuccess = () => {
        if (tabValue === 0) fetchPendingItems();
        else if (tabValue === 1) fetchOrders();
        else fetchCompletedOrders();
        setSelectedPendingItems([]);
        setModalOpen(false);
    };

    const handleSelectPendingItem = (id) => {
        if (selectedPendingItems.includes(id)) {
            setSelectedPendingItems(selectedPendingItems.filter(itemId => itemId !== id));
        } else {
            setSelectedPendingItems([...selectedPendingItems, id]);
        }
    };

    const handleSelectAllPending = (event) => {
        if (event.target.checked) {
            setSelectedPendingItems(pendingItems.map(item => item.id));
        } else {
            setSelectedPendingItems([]);
        }
    };

    const handleDeletePendingItem = async (itemId) => {
        if (!window.confirm("이 미발주 항목을 목록에서 삭제(완료 처리)하시겠습니까?\n(해당 생산계획의 모든 공정이 완료된 경우 생산완료 상태로 함께 복원됩니다.)")) return;
        try {
            await api.delete(`/purchasing/pending-items/${itemId}`);
            setSelectedPendingItems(prev => prev.filter(id => id !== itemId));
            fetchPendingItems();
        } catch (error) {
            console.error("Failed to delete pending item", error);
            alert("삭제 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    const handleDeleteSelectedPending = async () => {
        if (selectedPendingItems.length === 0) return;
        if (!window.confirm(`선택한 ${selectedPendingItems.length}개의 미발주 항목을 목록에서 삭제(완료 처리)하시겠습니까?\n(해당 생산계획의 모든 공정이 완료된 경우 생산완료 상태로 함께 복원됩니다.)`)) return;
        try {
            await api.post('/purchasing/pending-items/bulk-delete', { item_ids: selectedPendingItems });
            setSelectedPendingItems([]);
            fetchPendingItems();
        } catch (error) {
            console.error("Failed to bulk delete pending items", error);
            alert("일괄 삭제 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    const handleOpenSource = (item) => {
        if (item.plan?.order) {
            setSelectedSourceOrder(item.plan.order);
            setSourceOrderModalOpen(true);
        } else if (item.plan?.stock_production) {
            setSelectedSourceStock(item.plan.stock_production);
            setSourceStockModalOpen(true);
        }
    };

    return (
        <div className="space-y-6">
            {/* Tabs */}
            <div className="flex gap-2 border-b border-gray-700 print-safe-area">
                {['미발주 현황 (Pending)', '발주 현황 (Ordered)', '완료 내역 (Completed)'].map((label, index) => (
                    <button
                        key={index}
                        className={cn(
                            "px-4 py-2 text-sm font-medium transition-colors relative",
                            tabValue === index ? "text-blue-400" : "text-gray-400 hover:text-gray-300"
                        )}
                        onClick={() => handleTabChange(null, index)}
                    >
                        {label}
                        {tabValue === index && (
                            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-400" />
                        )}
                    </button>
                ))}
            </div>

            {/* Filter Section */}
            <Card className="p-4 flex flex-wrap gap-4 items-end mb-4 print-safe-area">
                <div className="flex-1 min-w-[150px] space-y-1">
                    <label className="text-xs text-gray-400">사업부</label>
                    <select
                        value={selectedMajorGroupId}
                        onChange={(e) => setSelectedMajorGroupId(e.target.value)}
                        className="w-full bg-gray-700 border-gray-600 outline-none focus:border-blue-500 rounded text-white px-3 py-2 text-sm h-[38px]"
                    >
                        <option value="">전체 사업부</option>
                        {groups.filter(g => g.type === 'MAJOR').map(g => (
                            <option key={g.id} value={g.id}>{g.name}</option>
                        ))}
                    </select>
                </div>
                {(tabValue === 1 || tabValue === 2) && (
                    <>
                        <div className="space-y-1">
                            <label className="text-xs text-gray-400">시작일</label>
                            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]" />
                        </div>
                        <div className="space-y-1">
                            <label className="text-xs text-gray-400">종료일</label>
                            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]" />
                        </div>
                        <div className="flex-1 min-w-[200px] space-y-1">
                            <label className="text-xs text-gray-400">외주처</label>
                            <select
                                value={selectedPartnerId || ''}
                                onChange={(e) => setSelectedPartnerId(e.target.value || null)}
                                className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]"
                            >
                                <option value="">전체 외주처</option>
                                {partners.filter(p => (p.partner_type && p.partner_type.includes('SUBCONTRACTOR')) || p.type === 'SUBCONTRACTOR').map(p => (
                                    <option key={p.id} value={p.id}>{p.name}</option>
                                ))}
                            </select>
                        </div>
                    </>
                )}
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">품명/품번</label>
                    <div className="relative">
                        <input type="text" placeholder="검색어 입력..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="w-[200px] bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm h-[38px]" />
                    </div>
                </div>
                <button
                    onClick={() => { setStartDate(''); setEndDate(''); setSelectedPartnerId(null); setSearchQuery(''); setSelectedMajorGroupId(''); }}
                    className="px-4 py-2 bg-gray-700 hover:bg-gray-600 text-gray-200 rounded text-sm h-[38px] transition-colors font-medium border border-gray-600"
                >
                    초기화
                </button>
            </Card>

            <Card className="p-0 overflow-hidden min-h-[500px]">
                <div className="overflow-x-auto p-3">


            {tabValue === 0 && (
                <>
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <Button
                                variant="outlined"
                                size="small"
                                onClick={() => {
                                    if (selectedPendingItems.length === pendingItems.length && pendingItems.length > 0) {
                                        setSelectedPendingItems([]);
                                    } else {
                                        setSelectedPendingItems(pendingItems.map(item => item.id));
                                    }
                                }}
                                disabled={!pendingItems || pendingItems.length === 0}
                            >
                                {selectedPendingItems.length === pendingItems?.length && pendingItems?.length > 0 ? '전체 해제' : '전체 선택'}
                            </Button>
                            {selectedPendingItems.length > 0 && (
                                <span className="text-xs text-blue-400 font-medium">
                                    {selectedPendingItems.length}개 선택됨
                                </span>
                            )}
                        </Box>
                        <Box sx={{ display: 'flex', gap: 1 }}>
                            <Button
                                variant="outlined"
                                color="error"
                                startIcon={<DeleteIcon />}
                                onClick={handleDeleteSelectedPending}
                                disabled={selectedPendingItems.length === 0}
                            >
                                선택 품목 삭제
                            </Button>
                            <Button
                                variant="contained"
                                startIcon={<AddIcon />}
                                onClick={handleCreateFromPending}
                                disabled={selectedPendingItems.length === 0}
                            >
                                선택 품목 발주 등록
                            </Button>
                        </Box>
                    </Box>
                    <ResizableTable
                        columns={PENDING_COLS}
                        className="w-full text-left text-sm"
                        theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                        thClassName="px-4 py-3"
                    >
                        {loading ? (
                            <tr><td colSpan={PENDING_COLS.length} className="px-4 py-12 text-center text-gray-400 animate-pulse">데이터 로딩 중...</td></tr>
                        ) : pendingItems?.length === 0 ? (
                            <tr><td colSpan={PENDING_COLS.length} className="px-4 py-12 text-center text-gray-500">발주 대기 중인 품목이 없습니다.</td></tr>
                        ) : (
                            pendingItems.map((item) => (
                                <tr 
                                    key={item.id} 
                                    className="hover:bg-gray-800/40 transition-colors cursor-pointer select-none divide-x divide-gray-700/30 text-gray-300"
                                    onClick={() => handleSelectPendingItem(item.id)}
                                >
                                    <td className="px-4 py-4 w-[40px]">
                                        <Checkbox checked={selectedPendingItems.includes(item.id)} size="small" />
                                    </td>
                                    <td className="px-4 py-4">
                                        <div className="flex items-center gap-1">
                                            {item.plan?.order ? (
                                                <Chip label="수주" size="small" sx={{ height: 18, fontSize: '0.6rem', bgcolor: '#e3f2fd', color: '#1976d2' }} />
                                            ) : (item.plan?.stock_production_order || item.plan?.stock_production || item.plan?.stock_production_order_id || item.plan?.stock_production_id) ? (
                                                <Chip label="재고" size="small" sx={{ height: 18, fontSize: '0.6rem', bgcolor: '#fff3e0', color: '#e65100', fontWeight: 'bold' }} />
                                            ) : null}
                                            <span className="font-bold text-blue-400">
                                                {item.plan?.order?.order_no || 
                                                 item.plan?.stock_production_order?.order_no || 
                                                 item.plan?.stock_production?.order?.order_no || 
                                                 item.plan?.stock_production?.production_no || 
                                                 item.plan?.stock_production?.batch_no || 
                                                 (item.plan ? '재고생산' : '-')}
                                            </span>
                                        </div>
                                    </td>
                                    <td className="px-4 py-4 truncate">
                                        {item.plan?.order?.partner?.name || 
                                         item.plan?.stock_production_order?.partner?.name || 
                                         item.plan?.stock_production?.order?.partner?.name || 
                                         item.plan?.stock_production?.partner?.name || 
                                         (item.client_name && item.client_name !== '-' ? item.client_name : '사내 생산')}
                                    </td>

                                    <td className="px-4 py-4 truncate">{item.product_name_of_plan || item.product?.name || '-'}</td>

                                    <td className="px-4 py-4">
                                        <div className="font-bold text-gray-200">{item.process_name || '-'}</div>
                                        <div className="text-xs text-gray-500">{item.product?.name} ({item.product?.specification || '-'})</div>
                                    </td>
                                    <td className="px-4 py-4 truncate">{item.partner_name || '-'}</td>
                                    <td className="px-4 py-4 font-bold">
                                        <div>{item.quantity}</div>
                                        {item.ordered_quantity > 0 && (
                                            <div className="text-[11px] text-amber-400 font-normal">
                                                (총 {item.original_quantity} 중 기발주 {item.ordered_quantity})
                                            </div>
                                        )}
                                    </td>
                                    <td className="px-4 py-4 text-gray-600">{item.product?.unit}</td>
                                    <td className="px-4 py-4 whitespace-nowrap">{item.start_date || item.plan?.plan_date || '-'}</td>
                                    <td className="px-4 py-4 truncate text-gray-500 max-w-[150px]" title={item.note}>{item.note}</td>
                                    <td className="px-4 py-4 text-center" onClick={(e) => e.stopPropagation()}>
                                        <Tooltip title="미발주 목록에서 삭제 (완료 복원)">
                                            <IconButton size="small" color="error" onClick={() => handleDeletePendingItem(item.id)}>
                                                <DeleteIcon fontSize="small" />
                                            </IconButton>
                                        </Tooltip>
                                    </td>
                                </tr>
                            ))
                        )}
                    </ResizableTable>
                    {!loading && (
                        <LoadMoreFooter
                            hasMore={hasMoreOrders}
                            loadingMore={loadingMoreOrders}
                            onLoadMore={() => {
                                if (tabValue === 1) fetchOrders({ append: true });
                                else fetchCompletedOrders({ append: true });
                            }}
                            loadedCount={orders.length}
                        />
                    )}
                </>
            )}

            {(tabValue === 1 || tabValue === 2) && (
                <>
                    <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 2 }}>
                        {tabValue === 1 && (
                            <Button variant="contained" startIcon={<AddIcon />} onClick={handleCreateClick}>
                                신규 외주 발주 직접 등록
                            </Button>
                        )}
                    </Box>
                    <ResizableTable
                        columns={ORDER_COLS}
                        className="w-full text-left text-sm"
                        theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                        thClassName="px-4 py-3"
                    >
                        {loading ? (
                            <tr><td colSpan={ORDER_COLS.length} className="px-4 py-12 text-center text-gray-400 animate-pulse">데이터 로딩 중...</td></tr>
                        ) : orders.length === 0 ? (
                            <tr><td colSpan={ORDER_COLS.length} className="px-4 py-12 text-center text-gray-500">{tabValue === 1 ? "진행 중인 외주 발주 내역이 없습니다." : "완료된 외주 발주 내역이 없습니다."}</td></tr>
                        ) : (
                            orders.map((order) => (
                                <OutsourcingOrderRow 
                                    key={order.id} 
                                    order={order} 
                                    expanded={expandedOrderId === order.id}
                                    onToggle={() => setExpandedOrderId(expandedOrderId === order.id ? null : order.id)}
                                    onEdit={handleEditClick}
                                    onDelete={handleDeleteOrder}
                                    onComplete={handleCompleteOrder}
                                    onQuotationComplete={handleQuotationComplete}
                                    onApproval={handleApprovalSubmit}
                                    onOpenFiles={(files, ord) => {
                                        setViewingFiles(files);
                                        setViewingFileTitle(ord.order_no);
                                        setViewingTargetId(ord.id);
                                        setShowFileModal(true);
                                    }}
                                    onRefresh={() => {
                                        if (tabValue === 0) fetchPendingItems();
                                        else if (tabValue === 1) fetchOrders();
                                        else fetchCompletedOrders();
                                    }}
                                    onOpenSheet={(ord, stype) => {
                                        setSheetOrder(ord);
                                        setSheetType(stype);
                                        setSheetModalOpen(true);
                                    }}
                                    readonly={tabValue === 2}
                                />
                            ))
                        )}
                    </ResizableTable>
                    {!loading && (
                        <LoadMoreFooter
                            hasMore={hasMoreOrders}
                            loadingMore={loadingMoreOrders}
                            onLoadMore={() => {
                                if (tabValue === 1) fetchOrders({ append: true });
                                else fetchCompletedOrders({ append: true });
                            }}
                            loadedCount={orders.length}
                        />
                    )}
                </>
            )}

            <OutsourcingOrderModal
                isOpen={modalOpen}
                onClose={() => setModalOpen(false)}
                onSuccess={handleSuccess}
                order={selectedOrder}
                initialItems={initialModalItems}
            />

            <PurchaseSheetModal
                isOpen={sheetModalOpen}
                onClose={() => setSheetModalOpen(false)}
                order={sheetOrder}
                sheetType={sheetType}
                orderType="outsourcing"
                onSave={() => {
                    if (tabValue === 1) fetchOrders();
                    else fetchCompletedOrders();
                }}
            />

            <FileViewerModal
                isOpen={showFileModal}
                onClose={() => setShowFileModal(false)}
                files={viewingFiles}
                title={viewingFileTitle}
                onDeleteFile={(index) => handleDeleteAttachment(viewingTargetId, index)}
            />

            <OrderModal
                isOpen={sourceOrderModalOpen}
                onClose={() => setSourceOrderModalOpen(false)}
                order={selectedSourceOrder}
                readonly={true}
            />

            <StockProductionModal
                isOpen={sourceStockModalOpen}
                onClose={() => setSourceStockModalOpen(false)}
                stockProduction={selectedSourceStock}
                readonly={true}
            />
            {/* 품목별 부분/전체 입고 처리 모달 */}
            <OrderReceiveModal
                order={receiveOrder}
                orderType="outsourcing"
                onClose={() => !receiveSubmitting && setReceiveOrder(null)}
                onSubmit={handleCompleteConfirm}
                submitting={receiveSubmitting}
            />
                </div>
            </Card>
        </div>
    );
};

const OutsourcingOrderRow = ({ order, expanded, onToggle, onEdit, onDelete, onComplete, onQuotationComplete, onApproval, onOpenFiles, onRefresh, onOpenSheet, readonly }) => {
    const [editingActualDate, setEditingActualDate] = useState(false);
    const [actualDateValue, setActualDateValue] = useState(order.actual_delivery_date || '');
    const [savingActualDate, setSavingActualDate] = useState(false);
    const canEditActualDate = order.status === 'COMPLETED' || order.status === 'PARTIAL' || Boolean(order.actual_delivery_date);

    const handleSaveActualDate = async () => {
        setSavingActualDate(true);
        try {
            await api.put(`/purchasing/outsourcing/orders/${order.id}`, {
                actual_delivery_date: actualDateValue || null,
            });
            setEditingActualDate(false);
            onRefresh();
        } catch (err) {
            console.error('Failed to update actual_delivery_date', err);
            alert('실제납기일 수정 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSavingActualDate(false);
        }
    };

    const getStatusChip = (status) => {
        switch(status) {
            case 'PENDING':
                return <Chip label="발주 대기" size="small" color="warning" sx={{ height: 20, fontSize: '0.7rem' }} />;
            case 'ORDERED':
                return <Chip label="발주 완료" size="small" color="primary" sx={{ height: 20, fontSize: '0.7rem' }} />;
            case 'PARTIAL':
                return <Chip label="부분 입고" size="small" color="warning" sx={{ height: 20, fontSize: '0.7rem' }} />;
            case 'QUOTATION':
                return <Chip label="견적의뢰 중" size="small" sx={{ height: 20, fontSize: '0.7rem', bgcolor: '#e1bee7', color: '#4a148c', fontWeight: 'bold' }} />;
            case 'QUOTATION_COMPLETE':
                return <Chip label="견적 완료" size="small" sx={{ height: 20, fontSize: '0.7rem', bgcolor: '#c8e6c9', color: '#1b5e20', fontWeight: 'bold' }} />;
            case 'COMPLETED':
                return <Chip label="입고 완료" size="small" color="success" sx={{ height: 20, fontSize: '0.7rem' }} />;
            case 'CANCELED':
                return <Chip label="취소됨" size="small" color="error" sx={{ height: 20, fontSize: '0.7rem' }} />;
            default:
                return <Chip label={status} size="small" sx={{ height: 20, fontSize: '0.7rem' }} />;
        }
    };

    return (
        <React.Fragment>
            <tr
                className={cn(
                    "hover:bg-gray-800/40 transition-colors select-none divide-x divide-gray-700/30 text-gray-300 cursor-pointer",
                    expanded && "bg-gray-800/30"
                )}
                onClick={onToggle}
                onDoubleClick={(e) => {
                    e.stopPropagation();
                    onEdit(order);
                }}
            >
                <td className="px-4 py-4">{order.order_no}</td>
                <td className="px-4 py-4">
                    <Box>
                        <div className="text-sm font-bold text-blue-400">
                            {order.order ? (
                                <span className="text-blue-400">[수주] {order.order.order_no}</span>
                            ) : order.related_sales_order_info ? (
                                <>
                                    {order.related_sales_order_info.includes('PO') || order.related_sales_order_info.includes('OS') ? (
                                        <span className="text-emerald-400">[재고] </span>
                                    ) : (
                                        <span className="text-blue-400">[수주] </span>
                                    )}
                                    <span className="text-blue-400">{order.related_sales_order_info}</span>
                                </>
                            ) : (
                                <span className="text-gray-400 font-normal">재고용</span>
                            )}
                        </div>
                        <div className="text-xs text-gray-300 mt-0.5 truncate" title={order.order?.partner?.name || order.related_customer_names || ''}>
                            {order.order?.partner?.name || order.related_customer_names || '-'}
                        </div>
                    </Box>
                </td>
                <td className="px-4 py-4">{order.order_date}</td>
                <td className="px-4 py-4 font-bold">{order.partner?.name}</td>
                <td className="px-4 py-4 whitespace-nowrap">
                    {(() => {
                        const items = order.items || [];
                        const processNames = [...new Set(items.map(i => i.process_name).filter(Boolean))];
                        if (processNames.length === 0) return <span className="text-gray-500">-</span>;
                        return <span className="text-xs text-blue-300 font-medium">{processNames.join(', ')}</span>;
                    })()}
                </td>
                <td className="px-4 py-4">{order.items.length} 품목</td>
                <td className="px-4 py-4 text-orange-600 font-bold">{order.delivery_date || '-'}</td>
                <td
                    className="px-4 py-4 font-bold"
                    onClick={editingActualDate ? (e) => e.stopPropagation() : undefined}
                    onDoubleClick={canEditActualDate ? (e) => e.stopPropagation() : undefined}
                >
                    {editingActualDate ? (
                        <div className="flex items-center gap-1 whitespace-nowrap">
                            <input
                                type="date"
                                value={actualDateValue}
                                onChange={(e) => setActualDateValue(e.target.value)}
                                className="bg-gray-800 border border-blue-500 rounded px-1.5 py-0.5 text-xs text-white focus:outline-none"
                                autoFocus
                            />
                            <button
                                type="button"
                                onClick={handleSaveActualDate}
                                disabled={savingActualDate}
                                className="px-1.5 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-[11px] font-medium disabled:opacity-50"
                            >
                                {savingActualDate ? '...' : '저장'}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    setActualDateValue(order.actual_delivery_date || '');
                                    setEditingActualDate(false);
                                }}
                                disabled={savingActualDate}
                                className="px-1.5 py-0.5 rounded bg-gray-700 hover:bg-gray-600 text-gray-200 text-[11px]"
                            >
                                취소
                            </button>
                        </div>
                    ) : canEditActualDate ? (
                        <Tooltip title="클릭하여 실제납기일 수정">
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setActualDateValue(order.actual_delivery_date || '');
                                    setEditingActualDate(true);
                                }}
                                className="inline-flex items-center gap-1 hover:underline cursor-pointer group whitespace-nowrap"
                            >
                                <span className={order.actual_delivery_date ? 'text-green-400' : 'text-gray-400'}>
                                    {order.actual_delivery_date || '미입력'}
                                </span>
                                <EditIcon sx={{ fontSize: 13, color: '#93c5fd', opacity: 0.7 }} />
                            </button>
                        </Tooltip>
                    ) : (
                        <span className="text-gray-500">-</span>
                    )}
                </td>
                <td className="px-4 py-4">
                    <div className="flex flex-col items-start gap-1">
                        {getStatusChip(order.status)}
                        {order.status === 'PARTIAL' && (() => {
                            const items = order.items || [];
                            const totalQty = items.reduce((s, it) => s + Number(it.quantity || 0), 0);
                            const recQty = items.reduce((s, it) => s + Number(it.received_quantity || 0), 0);
                            return totalQty > 0 ? (
                                <span className="text-[10px] font-mono text-amber-300">
                                    {recQty.toLocaleString()} / {totalQty.toLocaleString()}
                                </span>
                            ) : null;
                        })()}
                    </div>
                </td>
                <td className="px-4 py-4" onClick={(e) => e.stopPropagation()}>
                    <div className="flex gap-1 justify-center">
                        <Tooltip title="수정">
                            <IconButton size="small" color="primary" onClick={() => onEdit(order)}>
                                <EditIcon fontSize="small" />
                            </IconButton>
                        </Tooltip>
                        <Tooltip title="삭제">
                            <IconButton size="small" color="error" onClick={() => onDelete(order.id)}>
                                <DeleteIcon fontSize="small" />
                            </IconButton>
                        </Tooltip>
                        <Tooltip title="견적의뢰서">
                            <IconButton size="small" color="info" onClick={() => onOpenSheet(order, 'estimate_request')}>
                                <DescIcon fontSize="small" />
                            </IconButton>
                        </Tooltip>
                        <Tooltip title="외주발주서">
                            <IconButton size="small" color="success" onClick={() => onOpenSheet(order, 'purchase_order')}>
                                <PrintIcon fontSize="small" />
                            </IconButton>
                        </Tooltip>
                        {(order.status === 'PENDING' || order.status === 'ORDERED' || order.status === 'QUOTATION') && (
                            <Tooltip title="결재요청">
                                <IconButton size="small" color="primary" onClick={() => onApproval(order)}>
                                    <SendIcon fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                        {!readonly && order.status === 'QUOTATION' && (
                            <Tooltip title="견적완료 처리">
                                <IconButton size="small" color="secondary" onClick={() => onQuotationComplete(order.id)}>
                                    <CheckCircleIcon fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                        {!readonly && order.status !== 'COMPLETED' && order.status !== 'QUOTATION' && order.status !== 'QUOTATION_COMPLETE' && order.status !== 'CANCELED' && (
                            <Tooltip title="외주 입고 처리 (전체/부분)">
                                <IconButton size="small" color="success" onClick={() => onComplete(order)}>
                                    <CheckCircleIcon fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                        {(() => {
                            const files = safeParseJSON(order.attachment_file, []);
                            return (
                                <>
                                    {files.length > 0 && (
                                        <Tooltip title={`첨부파일 ${files.length}개`}>
                                            <IconButton size="small" sx={{ color: '#fbbf24' }} onClick={() => onOpenFiles(files, order)}>
                                                <AttachIcon fontSize="small" />
                                            </IconButton>
                                        </Tooltip>
                                    )}
                                    <input
                                        type="file"
                                        id={`os-file-${order.id}`}
                                        style={{ display: 'none' }}
                                        onChange={async (e) => {
                                            const file = e.target.files[0];
                                            if (!file) return;
                                            const formData = new FormData();
                                            formData.append('file', file);
                                            try {
                                                const uploadRes = await api.post('/upload', formData, {
                                                    headers: { 'Content-Type': 'multipart/form-data' }
                                                });
                                                const newFile = { name: uploadRes.data.filename, url: uploadRes.data.url };
                                                const updatedFiles = [...files, newFile];
                                                await api.put(`/purchasing/outsourcing/orders/${order.id}`, { attachment_file: updatedFiles });
                                                onRefresh();
                                            } catch (err) {
                                                console.error("Upload failed", err);
                                                alert("파일 업로드 실패");
                                            } finally {
                                                e.target.value = null;
                                            }
                                        }}
                                    />
                                    <Tooltip title="첨부파일 추가">
                                        <IconButton size="small" sx={{ color: '#93c5fd' }} onClick={() => document.getElementById(`os-file-${order.id}`).click()}>
                                            <AddIcon sx={{ fontSize: 18 }} />
                                        </IconButton>
                                    </Tooltip>
                                </>
                            );
                        })()}
                    </div>
                </td>
            </tr>
            {expanded && (
                <tr className="bg-gray-800/50">
                    <td colSpan={ORDER_COLS.length} className="p-0 border-none">
                        <div className="p-4 bg-gray-900 rounded-lg border border-gray-700 mx-4 my-2">
                            <h4 className="text-sm font-semibold mb-2 text-gray-300">외주 발주 상세 내역</h4>
                            <table className="w-full text-xs text-left text-gray-300 bg-gray-950 border border-gray-800 overflow-hidden rounded-md">
                                <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[11px] uppercase tracking-wider border-b border-gray-700">
                                    <tr>
                                        <th className="px-3 py-2">공정명/품목</th>
                                        <th className="px-3 py-2">규격</th>
                                        <th className="px-3 py-2 text-right">발주수량</th>
                                        <th className="px-3 py-2 text-right text-emerald-400">기입고</th>
                                        <th className="px-3 py-2 text-right text-amber-400">잔여수량</th>
                                        <th className="px-3 py-2 text-center">입고상태</th>
                                        <th className="px-3 py-2 text-right">단가</th>
                                        <th className="px-3 py-2 text-right">금액</th>
                                        <th className="px-3 py-2">비고</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-800">
                                    {(order.items || []).map((item) => {
                                        const qty = Number(item.quantity || 0);
                                        const rec = (order.status === 'COMPLETED' || item.status === 'COMPLETED') && !(item.received_quantity > 0)
                                            ? qty
                                            : Number(item.received_quantity || 0);
                                        const rem = Math.max(0, qty - rec);
                                        const unit = item.product?.unit || 'EA';
                                        return (
                                        <tr key={item.id} className="hover:bg-gray-800/30 border-b border-gray-800">
                                            <td className="px-3 py-2 font-bold">{item.product?.name}</td>
                                            <td className="px-3 py-2">{item.product?.specification}</td>
                                            <td className="px-3 py-2 text-right font-mono">{qty.toLocaleString()} {unit}</td>
                                            <td className="px-3 py-2 text-right font-mono text-emerald-400">{rec.toLocaleString()} {unit}</td>
                                            <td className="px-3 py-2 text-right font-mono font-bold text-amber-400">{rem.toLocaleString()} {unit}</td>
                                            <td className="px-3 py-2 text-center">
                                                {qty > 0 && rec >= qty ? (
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">입고완료</span>
                                                ) : rec > 0 ? (
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">부분입고</span>
                                                ) : (
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-800 text-gray-400 border border-gray-700">미입고</span>
                                                )}
                                            </td>
                                            <td className="px-3 py-2 text-right">{(item.unit_price || 0).toLocaleString()}</td>
                                            <td className="px-3 py-2 text-right font-bold text-blue-400">{(qty * (item.unit_price || 0)).toLocaleString()}</td>
                                            <td className="px-3 py-2 truncate max-w-[200px]" title={item.note}>{item.note}</td>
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
    );
};

export default OutsourcingPage;
