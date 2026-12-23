import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
    Dialog, DialogTitle, DialogContent, DialogActions, Button, TextField,
    Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Paper,
    IconButton, MenuItem, Box, Typography, Tooltip, Autocomplete, Switch
} from '@mui/material';
import { Add as AddIcon, Delete as DeleteIcon, History as HistoryIcon } from '@mui/icons-material';
import { Popover, List, ListItem, ListItemText, Divider } from '@mui/material';
import { useNavigate } from 'react-router-dom';
import { Printer, Pencil, Trash, ChevronRight, Plus } from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import PurchaseOrderTemplate from './PurchaseOrderTemplate';
import { EditableText, StampOverlay, ResizableTable } from './DocumentUtils';
import ProductModal from './ProductModal';
import OrderNoteHistoryPopover from './OrderNoteHistoryPopover';
import CreatableSelect from 'react-select/creatable';
import { createFilterOptions } from '@mui/material/Autocomplete';

const filter = (options, { inputValue }) => {
    return options.filter(option => 
        option.label.toLowerCase().includes(inputValue.toLowerCase())
    );
};

const selectStyles = {
    control: (base, state) => ({
        ...base,
        backgroundColor: 'var(--bg-surface)',
        borderColor: state.isFocused ? '#0071e3' : 'var(--border-default)',
        color: 'var(--text-primary)',
        minHeight: '34px',
        height: '34px',
        fontSize: '13px',
        borderRadius: '8px',
        boxShadow: 'none',
        '&:hover': {
            borderColor: '#0071e3'
        }
    }),
    valueContainer: (base) => ({
        ...base,
        padding: '0 8px',
        height: '34px',
    }),
    input: (base) => ({
        ...base,
        color: 'var(--text-primary)',
        margin: '0',
        padding: '0',
    }),
    indicatorsContainer: (base) => ({
        ...base,
        height: '34px',
    }),
    menu: (base) => ({
        ...base,
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-default)',
        borderRadius: '10px',
        zIndex: 9999,
        fontSize: '13px'
    }),
    option: (base, state) => ({
        ...base,
        backgroundColor: state.isSelected ? 'var(--color-primary)' : state.isFocused ? 'var(--bg-hover)' : 'transparent',
        color: state.isSelected ? '#ffffff' : 'var(--text-primary)',
        padding: '5px 10px',
        '&:active': {
            backgroundColor: 'var(--bg-selected)'
        }
    }),
    singleValue: (base) => ({
        ...base,
        color: 'var(--text-primary)',
    }),
    placeholder: (base) => ({
        ...base,
        color: 'var(--text-muted)',
    }),
    menuPortal: (base) => ({ ...base, zIndex: 10000 })
};

const ProductSelectionModal = ({ isOpen, onClose, onSelect, products }) => {
    const [searchTerm, setSearchTerm] = useState('');
    const filteredProducts = products.filter(p =>
        p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (p.specification && p.specification.toLowerCase().includes(searchTerm.toLowerCase()))
    );

    return (
        <Dialog open={isOpen} onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle>제품 선택</DialogTitle>
            <DialogContent>
                <TextField
                    fullWidth
                    label="검색 (품명 또는 규격)"
                    variant="outlined"
                    size="small"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    sx={{ mb: 2, mt: 1 }}
                />
                <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 400 }}>
                    <Table stickyHeader size="small">
                        <TableHead>
                            <TableRow>
                                <TableCell sx={{ fontWeight: 'bold' }}>품목명</TableCell>
                                <TableCell sx={{ fontWeight: 'bold' }}>규격</TableCell>
                                <TableCell align="right" sx={{ fontWeight: 'bold' }}>현재고</TableCell>
                                <TableCell sx={{ fontWeight: 'bold' }}>주거래처</TableCell>
                                <TableCell align="center" sx={{ fontWeight: 'bold' }}>선택</TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {filteredProducts.map((p) => (
                                <TableRow key={p.id}>
                                    <TableCell>{p.name}</TableCell>
                                    <TableCell>{p.specification || '-'}</TableCell>
                                    <TableCell align="right">{p.current_inventory || 0}</TableCell>
                                    <TableCell>{p.partner_name || '-'}</TableCell>
                                    <TableCell align="center">
                                        <Button size="small" variant="contained" onClick={() => onSelect(p)}>선택</Button>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </TableContainer>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>취소</Button>
                <Button onClick={() => window.print()} color="info">인쇄</Button>
            </DialogActions>
        </Dialog>
    );
};

const PurchaseOrderModal = ({ isOpen, onClose, onSuccess, order, initialItems, purchaseType }) => {
    const navigate = useNavigate();
    const { user: currentUser } = useAuth();
    const [partners, setPartners] = useState([]);
    const [products, setProducts] = useState([]);
    const [salesOrders, setSalesOrders] = useState([]);

    const [formData, setFormData] = useState({
        partner_id: '',
        order_id: '',
        order_date: new Date().toISOString().split('T')[0],
        delivery_date: '',
        actual_delivery_date: '',
        note: '',
        status: 'PENDING',
        purchase_type: purchaseType || 'PART',
        items: [],
        display_order_no: '' // For UI display of linked SO/SP
    });

    // History Popover State
    const [anchorEl, setAnchorEl] = useState(null);
    const [priceHistory, setPriceHistory] = useState([]);
    const [activeItemIndex, setActiveItemIndex] = useState(null);
    const [loadingHistory, setLoadingHistory] = useState(false);

    // 이전 비고 이력 Popover 상태
    const [noteAnchorEl, setNoteAnchorEl] = useState(null);
    const [noteTarget, setNoteTarget] = useState(null); // 'HEADER' | number
    const [noteHistory, setNoteHistory] = useState([]);
    const [loadingNoteHistory, setLoadingNoteHistory] = useState(false);
    const [activeTargetProc, setActiveTargetProc] = useState('');

    // New Product Registration Modal State
    const [newProductModalOpen, setNewProductModalOpen] = useState(false);
    const [newProductInitialName, setNewProductInitialName] = useState('');
    const [activeRowIndex, setActiveRowIndex] = useState(null);

    const [purchaseTypeState, setPurchaseTypeState] = useState(purchaseType || 'PART');
    const [isImport, setIsImport] = useState(false);     // 해외발주 여부
    const [vendorTel, setVendorTel] = useState('');
    const [vendorFax, setVendorFax] = useState('');
    const printRef = React.useRef(null);

    // ── Resizable Columns ─────────────────────────────────────
    const PO_LS_KEY = 'purchase_order_modal_col_widths';
    const PO_DEFAULT = { itemName: 200, spec: 150, material: 100, orderSize: 120, qty: 90, price: 110, amount: 110 };
    const [colW, setColW] = useState(() => {
        try { const s = localStorage.getItem(PO_LS_KEY); if (s) return JSON.parse(s); } catch {}
        return PO_DEFAULT;
    });
    const poResizingCol = useRef(null);
    const poStartX = useRef(0);
    const poStartWidth = useRef(0);
    const poResizerStyle = { position: 'absolute', right: 0, top: 0, bottom: 0, width: '6px', cursor: 'col-resize', background: 'transparent', zIndex: 1 };
    const poMouseMove = useCallback((e) => {
        if (!poResizingCol.current) return;
        setColW(prev => ({ ...prev, [poResizingCol.current]: Math.max(50, poStartWidth.current + e.clientX - poStartX.current) }));
    }, []);
    const poMouseUp = useCallback(() => {
        poResizingCol.current = null;
        document.removeEventListener('mousemove', poMouseMove);
        document.removeEventListener('mouseup', poMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setColW(prev => { try { localStorage.setItem(PO_LS_KEY, JSON.stringify(prev)); } catch {} return prev; });
    }, [poMouseMove]);
    const poMouseDown = (col, e) => {
        e.preventDefault();
        poResizingCol.current = col;
        poStartX.current = e.clientX;
        poStartWidth.current = colW[col];
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        document.addEventListener('mousemove', poMouseMove);
        document.addEventListener('mouseup', poMouseUp);
    };

    useEffect(() => {
        if (purchaseType) setPurchaseTypeState(purchaseType);
        else if (order && order.purchase_type) setPurchaseTypeState(order.purchase_type);
    }, [purchaseType, order]);

    const [approvalDoc, setApprovalDoc] = useState(null);
    const [defaultSteps, setDefaultSteps] = useState([]);

    const canApprove = (doc) => {
        if (!doc || !currentUser || !doc.steps) return false;
        
        // 타입 불일치를 방지하기 위해 모두 String으로 변환
        const myStaffId = String(currentUser?.staff_id || currentUser?.id || "");
        const pendingApprovers = doc.steps.filter(a => a.status === 'PENDING');
        const currentApproverToSign = pendingApprovers.length > 0 ? pendingApprovers[0] : null;

        if (!currentApproverToSign) return false;

        const approverId = String(currentApproverToSign.approver_id || "");
        const stepStaffId = String(currentApproverToSign.staff_id || "");

        return (approverId === myStaffId || stepStaffId === myStaffId);
    };

    const handlePrint = async () => {
        if (!printRef.current) return;
        await printAsImage(printRef.current, { title: '구매발주서 기안', orientation: 'portrait' });
    };

    const handleProcessApproval = async (status) => {
        const comment = window.prompt(status === 'APPROVED' ? "승인 하시겠습니까? (의견 입력 가능)" : "반려 사유를 입력하세요.");
        if (status === 'REJECTED' && comment === null) return;
        
        try {
            await api.post(`/approval/documents/${approvalDoc.id}/process`, {
                status: status,
                comment: comment || ''
            });
            alert(status === 'APPROVED' ? "승인되었습니다." : "반려되었습니다.");
            fetchApprovalDoc();
            if (onSuccess) onSuccess();
        } catch (error) {
            console.error("Approval process failed", error);
            alert("처리 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    useEffect(() => {
        if (isOpen) {
            fetchPartners();
            fetchProducts();
            fetchSalesOrders();
            if (order) fetchApprovalDoc();
            else fetchDefaultLines();
            // 수입건 초기화
            setIsImport(!!(order?.is_import));
            setVendorTel(order?.partner?.phone || '');
            setVendorFax(order?.partner?.fax || '');
        } else {
            setApprovalDoc(null);
            setDefaultSteps([]);
            setIsImport(false);
            setVendorTel('');
            setVendorFax('');
        }
    }, [isOpen, purchaseType, order]);

    const fetchDefaultLines = async () => {
        try {
            const res = await api.get('/approval/lines', { params: { doc_type: 'PURCHASE_ORDER' } });
            // Map lines to dummy steps for preview
            const dummySteps = res.data.map(line => ({
                sequence: line.sequence,
                approver: line.approver,
                status: 'PENDING'
            }));
            setDefaultSteps(dummySteps);
        } catch (err) {
            console.error("Failed to fetch default lines", err);
        }
    };

    const fetchApprovalDoc = async () => {
        try {
            // Use the dedicated by-reference endpoint for efficiency and reliability
            const res = await api.get('/approval/documents/by-reference', {
                params: {
                    reference_id: order.id,
                    reference_type: 'PURCHASE'
                }
            });
            if (res.data) {
                setApprovalDoc(res.data);
            }
        } catch (err) {
            console.error("Failed to fetch approval doc", err);
        }
    };
    useEffect(() => {
        if (!isOpen) return;

        if (order) {
            // [EDIT MODE]
            setFormData({
                partner_id: order.partner_id || '',
                order_id: order.order_id || '',
                order_date: order.order_date,
                delivery_date: order.delivery_date || '',
                actual_delivery_date: order.actual_delivery_date || '',
                note: order.note || '',
                status: order.status || 'PENDING',
                purchase_type: order.purchase_type || purchaseType || 'PART',
                items: order.items.map(item => ({
                    ...item,
                    product_id: item.product?.id || item.product_id,
                    product_name: item.product?.name || item.product_name || '',
                    specification: item.product?.specification || item.specification || '',
                    order_size: item.order_size || '',
                    material: item.material || '',
                    pricing_type: item.pricing_type || 'UNIT',
                    total_weight: item.total_weight || 0
                }))
            });
        } else if (initialItems && initialItems.length > 0) {
            // 1. 공급사 자동 매칭 보강
            const firstItem = initialItems[0];
            const rawPartnerName = (firstItem.requested_partner_name || firstItem.partner_name || firstItem.supplier_name || '').trim();
            const foundPartner = rawPartnerName
                ? partners.find(p =>
                    p.name.trim() === rawPartnerName ||
                    p.name.trim().toLowerCase() === rawPartnerName.toLowerCase()
                  )
                : null;

            // 2. 소모품(CONSUMABLE) 여부 판단 (waitItem 여부로 더 확실하게 체크)
            const isConsumableOrder = purchaseType === 'CONSUMABLE' || firstItem.type === 'CONSUMABLE_WAIT';
            // 제목 생성을 위한 메타데이터 추출 (수주건 vs 재고건)
            const isStock = !!(firstItem?.plan?.stock_production_order_id || firstItem?.plan?.stock_production_id || firstItem?.stock_production_id || firstItem?.type === 'MRP' || firstItem?.type === 'PENDING');
            const customerName = firstItem?.plan?.order?.partner?.name || firstItem?.plan?.stock_production_order?.partner?.name || firstItem?.plan?.stock_production?.partner?.name || firstItem?.customer_name || '';

            const stockNo = firstItem?.plan?.stock_production_order?.order_no || 
                            firstItem?.plan?.stock_production?.production_no || 
                            firstItem?.plan?.stock_production?.batch_no;
            const formattedOrderNo = firstItem?.sales_order_number || 
                                     firstItem?.plan?.order?.order_no || 
                                     (stockNo ? `[재고] ${stockNo}` : null);

            setFormData({
                partner_id: foundPartner ? foundPartner.id : '',
                order_id: (firstItem?.type === 'MRP' ? (firstItem?.order_id || firstItem?.plan?.order_id) : firstItem?.plan?.order_id) || '',
                order_date: new Date().toISOString().split('T')[0],
                delivery_date: '',
                actual_delivery_date: '',
                note: '',
                display_order_no: formattedOrderNo || 
                                  (firstItem?.type === 'MRP' ? "재고용 (MRP)" : 
                                   firstItem?.type === 'PENDING' ? "재고용 (생산)" : "직접발주"),
                purchase_type: purchaseType || 'PART',
                is_stock: isStock,
                related_customer_names: customerName,
                items: initialItems.map(item => {

                    let parsedProductId = '';
                    let parsedProductName = '';
                    let parsedSpec = '';
                    
                    if (purchaseTypeState === 'CONSUMABLE' || isConsumableOrder) {
                        const cObj = item?.consumable || item?.product || {};
                        parsedProductId = item?.product_id || item?.consumable_id || item?.consumableId || cObj?.id || '';
                        parsedProductName = item?.requested_item_name || item?.consumable_name || cObj?.name || item?.product_name || item?.name || '';
                        parsedSpec = item?.requested_spec || item?.consumable_spec || cObj?.specification || item?.specification || '';

                        if (!parsedProductId && parsedProductName && products.length > 0) {
                            const targetName = parsedProductName.trim().toLowerCase();
                            const autoMatch =
                                products.find(p => p.item_type === 'CONSUMABLE' && (p.name || '').trim().toLowerCase() === targetName) ||
                                products.find(p => (p.name || '').trim().toLowerCase() === targetName);
                            if (autoMatch) parsedProductId = autoMatch.id;
                        }
                    } else {
                        const pObj = item?.product || item?.material || item?.part || item?.item || {};
                        parsedProductId = item?.product_id || item?.productId || item?.material_id || item?.part_id || item?.item_id || pObj?.id || '';
                        parsedProductName = pObj?.name || item?.product_name || item?.productName || item?.material_name || item?.part_name || item?.name || '';
                        parsedSpec = pObj?.specification || item?.specification || item?.spec || item?.remarks || '';
                    }

                    // Inline auto-fill from product master if products already loaded
                    const masterProduct = products.length > 0
                        ? products.find(p => String(p.id) === String(parsedProductId))
                        : null;

                    return {
                        ...item,
                        product_id: parsedProductId,
                        product_name: parsedProductName,
                        specification: parsedSpec,
                        quantity: item.quantity || 1,
                        pending_remaining_qty: item.quantity || null,
                        unit_price: item.unit_price
                            || (item?.cost && item?.quantity ? Math.round(item.cost / item.quantity) : 0)
                            || (masterProduct?.recent_price ?? 0),
                        material: item.material || masterProduct?.material || '',
                        manufacturer: item.manufacturer || item.requested_manufacturer || '',
                        note: item.note || item.remarks || '',
                        production_plan_item_id: item.type === 'PENDING' ? item.id : (item.production_plan_item_id || null),
                        consumable_purchase_wait_id: isConsumableOrder ? item.id : (item.consumable_purchase_wait_id || null),
                        material_requirement_id: item.type === 'MRP' ? item.id : (item.material_requirement_id || null),
                        pricing_type: item.pricing_type || 'UNIT'
                    };
                })
            });
        } else {
            // [NEW MODE]
            setFormData({
                partner_id: '',
                order_id: '',
                order_date: new Date().toISOString().split('T')[0],
                delivery_date: '',
                actual_delivery_date: '',
                note: '',
                purchase_type: purchaseType || 'PART',
                items: []
            });
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, initialItems, purchaseType, partners, order]); 
 // Added products/partners back to deps to ensure mapping completes when they load

    // Removed separate sync effect to prevent initialization loops

    // Auto-fill material & unit_price from product master for initial items
    // (catches the case where products loaded AFTER initialItems were set)
    useEffect(() => {
        if (!isOpen) return;
        if (!products || products.length === 0) return;
        if (!formData.items || formData.items.length === 0) return;

        // Use functional update so we always work on the LATEST prev.items
        // (avoids stale closure when multiple async updates race)
        setFormData(prev => {
            if (!prev.items || prev.items.length === 0) return prev;
            let needsUpdate = false;
            const newItems = prev.items.map(item => {
                let targetProductId = item.product_id;
                let product = targetProductId
                    ? products.find(p => String(p.id) === String(targetProductId))
                    : null;

                if (!product && item.product_name) {
                    const targetName = item.product_name.trim().toLowerCase();
                    product = (purchaseTypeState === 'CONSUMABLE'
                        ? products.find(p => p.item_type === 'CONSUMABLE' && (p.name || '').trim().toLowerCase() === targetName)
                        : null) || products.find(p => (p.name || '').trim().toLowerCase() === targetName);
                    if (product) {
                        targetProductId = product.id;
                    }
                }

                if (!product) return item;
                const updated = { ...item };
                if (!item.product_id && targetProductId) {
                    updated.product_id = targetProductId;
                    needsUpdate = true;
                }
                if (!item.material && product.material) {
                    updated.material = product.material;
                    needsUpdate = true;
                }
                if (!item.unit_price || Number(item.unit_price) === 0) {
                    // 1순위: standard_processes PURCHASE 공정 단가
                    if (product.standard_processes) {
                        const purchaseProc = product.standard_processes.find(sp =>
                            sp.course_type?.includes('PURCHASE') ||
                            sp.process?.course_type?.includes('PURCHASE')
                        );
                        if (purchaseProc?.cost) {
                            updated.unit_price = purchaseProc.cost;
                            needsUpdate = true;
                        }
                    }
                    // 2순위: recent_price
                    if ((!updated.unit_price || Number(updated.unit_price) === 0) && product.recent_price) {
                        updated.unit_price = product.recent_price;
                        needsUpdate = true;
                    }
                }
                return updated;
            });
            // Return new state only if something changed to avoid infinite re-render
            return needsUpdate ? { ...prev, items: newItems } : prev;
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, products.length, formData.items.length]);

    // [Fix] partners 비동기 로드 후 partner_id 자동기입 재시도
    // 메인 effect 실행 시점에 partners가 []이므로, partners가 채워진 후 한 번 더 시도
    useEffect(() => {
        if (!isOpen || !partners.length || !initialItems?.length) return;
        if (formData.partner_id) return; // 이미 설정된 경우 skip
        const firstItem = initialItems[0];
        const rawName = (firstItem.requested_partner_name || firstItem.partner_name || firstItem.supplier_name || '').trim();
        if (!rawName) return;
        const found = partners.find(p =>
            p.name.trim() === rawName ||
            p.name.trim().toLowerCase() === rawName.toLowerCase()
        );
        if (found) setFormData(prev => ({ ...prev, partner_id: found.id }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [partners]);

    const fetchPartners = async () => {
        try {
            const response = await api.get('/basics/partners/', { params: { type: 'SUPPLIER' } });
            setPartners(response.data);
        } catch (error) {
            console.error("Failed to fetch partners", error);
        }
    };

    const fetchProducts = async () => {
        try {
            // 백엔드가 필터링하지 못하도록 모든 타입을 강제로 다 요청한다!
            // limit=9999로 모든 품목이 반환되도록 지정
            const response = await api.get('/product/products', {
                params: { item_type: 'PART,CONSUMABLE,RAW_MATERIAL,PRODUCED', limit: 9999 }
            });
            setProducts(response.data);
        } catch (error) {
            console.error("Failed to fetch products", error);
        }
    };

    const fetchSalesOrders = async () => {
        try {
            const response = await api.get('/sales/orders');
            setSalesOrders(response.data);
        } catch (error) {
            console.error("Failed to fetch sales orders", error);
        }
    };

    const handleOpenNewProductModal = (index, name) => {
        setActiveRowIndex(index);
        setNewProductInitialName(name);
        setNewProductModalOpen(true);
    };

    const handleNewProductSuccess = (newProduct) => {
        // 1. Race Condition 방지: 백엔드 조회 기다리지 말고 로컬 제품 목록에 즉시 푸시
        setProducts(prev => [...prev, newProduct]);
        
        if (activeRowIndex !== null) {
            // 2. formData에 새 제품의 ID와 이름을 강제로 즉시 맵핑
            setFormData(prev => {
                const newItems = [...prev.items];
                newItems[activeRowIndex].product_id = newProduct.id;
                newItems[activeRowIndex].product_name = newProduct.name;
                newItems[activeRowIndex].specification = newProduct.specification || newItems[activeRowIndex].specification;
                return { ...prev, items: newItems };
            });
            // 3. 단가 동기화를 위해 기존 체인 호출
            handleItemChange(activeRowIndex, 'product_id', newProduct.id);
        }
        fetchProducts(); // 백그라운드 동기화용
        setNewProductModalOpen(false);
    };

    const handleAddItem = () => {
        setFormData({
            ...formData,
            items: [...formData.items, { product_id: '', product_name: '', quantity: 1, unit_price: 0, note: '' }]
        });
    };

    const handleRemoveItem = (index) => {
        const newItems = formData.items.filter((_, i) => i !== index);
        setFormData(prev => ({ ...prev, items: newItems }));
    };

    const handleItemChange = async (index, field, value) => {
        const newItems = [...formData.items];
        newItems[index][field] = value;

        // Auto-fill price AND material if product selected
        if (field === 'product_id' && value) {
            const product = products.find(p => String(p.id) === String(value));
            
            // Auto-fill material, specification and inventory if available
            if (product) {
                newItems[index].product_name = product.name;
                if (product.material) newItems[index].material = product.material;
                if (product.specification) newItems[index].specification = product.specification;
                newItems[index].current_inventory = product.current_inventory || 0;
            }

            // 1. Try to fetch LATEST purchase price from history
            // For import orders: skip partner filter to broaden results
            try {
                const historyParams = { product_id: value, limit: 1 };
                if (!isImport && formData.partner_id) {
                    historyParams.partner_id = formData.partner_id;
                }
                const res = await api.get('/purchasing/price-history', { params: historyParams });
                if (res.data && res.data.length > 0) {
                    newItems[index].unit_price = res.data[0].unit_price;
                } else {
                    let filled = false;
                    // 2. Fallback: standard process purchase cost
                    if (product && product.standard_processes) {
                        const purchaseProc = product.standard_processes.find(sp =>
                            sp.course_type?.includes('PURCHASE') ||
                            sp.process?.course_type?.includes('PURCHASE')
                        );
                        if (purchaseProc && purchaseProc.cost) {
                            newItems[index].unit_price = purchaseProc.cost;
                            filled = true;
                        }
                    }
                    // 3. Final fallback: product master recent_price
                    if (!filled && product && product.recent_price) {
                        newItems[index].unit_price = product.recent_price;
                    }
                }
            } catch (err) {
                console.error("Failed to fetch latest price", err);
                // On error, still try product.recent_price
                if (product && product.recent_price) {
                    newItems[index].unit_price = product.recent_price;
                }
            }
        }

        setFormData(prev => ({ ...prev, items: newItems }));
    };

    const handleSelectProduct = (product) => {
        if (activeRowIndex !== null) {
            handleItemChange(activeRowIndex, 'product_id', product.id);
        }
        setIsProductModalOpen(false);
        setActiveRowIndex(null);
    };


    const handleLookupHistory = async (event, index, productId) => {
        if (!productId) return;
        setAnchorEl(event.currentTarget);
        setActiveItemIndex(index);
        setLoadingHistory(true);
        try {
            const response = await api.get('/purchasing/price-history', {
                params: {
                    product_id: productId,
                    partner_id: formData.partner_id || undefined,
                    purchase_type: formData.purchase_type // For more specific history if needed
                }
            });
            setPriceHistory(response.data);
        } catch (error) {
            console.error("Failed to fetch price history", error);
        } finally {
            setLoadingHistory(false);
        }
    };

    const handleSelectHistoryPrice = (price) => {
        if (activeItemIndex !== null) {
            handleItemChange(activeItemIndex, 'unit_price', price);
        }
        setAnchorEl(null);
    };

    // 품목의 구매 공정명 추론
    const resolveItemProcessName = (item) => {
        if (!item) return '';
        if (item.process_name) return String(item.process_name).trim();
        const prodObj = products.find(p => String(p.id) === String(item.product_id));
        if (!prodObj?.standard_processes?.length) return '';
        const purProcs = prodObj.standard_processes.filter(sp => {
            const ct = (sp.course_type || sp.process?.course_type || '').toUpperCase();
            return ct.includes('PURCHASE');
        });
        const selPartner = partners.find(p => String(p.id) === String(formData.partner_id))?.name?.trim() || '';
        if (selPartner) {
            const partnerMatch = purProcs.find(sp => (sp.partner_name || '').trim() === selPartner);
            if (partnerMatch?.process?.name) return partnerMatch.process.name.trim();
        }
        if (purProcs.length === 1 && purProcs[0]?.process?.name) {
            return purProcs[0].process.name.trim();
        }
        return '';
    };

    const handleOpenNoteHistory = async (event, target) => {
        let productIds = [];
        let procName = '';
        if (target === 'HEADER') {
            productIds = [...new Set(formData.items.map(it => it.product_id).filter(Boolean))];
            if (productIds.length === 0) {
                return alert('품목을 먼저 선택해 주세요.');
            }
            const procs = [...new Set(formData.items.map(it => resolveItemProcessName(it)).filter(Boolean))];
            if (procs.length === 1) procName = procs[0];
        } else {
            const item = formData.items[target];
            if (!item?.product_id) {
                return alert('품목을 먼저 선택해 주세요.');
            }
            productIds = [item.product_id];
            procName = resolveItemProcessName(item);
        }

        setNoteAnchorEl(event.currentTarget);
        setNoteTarget(target);
        setActiveTargetProc(procName);
        setLoadingNoteHistory(true);
        try {
            const res = await api.get('/purchasing/note-history', {
                params: {
                    order_type: 'PURCHASE',
                    product_ids: productIds.join(','),
                    process_name: procName || undefined,
                    purchase_type: purchaseTypeState || undefined,
                }
            });
            setNoteHistory(res.data || []);
        } catch (err) {
            console.error('Failed to fetch note history', err);
            setNoteHistory([]);
        } finally {
            setLoadingNoteHistory(false);
        }
    };

    const handleApplyNoteHistory = (noteText, mode = 'replace') => {
        if (noteTarget === 'HEADER') {
            setFormData(prev => ({
                ...prev,
                note: mode === 'append' && prev.note ? `${prev.note}\n${noteText}` : noteText
            }));
        } else if (typeof noteTarget === 'number') {
            const curNote = formData.items[noteTarget]?.note || '';
            const nextVal = mode === 'append' && curNote ? `${curNote}\n${noteText}` : noteText;
            handleItemChange(noteTarget, 'note', nextVal);
        }
    };

    const handleSubmit = async () => {
        // Validation
        if (!formData.partner_id) return alert("거래처를 선택해 주세요.");
        if (!formData.delivery_date) return alert("납품일자를 입력해 주세요.");
        if (formData.items.length === 0) return alert("품목을 최소 1개 이상 추가해 주세요.");

        for (let i = 0; i < formData.items.length; i++) {
            const item = formData.items[i];
            if (!item.product_id) return alert(`${i + 1}번째 품목의 제품을 선택해 주세요.`);
            if (!item.quantity || item.quantity <= 0) return alert(`${i + 1}번째 품목의 수량을 입력해 주세요.`);
            if (item.unit_price === undefined || item.unit_price === null || item.unit_price < 0) return alert(`${i + 1}번째 품목의 단가를 입력해 주세요.`);
        }

        try {
            const payload = {
                ...formData,
                partner_id: formData.partner_id || null,
                order_id: formData.order_id || null,
                actual_delivery_date: formData.actual_delivery_date || null,
                is_import: isImport,
                items: formData.items.map(item => ({
                    id: item.id || undefined,
                    product_id: item.product_id,
                    quantity: parseInt(item.quantity) || 0,
                    unit_price: parseFloat(item.unit_price) || 0,
                    note: item.note || '',
                    order_size: item.order_size || '',
                    material: item.material || '',
                    manufacturer: item.manufacturer || '',
                    currency: isImport ? 'USD' : 'KRW',
                    production_plan_item_id: item.production_plan_item_id || null,
                    material_requirement_id: item.material_requirement_id || null,
                    consumable_purchase_wait_id: item.consumable_purchase_wait_id || null
                }))
            };

            let savedOrder;
            if (order) {
                const res = await api.put(`/purchasing/purchase/orders/${order.id}`, payload);
                savedOrder = res.data;
            } else {
                const res = await api.post('/purchasing/purchase/orders', payload);
                savedOrder = res.data;
            }

            if (onSuccess) onSuccess(savedOrder);
            onClose();
        } catch (error) {
            console.error("Failed to save purchase order", error);
            alert("저장 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    // [Defense] Safe product label formatter
    const getProductLabel = (p) => {
        if (!p) return '';
        const code = p.code || p.product_code || '';
        const name = p.name || p.product_name || '';
        const spec = p.specification || p.spec || '';
        return `${code ? `[${code}] ` : ''}${name}${spec ? ` (${spec})` : ''}`;
    };

    return (
        <Dialog open={isOpen} onClose={onClose} maxWidth="lg" fullWidth>
            <DialogTitle>{order ? "발주서 수정" : "발주서 등록"}</DialogTitle>
            <DialogContent sx={{ p: 0, bgcolor: 'background.default', overflow: 'auto' }}>
                <Box ref={printRef} sx={{ width: '100%', maxWidth: '100%', p: 2.5, bgcolor: 'background.paper', color: 'text.primary', display: 'flex', flexDirection: 'column' }}>
                    {/* Header Section: Partner & Order Info */}
                <Paper variant="outlined" sx={{ p: 2, mb: 2, display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center' }}>
                    <Autocomplete
                        options={partners}
                        getOptionLabel={(option) => option.name || ''}
                        isOptionEqualToValue={(option, value) => String(option.id) === String(value?.id)}
                        value={partners.find(p => String(p.id) === String(formData.partner_id)) || null}
                        onChange={(_, newValue) => {
                            setFormData(prev => ({ ...prev, partner_id: newValue ? newValue.id : '' }));
                        }}
                        renderInput={(params) => (
                            <TextField {...params} label="거래처 검색/선택" size="small" sx={{ minWidth: 250 }} required />
                        )}
                        sx={{ flexGrow: 1 }}
                    />
                    
                    <TextField
                        label="발주일자"
                        type="date"
                        value={formData.order_date}
                        onChange={(e) => setFormData(prev => ({ ...prev, order_date: e.target.value }))}
                        size="small"
                        InputLabelProps={{ shrink: true }}
                    />

                    <TextField
                        label="납기일자"
                        type="date"
                        value={formData.delivery_date}
                        onChange={(e) => setFormData(prev => ({ ...prev, delivery_date: e.target.value }))}
                        size="small"
                        InputLabelProps={{ shrink: true }}
                        required
                    />

                    {order && (formData.status === 'COMPLETED' || formData.status === 'PARTIAL' || formData.actual_delivery_date) && (
                        <TextField
                            label="실제납기일 (입고일)"
                            type="date"
                            value={formData.actual_delivery_date || ''}
                            onChange={(e) => setFormData(prev => ({ ...prev, actual_delivery_date: e.target.value }))}
                            size="small"
                            InputLabelProps={{ shrink: true }}
                        />
                    )}

                    <TextField
                        label="비고"
                        value={formData.note}
                        onChange={(e) => setFormData(prev => ({ ...prev, note: e.target.value }))}
                        size="small"
                        placeholder="특이사항 입력"
                        sx={{ flexGrow: 2 }}
                        InputProps={{
                            endAdornment: (
                                <Tooltip title="동일 품목·공정의 기존 비고 불러오기">
                                    <Button
                                        className="no-print"
                                        size="small"
                                        onClick={(e) => handleOpenNoteHistory(e, 'HEADER')}
                                        startIcon={<HistoryIcon fontSize="small" />}
                                        sx={{ whiteSpace: 'nowrap', minWidth: 'auto', px: 1, fontSize: '0.72rem', fontWeight: 'bold' }}
                                    >
                                        이전 비고
                                    </Button>
                                </Tooltip>
                            )
                        }}
                    />
                    
                    {formData.display_order_no && (
                        <Typography variant="body2" color="primary" sx={{ fontWeight: 'bold' }}>
                            연결 번호: {formData.display_order_no}
                        </Typography>
                    )}

                    {/* 해외발주 토글 */}
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, ml: 'auto', flexShrink: 0 }}>
                        <Typography variant="body2" sx={{ fontWeight: 'bold', color: isImport ? 'primary.main' : 'text.secondary' }}>
                            🌐 해외발주
                        </Typography>
                        <Switch
                            checked={isImport}
                            size="small"
                            onChange={(e) => {
                                const val = e.target.checked;
                                setIsImport(val);
                                if (val) {
                                    const sel = partners.find(p => String(p.id) === String(formData.partner_id));
                                    setVendorTel(sel?.phone || '');
                                    setVendorFax(sel?.fax || '');
                                }
                            }}
                            color="primary"
                        />
                    </Box>
                </Paper>

                {/* 해외발주 Vendor TEL/FAX */}
                {isImport && (
                    <Paper variant="outlined" sx={{ p: 1.5, mb: 2, bgcolor: 'action.hover', borderColor: 'primary.main', display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
                        <Typography variant="caption" sx={{ fontWeight: 'bold', color: 'primary.main' }}>🌐 Vendor Contact (Import PO)</Typography>
                        <TextField
                            label="Vendor TEL"
                            value={vendorTel}
                            onChange={(e) => setVendorTel(e.target.value)}
                            size="small"
                            placeholder="+86-379-XXXX-XXXX"
                            sx={{ minWidth: 200 }}
                        />
                        <TextField
                            label="Vendor FAX"
                            value={vendorFax}
                            onChange={(e) => setVendorFax(e.target.value)}
                            size="small"
                            placeholder="+86-379-XXXX-XXXX"
                            sx={{ minWidth: 200 }}
                        />
                        <Typography variant="caption" sx={{ color: 'primary.main' }}>💵 금액 단위: USD ($) 자동 적용</Typography>
                    </Paper>
                )}

                {/* Items Section: Proper Interactive Table */}
                <Typography variant="subtitle2" gutterBottom sx={{ fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: 1 }}>
                    <ChevronRight size={18} /> 발주 품목 상세{isImport ? ' (USD $)' : ''}
                </Typography>
                <TableContainer component={Paper} variant="outlined" sx={{ mb: 2 }}>
                    <Table size="small" sx={{ tableLayout: 'fixed' }}>
                        <colgroup>
                            <col style={{ width: '50px' }} />
                            <col style={{ width: colW.itemName + 'px' }} />
                            {purchaseTypeState === 'CONSUMABLE' ? (
                                <col style={{ width: colW.spec + 'px' }} />
                            ) : (purchaseTypeState === 'PART' || purchaseTypeState === 'RAW_MATERIAL') ? (
                                <>
                                    <col style={{ width: colW.material + 'px' }} />
                                    <col style={{ width: colW.orderSize + 'px' }} />
                                </>
                            ) : null}
                            <col style={{ width: colW.qty + 'px' }} />
                            <col style={{ width: colW.price + 'px' }} />
                            <col style={{ width: colW.amount + 'px' }} />
                            <col style={{ width: '60px' }} />
                        </colgroup>
                        <TableHead sx={{ bgcolor: 'action.hover' }}>
                            <TableRow>
                                <TableCell sx={{ fontWeight: 'bold', width: 50, textAlign: 'center' }}>No</TableCell>
                                <TableCell sx={{ fontWeight: 'bold', position: 'relative', userSelect: 'none' }}>
                                    품목명
                                    <div onMouseDown={(e) => poMouseDown('itemName', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                </TableCell>
                                {purchaseTypeState === 'CONSUMABLE' ? (
                                    <TableCell sx={{ fontWeight: 'bold', position: 'relative', userSelect: 'none' }}>
                                        규격
                                        <div onMouseDown={(e) => poMouseDown('spec', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                    </TableCell>
                                ) : (purchaseTypeState === 'PART' || purchaseTypeState === 'RAW_MATERIAL') ? (
                                    <>
                                        <TableCell sx={{ fontWeight: 'bold', position: 'relative', userSelect: 'none' }}>
                                            재질
                                            <div onMouseDown={(e) => poMouseDown('material', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                        </TableCell>
                                        <TableCell sx={{ fontWeight: 'bold', position: 'relative', userSelect: 'none' }}>
                                            주문사이즈
                                            <div onMouseDown={(e) => poMouseDown('orderSize', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                        </TableCell>
                                    </>
                                ) : null}
                                <TableCell sx={{ fontWeight: 'bold', textAlign: 'center', position: 'relative', userSelect: 'none' }}>
                                    {formData.items?.[0]?.pricing_type === 'WEIGHT' ? '총중량(kg)' : '총수량(EA)'}
                                    <div onMouseDown={(e) => poMouseDown('qty', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                </TableCell>
                                <TableCell sx={{ fontWeight: 'bold', textAlign: 'right', position: 'relative', userSelect: 'none' }}>
                                    {isImport ? 'Unit Price (USD)' : '단가'}
                                    <div onMouseDown={(e) => poMouseDown('price', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                </TableCell>
                                <TableCell sx={{ fontWeight: 'bold', textAlign: 'right', position: 'relative', userSelect: 'none' }}>
                                    {isImport ? 'Amount (USD)' : '금액'}
                                    <div onMouseDown={(e) => poMouseDown('amount', e)} style={poResizerStyle} title="드래그하여 열 너비 조정" />
                                </TableCell>
                                <TableCell align="center" sx={{ width: 60 }}>삭제</TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {formData.items.map((item, index) => {
                                const itemOptions = products
                                    .filter(p => {
                                        // 이미 대기 리스트에서 넘어온 제품 ID는 무조건 표시
                                        if (String(p.id) === String(item.product_id)) return true; 
                                        // 동적 필터링
                                        if (purchaseTypeState === 'CONSUMABLE') return p.item_type === 'CONSUMABLE' || p.type === 'CONSUMABLE';
                                        return p.item_type === 'PART' || p.item_type === 'RAW_MATERIAL' || p.type === 'PART' || p.type === 'RAW_MATERIAL';
                                    })
                                    .map(p => ({
                                        value: p.id,
                                        label: `${p.code || p.product_code ? `[${p.code || p.product_code}] ` : ''}${p.name || ''}${p.specification ? ` (${p.specification})` : ''}`,
                                        product: p
                                    }));

                                // 1. 전체 제품(products) 리스트에서 ID로 확실하게 찾아내기 백업
                                const matchedProduct = products.find(p => String(p.id) === String(item.product_id));
                                const finalProductName = matchedProduct?.name || item.product_name || '';

                                // 에러 방지용: 이름이 정 없으면 ID라도 띄워서 먹통을 막는다.
                                const displayLabel = finalProductName || (item.product_id ? `(이름없음 ID:${item.product_id})` : '');

                                const selectedOption = itemOptions.find(opt => String(opt.value) === String(item.product_id)) || 
                                                     (item.product_id ? { value: item.product_id, label: displayLabel } : 
                                                     (item.product_name ? { value: item.product_name, label: item.product_name } : null));

                                // 👇 생산계획, MRP 연동일 때만 잠그고 소모품은 무조건 해제
                                const isLocked = !!(item.production_plan_item_id || item.material_requirement_id);

                                return (
                                    <React.Fragment key={index}>
                                        {/* Row 1: Primary Fields */}
                                        <TableRow sx={{ '& > td': { borderBottom: 'none' } }}>
                                            <TableCell rowSpan={2} sx={{ textAlign: 'center', borderRight: 1, borderColor: 'divider', bgcolor: 'action.hover' }}>{index + 1}</TableCell>
                                            <TableCell>
                                                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                                                    <Box sx={{ flexGrow: 1 }}>
                                                        <CreatableSelect
                                                            isClearable
                                                            placeholder="품목 검색/선택"
                                                            options={itemOptions}
                                                            value={selectedOption}
                                                            onChange={(opt) => {
                                                                handleItemChange(index, 'product_id', opt ? opt.value : '');
                                                                if (opt && opt.product) {
                                                                    handleItemChange(index, 'product_name', opt.product.name);
                                                                }
                                                            }}
                                                            onCreateOption={(inputValue) => handleOpenNewProductModal(index, inputValue)}
                                                            isDisabled={isLocked}
                                                            styles={selectStyles}
                                                            menuPortalTarget={document.body}
                                                            formatCreateLabel={(inputValue) => `[신규 등록] "${inputValue}"`}
                                                            noOptionsMessage={() => "검색 결과가 없습니다"}
                                                        />
                                                    </Box>
                                                    
                                                    {/* 👇 추가된 로직: 마스터에 없는 자동기입 품목을 위한 다이렉트 신규 등록 버튼 👇 */}
                                                    {!item.product_id && item.product_name && (
                                                        <Button
                                                            variant="outlined"
                                                            color="warning"
                                                            size="small"
                                                            onClick={() => handleOpenNewProductModal(index, item.product_name)}
                                                            sx={{ whiteSpace: 'nowrap', minWidth: 'fit-content', height: '32px', fontWeight: 'bold' }}
                                                        >
                                                            신규 등록
                                                        </Button>
                                                    )}
                                                </Box>

                                                {(purchaseTypeState === 'PART' || purchaseTypeState === 'RAW_MATERIAL') && !order && item.product_id && selectedOption?.product && (
                                                    <Typography variant="caption" sx={{ color: '#d32f2f', fontWeight: 'bold', mt: 0.5, display: 'block' }}>
                                                        (현재 재고: {selectedOption.product.current_inventory || 0} EA)
                                                    </Typography>
                                                )}
                                            </TableCell>
                                            {purchaseTypeState === 'CONSUMABLE' ? (
                                                <TableCell sx={{ width: 150 }}>
                                                    <TextField
                                                        size="small"
                                                        fullWidth
                                                        value={selectedOption?.product?.specification || matchedProduct?.specification || item.specification || ''}
                                                        onChange={(e) => handleItemChange(index, 'specification', e.target.value)}
                                                        placeholder="규격"
                                                        readOnly={!!selectedOption?.product}
                                                        sx={{ bgcolor: selectedOption?.product ? 'action.hover' : 'background.paper' }}
                                                    />
                                                </TableCell>
                                            ) : (purchaseTypeState === 'PART' || purchaseTypeState === 'RAW_MATERIAL') ? (
                                                <>
                                                    <TableCell sx={{ width: 100 }}>
                                                        <TextField
                                                            size="small"
                                                            fullWidth
                                                            value={item.material || ''}
                                                            onChange={(e) => handleItemChange(index, 'material', e.target.value)}
                                                            placeholder="재질"
                                                            sx={{ bgcolor: 'background.paper' }}
                                                        />
                                                    </TableCell>
                                                    <TableCell sx={{ width: 120 }}>
                                                        <TextField
                                                            size="small"
                                                            fullWidth
                                                            value={item.order_size || ''}
                                                            onChange={(e) => handleItemChange(index, 'order_size', e.target.value)}
                                                            placeholder="주문사이즈"
                                                            sx={{ bgcolor: 'background.paper' }}
                                                        />
                                                    </TableCell>
                                                </>
                                            ) : null}
                                            <TableCell sx={{ width: 100 }}>
                                                <TextField
                                                    type="number"
                                                    size="small"
                                                    fullWidth
                                                    value={item.quantity}
                                                    onChange={(e) => handleItemChange(index, 'quantity', e.target.value)}
                                                    inputProps={{ min: 1, style: { textAlign: 'center' } }}
                                                />
                                                {!order && item.pending_remaining_qty > 0 && (
                                                    <Typography variant="caption" sx={{ display: 'block', textAlign: 'center', color: 'text.secondary', fontSize: '0.68rem', mt: 0.3 }}>
                                                        미발주 잔량: {item.pending_remaining_qty} (분할가능)
                                                    </Typography>
                                                )}
                                            </TableCell>
                                            <TableCell sx={{ width: 130 }}>
                                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                                    <TextField
                                                        type="number"
                                                        size="small"
                                                        fullWidth
                                                        value={item.unit_price}
                                                        onChange={(e) => handleItemChange(index, 'unit_price', e.target.value)}
                                                        inputProps={{ style: { textAlign: 'right' } }}
                                                    />
                                                    <Tooltip title="단가 이력 조회">
                                                        <IconButton size="small" onClick={(e) => handleLookupHistory(e, index, item.product_id)}>
                                                            <HistoryIcon fontSize="small" />
                                                        </IconButton>
                                                    </Tooltip>
                                                </Box>
                                            </TableCell>
                                            <TableCell sx={{ width: 130, textAlign: 'right' }}>
                                                <Typography variant="body2" sx={{ fontWeight: 'bold', color: isImport ? 'primary.main' : 'inherit' }}>
                                                    {isImport ? '$' : '\u20a9'}{((parseFloat(item.quantity) || 0) * (parseFloat(item.unit_price) || 0)).toLocaleString(isImport ? 'en-US' : 'ko-KR', { minimumFractionDigits: isImport ? 2 : 0, maximumFractionDigits: isImport ? 2 : 0 })}
                                                </Typography>
                                            </TableCell>
                                            <TableCell rowSpan={2} align="center" sx={{ borderLeft: 1, borderColor: 'divider' }}>
                                                <IconButton 
                                                    size="small" 
                                                    color="error" 
                                                    onClick={() => handleRemoveItem(index)}
                                                    disabled={formData.items.length <= 1 && (!!item.production_plan_item_id || !!item.material_requirement_id || !!item.consumable_purchase_wait_id)}
                                                >
                                                    <DeleteIcon fontSize="small" />
                                                </IconButton>
                                            </TableCell>
                                        </TableRow>

                                        {/* Row 2: Secondary Fields (Hidden for Consumables except for Note) */}
                                            <TableRow sx={{ bgcolor: 'action.hover' }}>
                                                <TableCell 
                                                    colSpan={
                                                        purchaseTypeState === 'CONSUMABLE' ? 5 : 
                                                        (purchaseTypeState === 'PART' || purchaseTypeState === 'RAW_MATERIAL') ? 6 : 4
                                                    } 
                                                    sx={{ pt: 0, pb: 1 }}
                                                >
                                                    <TextField
                                                        size="small"
                                                        label="비고"
                                                        placeholder="상세 내용을 입력하세요."
                                                        fullWidth
                                                        value={item.note || ''}
                                                        onChange={(e) => handleItemChange(index, 'note', e.target.value)}
                                                        sx={{ bgcolor: 'background.paper' }}
                                                        InputProps={{
                                                            endAdornment: (
                                                                <Tooltip title="동일 품목·공정의 기존 비고 불러오기">
                                                                    <Button
                                                                        className="no-print"
                                                                        size="small"
                                                                        onClick={(e) => handleOpenNoteHistory(e, index)}
                                                                        startIcon={<HistoryIcon fontSize="small" />}
                                                                        sx={{ whiteSpace: 'nowrap', minWidth: 'auto', px: 1, fontSize: '0.72rem', fontWeight: 'bold' }}
                                                                    >
                                                                        이전 비고
                                                                    </Button>
                                                                </Tooltip>
                                                            )
                                                        }}
                                                    />
                                                </TableCell>
                                            </TableRow>
                                    </React.Fragment>
                                );
                            })}
                            {formData.items.length === 0 && (
                                <TableRow>
                                    <TableCell colSpan={7} align="center" sx={{ py: 3, color: 'text.secondary' }}>
                                        등록된 품목이 없습니다. 아래의 [품목 추가] 버튼을 눌러주세요.
                                    </TableCell>
                                </TableRow>
                            )}
                        </TableBody>
                    </Table>
                </TableContainer>
                
                <Box sx={{ display: 'flex', justifyContent: 'flex-start', mb: 2 }} className="no-print">
                    {!order && (
                        <Button
                            variant="outlined"
                            startIcon={<AddIcon />}
                            onClick={handleAddItem}
                            size="small"
                        >
                            품목 추가
                        </Button>
                    )}
                </Box>
            </Box>
        </DialogContent>
            <DialogActions sx={{ position: 'sticky', bottom: 0, bgcolor: 'background.paper', zIndex: 100, borderTop: 1, borderColor: 'divider', p: 2, boxShadow: '0 -4px 10px rgba(0,0,0,0.1)' }}>
                <Button onClick={onClose}>취소</Button>
                {/* 👇 소모품(CONSUMABLE)이 아닐 때만 인쇄 버튼 노출 👇 */}
                {purchaseTypeState !== 'CONSUMABLE' && (
                    <Button onClick={handlePrint} color="info" startIcon={<Printer />}>인쇄</Button>
                )}
                {canApprove(approvalDoc) && (
                    <>
                        <Button onClick={() => handleProcessApproval('REJECTED')} color="error" variant="outlined">반려</Button>
                        <Button onClick={() => handleProcessApproval('APPROVED')} color="success" variant="contained">승인</Button>
                    </>
                )}
                <Button onClick={handleSubmit} variant="contained" color="primary">저장</Button>
            </DialogActions>



            <Popover
                open={Boolean(anchorEl)}
                anchorEl={anchorEl}
                onClose={() => setAnchorEl(null)}
                anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
                transformOrigin={{ vertical: 'top', horizontal: 'right' }}
            >
                <Box sx={{ p: 2, minWidth: 300, maxWidth: 450 }}>
                    <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 'bold' }}>과거 단가 이력 (최근 10건)</Typography>
                    <Divider sx={{ mb: 1 }} />
                    {loadingHistory ? (
                        <Typography variant="body2" sx={{ p: 2, textAlign: 'center' }}>로딩 중...</Typography>
                    ) : priceHistory.length === 0 ? (
                        <Typography variant="body2" sx={{ p: 2, textAlign: 'center', color: 'text.secondary' }}>이력이 없습니다.</Typography>
                    ) : (
                        <List size="small" disablePadding>
                            {priceHistory.map((h, i) => (
                                <ListItem
                                    key={i}
                                    button
                                    onClick={() => handleSelectHistoryPrice(h.unit_price)}
                                    sx={{
                                        borderRadius: 1,
                                        '&:hover': { bgcolor: 'action.hover' },
                                        display: 'flex',
                                        flexDirection: 'column',
                                        alignItems: 'flex-start',
                                        py: 1
                                    }}
                                >
                                    <Box sx={{ display: 'flex', justifyContent: 'space-between', width: '100%', mb: 0.5 }}>
                                        <Typography variant="caption" sx={{ fontWeight: 'bold', color: 'primary.main' }}>
                                            {h.order_date}
                                        </Typography>
                                        <Typography variant="body2" sx={{ fontWeight: 'bold', color: 'error.main' }}>
                                            ₩{(h.unit_price || 0).toLocaleString()}
                                        </Typography>
                                    </Box>
                                    <Box sx={{ display: 'flex', justifyContent: 'space-between', width: '100%' }}>
                                        <Typography variant="caption" color="text.secondary">
                                            {h.partner_name}
                                        </Typography>
                                        <Typography variant="caption" color="text.secondary">
                                            수량: {h.quantity}
                                        </Typography>
                                    </Box>
                                </ListItem>
                            ))}
                        </List>
                    )}
                </Box>
            </Popover>

            <OrderNoteHistoryPopover
                anchorEl={noteAnchorEl}
                onClose={() => setNoteAnchorEl(null)}
                loading={loadingNoteHistory}
                notes={noteHistory}
                targetProcess={activeTargetProc}
                hasExistingText={
                    noteTarget === 'HEADER'
                        ? Boolean((formData.note || '').trim())
                        : Boolean((typeof noteTarget === 'number' && formData.items[noteTarget]?.note || '').trim())
                }
                onSelectNote={handleApplyNoteHistory}
            />

            <ProductModal 
                isOpen={newProductModalOpen} 
                onClose={() => setNewProductModalOpen(false)} 
                initialData={{ name: newProductInitialName }} 
                onSuccess={handleNewProductSuccess} 
                type={purchaseTypeState === 'CONSUMABLE' ? 'CONSUMABLE' : 'PART'}
            />
        </Dialog>
    );
};

export default PurchaseOrderModal;
