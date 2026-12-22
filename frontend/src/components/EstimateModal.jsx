import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, Plus, Trash2, Search, FileText, Upload, History } from 'lucide-react';
import api from '../lib/api';
import { cn, safeParseJSON } from '../lib/utils';
import Select from 'react-select';
import CreatableSelect from 'react-select/creatable';
import OrderHistoryModal from './OrderHistoryModal';
import QuotationHistoryModal from './QuotationHistoryModal';
import ProductModal from './ProductModal';
import { formatCurrency } from '../utils/currency';
import { CurrencySelect } from '../components/CurrencySelect';


const EstimateModal = ({ isOpen, onClose, onSuccess, partners, estimateToEdit = null }) => {
    // ── Resizable Columns ───────────────────────────────────────
    const EST_LS_KEY = 'estimate_modal_col_widths';
    const EST_DEFAULT = { name: 260, spec: 120, qty: 80, price: 130, amount: 110, note: 120 };
    const [colWidths, setColWidths] = useState(() => {
        try { const s = localStorage.getItem(EST_LS_KEY); if (s) return JSON.parse(s); } catch {}
        return EST_DEFAULT;
    });
    const resizingCol = useRef(null);
    const startX = useRef(0);
    const startWidth = useRef(0);
    const onResizerMouseMove = useCallback((e) => {
        if (!resizingCol.current) return;
        setColWidths(prev => ({ ...prev, [resizingCol.current]: Math.max(50, startWidth.current + e.clientX - startX.current) }));
    }, []);
    const onResizerMouseUp = useCallback(() => {
        resizingCol.current = null;
        document.removeEventListener('mousemove', onResizerMouseMove);
        document.removeEventListener('mouseup', onResizerMouseUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setColWidths(prev => { try { localStorage.setItem(EST_LS_KEY, JSON.stringify(prev)); } catch {} return prev; });
    }, [onResizerMouseMove]);
    const onResizerMouseDown = (col, e) => {
        e.preventDefault();
        resizingCol.current = col;
        startX.current = e.clientX;
        startWidth.current = colWidths[col];
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        document.addEventListener('mousemove', onResizerMouseMove);
        document.addEventListener('mouseup', onResizerMouseUp);
    };

    // Select styling (Dark & Light 시맨틱 변수 연동)
    const selectStyles = {
        control: (base, state) => ({
            ...base,
            backgroundColor: 'var(--bg-surface)',
            borderColor: state.isFocused ? '#0071e3' : 'var(--border-default)',
            color: 'var(--text-primary)',
            borderRadius: '8px',
            boxShadow: 'none',
            '&:hover': {
                borderColor: '#0071e3'
            }
        }),
        menu: (base) => ({
            ...base,
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-default)',
            borderRadius: '10px',
            zIndex: 9999
        }),
        option: (base, state) => ({
            ...base,
            backgroundColor: state.isSelected ? 'var(--color-primary)' : state.isFocused ? 'var(--bg-hover)' : 'transparent',
            color: state.isSelected ? '#ffffff' : 'var(--text-primary)',
            '&:active': {
                backgroundColor: 'var(--bg-selected)'
            }
        }),
        singleValue: (base) => ({
            ...base,
            color: 'var(--text-primary)'
        }),
        input: (base) => ({
            ...base,
            color: 'var(--text-primary)'
        }),
        placeholder: (base) => ({
            ...base,
            color: 'var(--text-muted)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
        })
    };

    // Form State
    const [formData, setFormData] = useState({
        partner_id: '',
        estimate_date: new Date().toISOString().split('T')[0],
        valid_until: '',
        items: [],
        note: '',
        attachment_file: [],
        // 수출 견적 전용
        is_export: false,
        offer_no: '',
        messrs: '',
        freight: 0,
        export_terms: {
            origin: 'KOREA',
            packing: 'Wooden Box',
            incoterms: 'FOB',
            incoterms_other: '',
            shipment: 'Three months Later after PO',
            shipping_port: 'INCHEON',
            destination: '',
            payment: 'T.T, 50% with PO, 50% Before shipment from Factory',
            bank_name: 'KOOKMIN BANK',
            bank_address: '9th FL. Sewoo Bldg. 10, Yeouido-dong, Yeongdeungpo-gu, Seoul, Korea',
            account_no: '484668-11-000215',
            swift_code: 'CZNBKRSE',
            validity: 'Two weeks from the date of issue',
            remarks: 'VAT is NOT included.',
            accepted_by: 'IN HO, CHO',
            contacts: 'clkjh@designmecha.co.kr  +82-10-9510-4767',
        }
    });

    const [partnerProducts, setPartnerProducts] = useState([]);
    const [loadingProducts, setLoadingProducts] = useState(false);

    // Price History State
    const [showPriceHistory, setShowPriceHistory] = useState(false);
    const [priceHistory, setPriceHistory] = useState([]);
    const [loadingHistory, setLoadingHistory] = useState(false);
    const [historyTargetIndex, setHistoryTargetIndex] = useState(null);

    // History Selection Modal States
    const [showOrderSelect, setShowOrderSelect] = useState(false);
    const [showEstimateSelect, setShowEstimateSelect] = useState(false);

    // Quick New Product Modal State
    const [showProductModal, setShowProductModal] = useState(false);
    const [newProductInitData, setNewProductInitData] = useState({});
    const [newProductTargetIndex, setNewProductTargetIndex] = useState(null);

    useEffect(() => {
        if (isOpen) {
            if (estimateToEdit) {
                setFormData({
                    partner_id: estimateToEdit.partner_id,
                    estimate_date: estimateToEdit.estimate_date,
                    valid_until: estimateToEdit.valid_until || '',
                    items: estimateToEdit.items.map(item => ({
                        product_id: item.product_id,
                        product_name: item.product_name || item.product?.name || 'Unknown',
                        product_spec: item.product?.specification || '',
                        unit: item.product?.unit || 'EA',
                        quantity: item.quantity,
                        unit_price: item.unit_price,
                        currency: item.currency || 'KRW',
                        note: item.note || '',
                        is_discount: !item.product_id && item.product_name === '할인금액'
                    })),
                    note: estimateToEdit.note || '',
                    attachment_file: (() => {
                        if (!estimateToEdit.attachment_file) return [];
                        if (Array.isArray(estimateToEdit.attachment_file)) return estimateToEdit.attachment_file;
                        return safeParseJSON(estimateToEdit.attachment_file, []);
                    })(),
                    is_export: estimateToEdit.is_export || false,
                    offer_no: estimateToEdit.offer_no || '',
                    messrs: estimateToEdit.messrs || '',
                    freight: estimateToEdit.freight || 0,
                    export_terms: estimateToEdit.export_terms || {
                        origin: 'KOREA', packing: 'Wooden Box', incoterms: 'FOB',
                        incoterms_other: '', shipment: 'Three months Later after PO', shipping_port: 'INCHEON',
                        destination: '', payment: 'T.T, 50% with PO, 50% Before shipment from Factory',
                        bank_name: 'KOOKMIN BANK',
                        bank_address: '9th FL. Sewoo Bldg. 10, Yeouido-dong, Yeongdeungpo-gu, Seoul, Korea',
                        account_no: '484668-11-000215', swift_code: 'CZNBKRSE',
                        validity: 'Two weeks from the date of issue',
                        remarks: 'VAT is NOT included.', accepted_by: 'IN HO, CHO',
                        contacts: 'clkjh@designmecha.co.kr  +82-10-9510-4767',
                    }
                });
            } else {
                setFormData({
                    partner_id: '',
                    estimate_date: new Date().toISOString().split('T')[0],
                    valid_until: '',
                    items: [],
                    note: '',
                    attachment_file: [],
                    is_export: false,
                    offer_no: '',
                    messrs: '',
                    freight: 0,
                    export_terms: {
                        origin: 'KOREA', packing: 'Wooden Box', incoterms: 'FOB',
                        incoterms_other: '', shipment: 'Three months Later after PO', shipping_port: 'INCHEON',
                        destination: '', payment: 'T.T, 50% with PO, 50% Before shipment from Factory',
                        bank_name: 'KOOKMIN BANK',
                        bank_address: '9th FL. Sewoo Bldg. 10, Yeouido-dong, Yeongdeungpo-gu, Seoul, Korea',
                        account_no: '484668-11-000215', swift_code: 'CZNBKRSE',
                        validity: 'Two weeks from the date of issue',
                        remarks: 'VAT is NOT included.', accepted_by: 'IN HO, CHO',
                        contacts: 'clkjh@designmecha.co.kr  +82-10-9510-4767',
                    }
                });
            }
            setPartnerProducts([]);
        }
    }, [isOpen, estimateToEdit]);

    useEffect(() => {
        if (formData.partner_id) {
            fetchPartnerProducts(formData.partner_id);
        } else {
            setPartnerProducts([]);
        }
    }, [formData.partner_id]);

    const fetchPartnerProducts = async (partnerId) => {
        setLoadingProducts(true);
        try {
            const res = await api.get('/product/products/', { params: { partner_id: partnerId } });
            setPartnerProducts(res.data);
        } catch (error) {
            console.error("Failed to fetch products", error);
        } finally {
            setLoadingProducts(false);
        }
    };

    const addItem = () => {
        if (!formData.partner_id) return alert("먼저 거래처를 선택해주세요.");
        const newItem = {
            product_id: null,
            product_name: '',
            product_spec: '',
            unit: 'EA',
            quantity: 1,
            unit_price: 0,
            currency: formData.is_export ? 'USD' : 'KRW', // 수출견적이면 달러 자동 적용
            note: '',
            is_new: true
        };
        setFormData(prev => ({ ...prev, items: [...prev.items, newItem] }));
    };

    const addDiscount = () => {
        if (!formData.partner_id) return alert("먼저 거래처를 선택해주세요.");
        const newItem = {
            product_id: null,
            product_name: '할인금액',
            product_spec: '할인',
            unit: '-',
            quantity: 1,
            unit_price: 0,
            note: '',
            is_discount: true
        };
        setFormData(prev => ({ ...prev, items: [...prev.items, newItem] }));
    };

    const handleProductSelect = async (index, product) => {
        let recentPrice = 0;
        try {
            const res = await api.get('/sales/history/price', {
                params: { product_id: product.id, partner_id: formData.partner_id }
            });
            recentPrice = res.data.price || 0;
        } catch (e) { console.error(e); }

        const newItems = [...formData.items];
        newItems[index] = {
            ...newItems[index],
            product_id: product.id,
            product_name: product.name,
            product_spec: product.specification,
            unit: product.unit,
            unit_price: recentPrice,
            currency: product.price_currency || 'KRW',
            is_new: false
        };
        setFormData(prev => ({ ...prev, items: newItems }));
    };

    const updateItem = (index, field, value) => {
        const newItems = [...formData.items];
        newItems[index][field] = value;
        setFormData(prev => ({ ...prev, items: newItems }));
    };

    const removeItem = (index) => {
        const newItems = formData.items.filter((_, i) => i !== index);
        setFormData(prev => ({ ...prev, items: newItems }));
    };

    const handleFileUpload = async (e) => {
        const files = Array.from(e.target.files);
        if (files.length === 0) return;

        const newAttachments = [];
        for (const file of files) {
            const uploadData = new FormData();
            uploadData.append('file', file);
            try {
                const res = await api.post('/upload', uploadData, {
                    headers: { 'Content-Type': 'multipart/form-data' }
                });
                newAttachments.push({ name: res.data.filename, url: res.data.url });
            } catch (error) {
                console.error("File upload failed", error);
                alert(`${file.name} 업로드 실패`);
            }
        }
        setFormData(prev => ({
            ...prev,
            attachment_file: [...prev.attachment_file, ...newAttachments]
        }));
    };

    const openPriceHistory = async (index, productId) => {
        if (!productId) return;
        setHistoryTargetIndex(index);
        setShowPriceHistory(true);
        setLoadingHistory(true);
        try {
            const res = await api.get(`/product/${productId}/sales-history`);
            setPriceHistory(res.data);
        } catch (error) {
            console.error("Failed to fetch price history", error);
        } finally {
            setLoadingHistory(false);
        }
    };

    const removeFile = (index) => {
        setFormData(prev => ({
            ...prev,
            attachment_file: prev.attachment_file.filter((_, i) => i !== index)
        }));
    };

    const handleOrderSelect = (ord) => {
        setFormData(prev => ({
            ...prev,
            items: ord.items.map(item => ({
                product_id: item.product_id,
                product_name: item.product_name || item.product?.name || 'Unknown',
                product_spec: item.product?.specification || '',
                unit: item.product?.unit || 'EA',
                quantity: item.quantity,
                unit_price: item.unit_price,
                note: item.note || '',
                is_discount: !item.product_id && item.product_name === '할인금액'
            }))
        }));
        setShowOrderSelect(false);
    };

    const handleEstimateSelect = (est) => {
        setFormData(prev => ({
            ...prev,
            items: est.items.map(item => ({
                product_id: item.product_id,
                product_name: item.product_name || item.product?.name || 'Unknown',
                product_spec: item.product?.specification || '',
                unit: item.product?.unit || 'EA',
                quantity: item.quantity,
                unit_price: item.unit_price,
                note: item.note || '',
                is_discount: !item.product_id && item.product_name === '할인금액'
            }))
        }));
        setShowEstimateSelect(false);
    };

    const handleSubmit = async () => {
        if (!formData.partner_id) return alert("거래처를 선택해주세요.");
        if (formData.items.length === 0) return alert("품목을 최소 1개 이상 추가해주세요.");

        const total_amount = formData.items.reduce((sum, item) => {
            const price = item.is_discount ? -Math.abs(item.unit_price) : item.unit_price;
            return sum + (item.quantity * price);
        }, 0);

        const payload = {
            ...formData,
            valid_until: formData.valid_until || null,
            total_amount,
            attachment_file: formData.attachment_file,
            items: formData.items.map(item => ({
                ...item,
                unit_price: item.is_discount ? -Math.abs(item.unit_price) : item.unit_price
            })),
            // 수출 견적 필드
            is_export: formData.is_export,
            offer_no: formData.offer_no || null,
            messrs: formData.messrs || null,
            freight: formData.is_export ? (parseFloat(formData.freight) || 0) : 0,
            export_terms: formData.is_export ? formData.export_terms : null,
        };

        try {
            if (estimateToEdit) {
                await api.put(`/sales/estimates/${estimateToEdit.id}`, payload);
                alert("견적서가 수정되었습니다.");
            } else {
                await api.post('/sales/estimates/', payload);
                alert("견적서가 등록되었습니다.");
            }
            onSuccess();
            onClose();
        } catch (error) {
            console.error("Registration/Update failed", error);
            alert("저장 실패: " + (error.response?.data?.detail || error.message));
        }
    };

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
            <div className="bg-gray-800 rounded-lg w-full max-w-4xl max-h-[90vh] flex flex-col">
                <div className="p-6 border-b border-gray-700 flex justify-between items-center">
                    <div className="flex items-center gap-4">
                        <h2 className="text-xl font-bold text-white">{estimateToEdit ? '견적 수정' : '신규 견적 등록'}</h2>
                        {/* 국내/수울 토글 */}
                        <div className="flex items-center rounded-lg overflow-hidden border border-gray-600 text-sm">
                            <button
                                onClick={() => setFormData(prev => ({ ...prev, is_export: false }))}
                                className={`px-3 py-1.5 font-medium transition-colors ${!formData.is_export ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:bg-gray-600'}`}
                            >
                                국내
                            </button>
                            <button
                                onClick={() => setFormData(prev => ({ ...prev, is_export: true }))}
                                className={`px-3 py-1.5 font-medium transition-colors ${formData.is_export ? 'bg-emerald-600 text-white' : 'bg-gray-700 text-gray-400 hover:bg-gray-600'}`}
                            >
                                수출 (Export)
                            </button>
                        </div>
                        <div className="flex gap-2">
                            <button
                                onClick={() => setShowEstimateSelect(true)}
                                disabled={!formData.partner_id}
                                className="text-xs bg-amber-600 hover:bg-amber-500 text-white px-3 py-1 rounded disabled:bg-gray-600 transition-colors flex items-center gap-1"
                            >
                                <History className="w-3 h-3" /> 견적 불러오기
                            </button>
                            <button
                                onClick={() => setShowOrderSelect(true)}
                                disabled={!formData.partner_id}
                                className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-3 py-1 rounded disabled:bg-gray-600 transition-colors flex items-center gap-1"
                            >
                                <History className="w-3 h-3" /> 수주 불러오기
                            </button>
                        </div>
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-white">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6 space-y-6">
                    {/* 수출 견적 전용 필드 */}
                    {formData.is_export && (
                        <div className="border border-emerald-700/50 rounded-lg p-4 bg-emerald-900/10 space-y-4">
                            <h3 className="text-sm font-semibold text-emerald-400 flex items-center gap-2">
                                📦 수출 견적 정보 (Export Quotation)
                            </h3>
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                <div>
                                    <label className="block text-xs font-medium text-gray-400 mb-1">Offer No. <span className="text-gray-500">(\uBE48 칸은 저장 시 자동생성)</span></label>
                                    <input type="text" value={formData.offer_no} onChange={e => setFormData(p => ({ ...p, offer_no: e.target.value }))} className="w-full bg-gray-700 border-gray-600 rounded text-white p-2 text-sm" placeholder="DM20250511-001" />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-gray-400 mb-1">Messrs. (수신자)</label>
                                    <input type="text" value={formData.messrs} onChange={e => setFormData(p => ({ ...p, messrs: e.target.value }))} className="w-full bg-gray-700 border-gray-600 rounded text-white p-2 text-sm" placeholder="Prof. Name, University" />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-gray-400 mb-1">Freight (USD)</label>
                                    <input type="number" value={formData.freight} onChange={e => setFormData(p => ({ ...p, freight: parseFloat(e.target.value) || 0 }))} className="w-full bg-gray-700 border-gray-600 rounded text-white p-2 text-sm" />
                                </div>
                            </div>
                            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                                {[['origin','출처국 (Origin)'],['packing','포장 (Packing)'],['shipping_port','선적항 (Shipping Port)'],['destination','목적지 (Destination)'],['shipment','선적 (Shipment)'],['validity','유효기간 (Validity)']].map(([k, label]) => (
                                    <div key={k}>
                                        <label className="block text-xs text-gray-400 mb-1">{label}</label>
                                        <input type="text" value={formData.export_terms[k] || ''} onChange={e => setFormData(p => ({ ...p, export_terms: { ...p.export_terms, [k]: e.target.value } }))} className="w-full bg-gray-700 border-gray-600 rounded text-white p-2 text-sm" />
                                    </div>
                                ))}
                            </div>
                            <div>
                                <label className="block text-xs text-gray-400 mb-1">Incoterms</label>
                                <div className="flex gap-2">
                                    {['Ex-work','FOB','CIF','Others'].map(t => (
                                        <label key={t} className="flex items-center gap-1 text-sm text-gray-300 cursor-pointer">
                                            <input type="radio" name="incoterms" value={t} checked={formData.export_terms.incoterms === t} onChange={() => setFormData(p => ({ ...p, export_terms: { ...p.export_terms, incoterms: t } }))} className="accent-emerald-500" />
                                            {t}
                                        </label>
                                    ))}
                                    {formData.export_terms.incoterms === 'Others' && (
                                        <input type="text" value={formData.export_terms.incoterms_other || ''} onChange={e => setFormData(p => ({ ...p, export_terms: { ...p.export_terms, incoterms_other: e.target.value } }))} className="flex-1 bg-gray-700 border-gray-600 rounded text-white px-2 py-1 text-sm" placeholder="적용 모델 입력" />
                                    )}
                                </div>
                            </div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                {[['payment','결제 (Payment)'],['bank_name','은행명 (Bank Name)'],['bank_address','은행주소 (Bank Address)'],['account_no','계좌번호 (Account No.)'],['swift_code','SWIFT Code'],['accepted_by','담당자 (Accepted By)'],['remarks','버말 (Remarks)'],['contacts','Contacts']].map(([k, label]) => (
                                    <div key={k}>
                                        <label className="block text-xs text-gray-400 mb-1">{label}</label>
                                        <input type="text" value={formData.export_terms[k] || ''} onChange={e => setFormData(p => ({ ...p, export_terms: { ...p.export_terms, [k]: e.target.value } }))} className="w-full bg-gray-700 border-gray-600 rounded text-white p-2 text-sm" />
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-400 mb-1">거래처 (고객사)</label>
                            <Select
                                value={partners.filter(p => p.partner_type.includes('CUSTOMER')).map(p => ({ value: p.id, label: p.name })).find(opt => opt.value === formData.partner_id)}
                                onChange={(option) => setFormData({ ...formData, partner_id: option ? option.value : '' })}
                                options={partners.filter(p => p.partner_type.includes('CUSTOMER')).map(p => ({ value: p.id, label: p.name }))}
                                styles={selectStyles}
                                placeholder="거래처를 선택하세요"
                                isClearable
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-400 mb-1">견적일자</label>
                            <input type="date" value={formData.estimate_date} onChange={(e) => setFormData({ ...formData, estimate_date: e.target.value })} className="w-full bg-gray-700 border-gray-600 rounded-lg text-white p-2.5" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-400 mb-1">유효기간</label>
                            <input type="date" value={formData.valid_until} onChange={(e) => setFormData({ ...formData, valid_until: e.target.value })} className="w-full bg-gray-700 border-gray-600 rounded-lg text-white p-2.5" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-400 mb-1">비고</label>
                            <input type="text" value={formData.note} onChange={(e) => setFormData({ ...formData, note: e.target.value })} className="w-full bg-gray-700 border-gray-600 rounded-lg text-white p-2.5" placeholder="특이사항 입력" />
                        </div>
                    </div>

                    <div>
                        <div className="flex justify-between items-center mb-2">
                            <label className="text-sm font-medium text-gray-400">파일 첨부 (도면/의뢰서)</label>
                            <label className="cursor-pointer bg-gray-700 text-gray-300 px-3 py-1 rounded text-sm hover:bg-gray-600 flex items-center gap-2">
                                <Upload className="w-3 h-3" /> 파일 선택
                                <input type="file" multiple className="hidden" onChange={handleFileUpload} />
                            </label>
                        </div>
                        {formData.attachment_file.length > 0 && (
                            <div className="flex flex-wrap gap-2">
                                {formData.attachment_file.map((file, idx) => (
                                    <div key={idx} className="flex items-center gap-2 bg-gray-900 px-3 py-1 rounded-full border border-gray-700 text-sm text-gray-300">
                                        <FileText className="w-3 h-3" />
                                        <span className="truncate max-w-[150px]">{file.name}</span>
                                        <button onClick={() => removeFile(idx)} className="text-gray-500 hover:text-red-400"><X className="w-3 h-3" /></button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    <div>
                        <div className="flex justify-between items-center mb-2">
                            <h3 className="text-lg font-semibold text-white">견적 품목</h3>
                            <div className="flex gap-2">
                                <button onClick={addDiscount} className="px-3 py-1 bg-amber-600 text-white rounded text-sm hover:bg-amber-500 flex items-center gap-1"><Plus className="w-3 h-3" /> 할인 추가</button>
                                <button onClick={addItem} className="px-3 py-1 bg-blue-600 text-white rounded text-sm hover:bg-blue-500 flex items-center gap-1"><Plus className="w-3 h-3" /> 품목 추가</button>
                            </div>
                        </div>

                        <div className="bg-gray-900 rounded-lg overflow-x-auto border border-gray-700">
                            <table className="w-full text-sm text-left text-gray-400" style={{ tableLayout: 'fixed', minWidth: '800px' }}>
                                <colgroup>
                                    <col style={{ width: colWidths.name + 'px' }} />
                                    <col style={{ width: colWidths.spec + 'px' }} />
                                    <col style={{ width: colWidths.qty + 'px' }} />
                                    <col style={{ width: colWidths.price + 'px' }} />
                                    <col style={{ width: colWidths.amount + 'px' }} />
                                    <col style={{ width: colWidths.note + 'px' }} />
                                    <col style={{ width: '40px' }} />
                                </colgroup>
                                <thead className="bg-gray-800 text-xs uppercase font-medium">
                                    <tr>
                                        {[['name','품명'],['spec','규격'],['qty','수량'],['price','단가 / 통화'],['amount','금액'],['note','비고']].map(([key, label]) => (
                                            <th key={key} className="px-4 py-2" style={{ position: 'relative', userSelect: 'none' }}>
                                                {label}
                                                <div onMouseDown={(e) => onResizerMouseDown(key, e)} style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: '6px', cursor: 'col-resize', background: 'transparent', zIndex: 1 }} title="드래그하여 열 너비 조정" />
                                            </th>
                                        ))}
                                        <th className="px-4 py-2 w-10"></th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-800">
                                    {formData.items.length === 0 ? (
                                        <tr><td colSpan="7" className="px-4 py-8 text-center text-gray-600">등록된 품목이 없습니다.</td></tr>
                                    ) : (
                                        formData.items.map((item, index) => (
                                            <tr key={index} className={item.is_discount ? "bg-amber-900/10" : ""}>
                                                <td className="px-4 py-2 text-white">
                                                    {item.is_discount ? (
                                                        <span className="font-bold text-amber-400">할인금액</span>
                                                    ) : (
                                                        <CreatableSelect
                                                            options={partnerProducts.map(p => {
                                                                const base = p.specification ? `${p.name} (${p.specification})` : p.name;
                                                                const label = !p.partner_id ? `[공용] ${base}` : base;
                                                                return { value: p, label };
                                                            })}
                                                            value={item.product_id ? { value: item, label: item.product_spec ? `${item.product_name} (${item.product_spec})` : item.product_name } : null}
                                                            onChange={(opt) => opt && handleProductSelect(index, opt.value)}
                                                            formatCreateLabel={(inputValue) => `+ "${inputValue}" 신규 제품으로 등록`}
                                                            onCreateOption={(inputValue) => {
                                                                setNewProductInitData({
                                                                    name: inputValue.trim(),
                                                                    partner_id: formData.partner_id || '',
                                                                });
                                                                setNewProductTargetIndex(index);
                                                                setShowProductModal(true);
                                                            }}
                                                            styles={{
                                                                ...selectStyles,
                                                                control: (base) => ({ ...base, minHeight: '34px', backgroundColor: '#1F2937', fontSize: '13px' }),
                                                                valueContainer: (base) => ({ ...base, padding: '0 8px' }),
                                                                menuPortal: (base) => ({ ...base, zIndex: 10050 }),
                                                            }}
                                                            menuPortalTarget={document.body}
                                                            menuPosition="fixed"
                                                            placeholder="품목 검색 또는 신규 입력..."
                                                            isSearchable
                                                        />
                                                    )}
                                                </td>
                                                <td className="px-4 py-2">{item.product_spec}</td>
                                                <td className="px-4 py-2">
                                                    <input type="number" value={item.quantity} onChange={(e) => updateItem(index, 'quantity', parseInt(e.target.value) || 0)} disabled={item.is_discount} className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-right text-white disabled:opacity-50" />
                                                </td>
                                                <td className="px-4 py-2">
                                                    <div className="flex items-center gap-1">
                                                        <span className={item.is_discount ? "text-amber-400" : ""}>{item.is_discount ? "-" : ""}</span>
                                                        <input type="number" value={item.unit_price} onChange={(e) => updateItem(index, 'unit_price', parseFloat(e.target.value) || 0)} className={cn("w-20 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-right text-white", item.is_discount && "text-amber-400")} />
                                                        {!item.is_discount && (
                                                            <>
                                                                <CurrencySelect
                                                                    value={item.currency || 'KRW'}
                                                                    onChange={(v) => updateItem(index, 'currency', v)}
                                                                    className="!py-1 text-xs"
                                                                />
                                                                <button type="button" onClick={() => openPriceHistory(index, item.product_id)} className="p-1 text-gray-400 hover:text-blue-400 transition-colors" title="과거 단가 이력"><History className="w-4 h-4" /></button>
                                                            </>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className={cn("px-4 py-2 text-right font-medium", item.is_discount ? "text-amber-400" : "text-blue-400")}>
                                                    {formatCurrency(item.is_discount ? -Math.abs(item.unit_price) : (item.quantity * item.unit_price), item.currency || 'KRW')}
                                                </td>
                                                <td className="px-4 py-2">
                                                    <input type="text" value={item.note || ''} onChange={(e) => updateItem(index, 'note', e.target.value)} className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1 text-white" />
                                                </td>
                                                <td className="px-4 py-2 text-center">
                                                    <button onClick={() => removeItem(index)} className="text-gray-500 hover:text-red-400"><Trash2 className="w-4 h-4" /></button>
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            {formData.items.length > 0 && (() => {
                                    const krwTotal = formData.items.filter(i => (i.currency || 'KRW') === 'KRW').reduce((s, i) => s + (i.is_discount ? -Math.abs(i.unit_price) : i.quantity * i.unit_price), 0);
                                    const usdTotal = formData.items.filter(i => (i.currency || 'KRW') === 'USD').reduce((s, i) => s + (i.quantity * i.unit_price), 0);
                                    return (
                                        <tfoot className="bg-gray-800 font-bold text-white">
                                            {krwTotal !== 0 && (
                                                <tr>
                                                    <td colSpan="4" className="px-4 py-1.5 text-right text-gray-400 text-sm">화 합계</td>
                                                    <td className="px-4 py-1.5 text-right text-blue-400">{formatCurrency(krwTotal, 'KRW')}</td>
                                                    <td colSpan="2"></td>
                                                </tr>
                                            )}
                                            {usdTotal !== 0 && (
                                                <tr>
                                                    <td colSpan="4" className="px-4 py-1.5 text-right text-gray-400 text-sm">$ 합계</td>
                                                    <td className="px-4 py-1.5 text-right text-emerald-400">{formatCurrency(usdTotal, 'USD')}</td>
                                                    <td colSpan="2"></td>
                                                </tr>
                                            )}
                                        </tfoot>
                                    );
                                })()}
                            </table>
                        </div>
                    </div>
                </div>

                <div className="p-6 border-t border-gray-700 flex justify-end gap-3">
                    <button onClick={onClose} className="px-4 py-2 rounded-lg text-gray-300 hover:bg-gray-700">취소</button>
                    <button onClick={handleSubmit} className="px-6 py-2 bg-blue-600 rounded-lg text-white hover:bg-blue-500 font-medium">저장</button>
                </div>
            </div>

            <OrderHistoryModal isOpen={showOrderSelect} onClose={() => setShowOrderSelect(false)} onSelect={handleOrderSelect} partnerId={formData.partner_id} />
            <QuotationHistoryModal isOpen={showEstimateSelect} onClose={() => setShowEstimateSelect(false)} onSelect={handleEstimateSelect} partnerId={formData.partner_id} />

            {showPriceHistory && (
                <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4">
                    <div className="bg-gray-800 rounded-lg border border-gray-700 w-full max-w-lg shadow-2xl flex flex-col max-h-[70vh]">
                        <div className="p-4 border-b border-gray-700 flex justify-between items-center bg-gray-900/40">
                            <h3 className="text-white font-bold flex items-center gap-2"><History className="w-4 h-4 text-blue-400" /> 과거 단가 이력 조회</h3>
                            <button onClick={() => setShowPriceHistory(false)} className="text-gray-500 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
                        </div>
                        <div className="p-4 overflow-y-auto">
                            {loadingHistory ? (
                                <div className="text-center py-8 text-gray-500">로딩 중...</div>
                            ) : priceHistory.length > 0 ? (
                                <table className="w-full text-xs text-left">
                                    <thead className="text-gray-500 uppercase bg-gray-900/50">
                                        <tr>
                                            <th className="px-3 py-2">일자</th>
                                            <th className="px-3 py-2">구분</th>
                                            <th className="px-3 py-2">거래처</th>
                                            <th className="px-3 py-2 text-right">단가</th>
                                            <th className="px-3 py-2 text-center">선택</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-700 text-gray-300">
                                        {priceHistory.map((h, i) => (
                                            <tr key={i} className="hover:bg-gray-700/50">
                                                <td className="px-3 py-2">{h.date}</td>
                                                <td className="px-3 py-2 text-center">
                                                    <span className={cn("text-[9px] px-1 rounded border", h.type === 'QUOTATION' ? "bg-amber-900/30 border-amber-800 text-amber-300" : "bg-emerald-900/30 border-emerald-800 text-emerald-300")}>{h.type === 'QUOTATION' ? '견적' : '수주'}</span>
                                                </td>
                                                <td className="px-3 py-2">{h.partner_name}</td>
                                                <td className="px-3 py-2 text-right text-blue-400 font-medium">₩{h.unit_price.toLocaleString()}</td>
                                                <td className="px-3 py-2 text-center">
                                                    <button onClick={() => { updateItem(historyTargetIndex, 'unit_price', h.unit_price); setShowPriceHistory(false); }} className="text-[10px] bg-blue-600/20 text-blue-400 hover:bg-blue-600/40 px-1.5 py-0.5 rounded border border-blue-600/30">적용</button>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            ) : (
                                <div className="text-center py-10 text-gray-500">과거 거래 이력이 없습니다.</div>
                            )}
                        </div>
                        <div className="p-3 border-t border-gray-700 flex justify-end bg-gray-900/20">
                            <button onClick={() => setShowPriceHistory(false)} className="px-4 py-1.5 bg-gray-700 text-white rounded text-sm hover:bg-gray-600 transition-colors">닫기</button>
                        </div>
                    </div>
                </div>
            )}

            <ProductModal
                isOpen={showProductModal}
                onClose={() => {
                    setShowProductModal(false);
                    setNewProductTargetIndex(null);
                }}
                type="PRODUCED"
                initialData={newProductInitData}
                onSuccess={(createdProduct) => {
                    if (!createdProduct) return;
                    setPartnerProducts(prev => {
                        const exists = prev.some(p => p.id === createdProduct.id);
                        return exists ? prev.map(p => p.id === createdProduct.id ? createdProduct : p) : [createdProduct, ...prev];
                    });
                    if (newProductTargetIndex !== null) {
                        setFormData(prev => {
                            const updatedItems = [...prev.items];
                            if (updatedItems[newProductTargetIndex]) {
                                updatedItems[newProductTargetIndex] = {
                                    ...updatedItems[newProductTargetIndex],
                                    product_id: createdProduct.id,
                                    product_name: createdProduct.name,
                                    product_spec: createdProduct.specification || '',
                                    unit: createdProduct.unit || 'EA',
                                    unit_price: createdProduct.recent_price || 0,
                                    currency: createdProduct.price_currency || updatedItems[newProductTargetIndex].currency || (prev.is_export ? 'USD' : 'KRW'),
                                    is_new: false,
                                };
                            }
                            return { ...prev, items: updatedItems };
                        });
                    }
                }}
            />
        </div>
    );
};

export default EstimateModal;
