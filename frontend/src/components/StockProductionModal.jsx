import React, { useState, useEffect, useMemo } from 'react';
import { X, Search, Plus, Trash2, Package, Building2 } from 'lucide-react';
import Select from 'react-select';
import api from '../lib/api';
import { cn } from '../lib/utils';

// ── 품목 기본 행 ─────────────────────────────────────
const emptyItem = () => ({
    _id: Math.random(),
    product: null,
    quantity: 1,
    target_date: '',
    note: '',
});

// ── react-select 시맨틱 테마 스타일 (Dark & Light · 모달 포털 호환) ──
const productSelectStyles = {
    control: (base, state) => ({
        ...base,
        minHeight: '38px',
        backgroundColor: 'var(--bg-surface)',
        borderColor: state.isFocused ? '#0071e3' : 'var(--border-default)',
        borderRadius: '8px',
        boxShadow: state.isFocused ? '0 0 0 1px #0071e3' : 'none',
        fontSize: '0.875rem',
        color: 'var(--text-primary)',
        '&:hover': {
            borderColor: '#0071e3',
        },
    }),
    valueContainer: (base) => ({
        ...base,
        padding: '2px 10px',
    }),
    input: (base) => ({
        ...base,
        color: 'var(--text-primary)',
        margin: 0,
        padding: 0,
    }),
    placeholder: (base) => ({
        ...base,
        color: 'var(--text-muted)',
        fontSize: '0.875rem',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
    }),
    singleValue: (base) => ({
        ...base,
        color: 'var(--text-primary)',
    }),
    clearIndicator: (base) => ({
        ...base,
        color: 'var(--text-muted)',
        cursor: 'pointer',
        '&:hover': { color: 'var(--text-primary)' },
    }),
    dropdownIndicator: (base) => ({
        ...base,
        color: 'var(--text-muted)',
        cursor: 'pointer',
        '&:hover': { color: 'var(--text-primary)' },
    }),
    indicatorSeparator: (base) => ({
        ...base,
        backgroundColor: 'var(--border-default)',
    }),
    menuPortal: (base) => ({
        ...base,
        zIndex: 10050,
    }),
    menu: (base) => ({
        ...base,
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-default)',
        borderRadius: '10px',
        overflow: 'hidden',
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.25)',
    }),
    menuList: (base) => ({
        ...base,
        maxHeight: '260px',
        padding: '4px',
    }),
    option: (base, state) => ({
        ...base,
        backgroundColor: state.isSelected
            ? 'var(--color-primary)'
            : state.isFocused
                ? 'var(--bg-hover)'
                : 'transparent',
        color: state.isSelected ? '#ffffff' : 'var(--text-primary)',
        borderRadius: '8px',
        padding: '8px 10px',
        cursor: 'pointer',
        '&:active': {
            backgroundColor: 'var(--bg-selected)',
        },
    }),
    noOptionsMessage: (base) => ({
        ...base,
        color: '#9ca3af',
        fontSize: '0.8rem',
        padding: '16px',
    }),
    loadingMessage: (base) => ({
        ...base,
        color: '#60a5fa',
        fontSize: '0.8rem',
    }),
};

const filterProductOption = (option, rawInput) => {
    const q = (rawInput || '').trim().toLowerCase();
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    const target = option.data?.searchText || '';
    return tokens.every(tok => target.includes(tok));
};

// ── 메인 컴포넌트 ─────────────────────────────────────
const StockProductionModal = ({ isOpen, onClose, onSuccess, initialData }) => {
    const isEdit = !!initialData;

    // Step 1: 거래처 / Step 2: 품목 입력
    const [step, setStep] = useState(1);
    const [partners, setPartners] = useState([]);
    const [partnerSearch, setPartnerSearch] = useState('');
    const [selectedPartner, setSelectedPartner] = useState(null);

    const [commonDate, setCommonDate] = useState(new Date().toISOString().split('T')[0]); // 요청일
    const [items, setItems] = useState([emptyItem()]);
    const [productOptions, setProductOptions] = useState([]);
    const [includeAllPartners, setIncludeAllPartners] = useState(false);
    const [loading, setLoading] = useState(false);
    const [loadingProducts, setLoadingProducts] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    // ── 초기화 ──────────────────────────────────────
    useEffect(() => {
        if (!isOpen) return;
        setLoading(true);
        api.get('/basics/partners/', { params: { type: 'CUSTOMER' } })
            .then(r => setPartners(r.data || []))
            .catch(() => {})
            .finally(() => setLoading(false));

        if (isEdit) {
            setSelectedPartner(initialData.partner || null);
            setCommonDate(initialData.request_date || new Date().toISOString().split('T')[0]);
            setIncludeAllPartners(false);
            setItems([{
                _id: Math.random(),
                product: initialData.product || null,
                quantity: initialData.quantity || 1,
                target_date: initialData.target_date || '',
                note: initialData.note || '',
            }]);
            setStep(2);
            if (initialData.partner?.id) {
                loadProducts(initialData.partner.id, false);
            } else {
                loadProducts(null, true);
            }
        } else {
            reset();
        }
    }, [isOpen, initialData]);

    const reset = () => {
        setStep(1);
        setSelectedPartner(null);
        setPartnerSearch('');
        setCommonDate(new Date().toISOString().split('T')[0]);
        setItems([emptyItem()]);
        setProductOptions([]);
        setIncludeAllPartners(false);
    };

    const loadProducts = async (partnerId, loadAll = false) => {
        setLoadingProducts(true);
        try {
            const params = (loadAll || !partnerId)
                ? { limit: 9999 }
                : { partner_id: partnerId, limit: 9999 };
            const r = await api.get('/product/products/', { params });
            // 소모품(CONSUMABLE)은 재고생산 대상에서 제외하고, 선택 고객사 전용 -> 공용 -> 타사 순으로 정렬
            const list = (r.data || []).filter(p => p.item_type !== 'CONSUMABLE');
            const pidNum = partnerId ? Number(partnerId) : null;
            const getGroupRank = (p) => {
                if (pidNum && Number(p.partner_id) === pidNum) return 0; // 선택 고객사 전용
                if (!p.partner_id) return 1; // 공용 품목
                return 2; // 타 거래처 품목
            };
            list.sort((a, b) => {
                const gDiff = getGroupRank(a) - getGroupRank(b);
                if (gDiff !== 0) return gDiff;
                const tA = a.item_type === 'PART' ? 1 : 0;
                const tB = b.item_type === 'PART' ? 1 : 0;
                if (tA !== tB) return tA - tB;
                return (a.name || '').localeCompare(b.name || '', 'ko');
            });
            setProductOptions(list);
        } catch {
            setProductOptions([]);
        } finally {
            setLoadingProducts(false);
        }
    };

    // ── 거래처 선택 ──────────────────────────────────
    const handlePartnerSelect = async (partner) => {
        setSelectedPartner(partner);
        setIncludeAllPartners(false);
        setStep(2);
        await loadProducts(partner.id, false);
    };

    const handleToggleIncludeAll = async (checked) => {
        setIncludeAllPartners(checked);
        await loadProducts(selectedPartner?.id, checked);
    };

    // ── 품목 행 수정 ──────────────────────────────────
    const updateItem = (idx, patch) => {
        setItems(prev => prev.map((it, i) => i === idx ? { ...it, ...patch } : it));
    };

    const addItem = () => setItems(prev => [...prev, emptyItem()]);
    const removeItem = (idx) => setItems(prev => prev.filter((_, i) => i !== idx));

    const handleProductSelect = (idx, product) => {
        updateItem(idx, { product: product || null });
    };

    // react-select 옵션 목록 메모이제이션
    const selectOptions = useMemo(() => {
        const pidNum = selectedPartner?.id ? Number(selectedPartner.id) : null;
        return productOptions.map(p => {
            const isDedicated = Boolean(pidNum && Number(p.partner_id) === pidNum);
            const isCommon = !p.partner_id;
            const base = p.specification ? `${p.name} (${p.specification})` : (p.name || '');
            const prefix = isCommon ? '[공용] ' : (!isDedicated && p.partner_name ? `[${p.partner_name}] ` : '');
            return {
                value: p.id,
                label: `${prefix}${base}`,
                product: p,
                isDedicated,
                isCommon,
                searchText: `${p.name || ''} ${p.specification || ''} ${p.material || ''} ${p.partner_name || ''}`.toLowerCase(),
            };
        });
    }, [productOptions, selectedPartner?.id]);

    const { dedicatedCount, commonCount, otherCount } = useMemo(() => {
        const pidNum = selectedPartner?.id ? Number(selectedPartner.id) : null;
        let dedicated = 0;
        let common = 0;
        let other = 0;
        for (const p of productOptions) {
            if (pidNum && Number(p.partner_id) === pidNum) dedicated++;
            else if (!p.partner_id) common++;
            else other++;
        }
        return { dedicatedCount: dedicated, commonCount: common, otherCount: other };
    }, [productOptions, selectedPartner?.id]);

    // ── 제출 ──────────────────────────────────────────
    const handleSubmit = async () => {
        // 유효성 검사
        for (const it of items) {
            if (!it.product) return alert('모든 행에 제품을 선택해주세요.');
            if (!it.quantity || it.quantity <= 0) return alert('수량을 입력해주세요.');
            if (!it.target_date) return alert('완료 예정일을 입력해주세요.');
        }

        setSubmitting(true);
        try {
            const payload = {
                partner_id: selectedPartner?.id || null,
                request_date: commonDate,
                note: '',
                items: items.map(it => ({
                    product_id: it.product.id,
                    quantity: it.quantity,
                    target_date: it.target_date,
                    note: it.note,
                })),
            };

            if (isEdit && initialData?.order_id) {
                // 헤더 기준 수정
                await api.put(`/inventory/production-orders/${initialData.order_id}`, payload);
                alert('재고 생산 요청이 수정되었습니다.');
            } else if (isEdit) {
                // 기존 단건(order_id 없는) 수정 — 이전 방식 유지
                const it = items[0];
                await api.put(`/inventory/productions/${initialData.id}`, {
                    product_id: it.product.id,
                    partner_id: selectedPartner?.id || null,
                    quantity: it.quantity,
                    request_date: commonDate,
                    target_date: it.target_date,
                    note: it.note,
                });
                alert('재고 생산 요청이 수정되었습니다.');
            } else {
                // 신규 등록: 헤더 + 품목 일괄 생성
                const res = await api.post('/inventory/production-orders', payload);
                const orderNo = res.data.order_no;
                alert(`재고생산 요청 ${items.length}건이 등록되었습니다. (주문번호: ${orderNo})`);
            }
            onSuccess();
        } catch (e) {
            alert('저장 실패: ' + (e.response?.data?.detail || e.message));
        } finally {
            setSubmitting(false);
        }
    };

    if (!isOpen) return null;

    const partnerTokens = partnerSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filteredPartners = partners.filter(p => {
        if (partnerTokens.length === 0) return true;
        const haystack = `${p.name || ''} ${p.code || ''} ${p.business_no || ''} ${p.representative || ''}`.toLowerCase();
        return partnerTokens.every(tok => haystack.includes(tok));
    });

    return (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div className="bg-gray-900 rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col border border-gray-700 shadow-2xl">

                {/* ── 헤더 ── */}
                <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-blue-500/20 rounded-lg">
                            <Package className="w-5 h-5 text-blue-400" />
                        </div>
                        <div>
                            <h2 className="text-lg font-bold text-white">
                                {isEdit ? '재고생산 요청 수정' : '재고생산 요청 등록'}
                            </h2>
                            <p className="text-xs text-gray-500">
                                {step === 1 ? '고객사를 먼저 선택하세요' : `${selectedPartner?.name || '고객사 선택됨'} · 품목 입력`}
                            </p>
                        </div>
                    </div>
                    <button onClick={onClose} className="text-gray-500 hover:text-white transition-colors">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* ── 스텝 인디케이터 ── */}
                <div className="px-6 pt-4 flex items-center gap-2 text-xs text-gray-500">
                    <div className={cn("flex items-center gap-1.5", step >= 1 ? "text-blue-400" : "")}>
                        <span className={cn("w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold border",
                            step >= 1 ? "bg-blue-500 border-blue-500 text-white" : "border-gray-600"
                        )}>1</span>
                        고객사 선택
                    </div>
                    <div className="flex-1 h-px bg-gray-700 mx-1" />
                    <div className={cn("flex items-center gap-1.5", step >= 2 ? "text-blue-400" : "")}>
                        <span className={cn("w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold border",
                            step >= 2 ? "bg-blue-500 border-blue-500 text-white" : "border-gray-600"
                        )}>2</span>
                        품목 및 수량 입력
                    </div>
                </div>

                {/* ── 바디 ── */}
                <div className="flex-1 overflow-y-auto p-6 space-y-5">

                    {/* ── STEP 1: 거래처 ── */}
                    {step === 1 && (
                        <div className="space-y-4">
                            <div className="relative">
                                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
                                <input
                                    type="text"
                                    placeholder="고객사명 검색..."
                                    value={partnerSearch}
                                    onChange={e => setPartnerSearch(e.target.value)}
                                    className="w-full bg-gray-800 border border-gray-700 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white focus:ring-2 focus:ring-blue-500 outline-none"
                                    autoFocus
                                />
                            </div>
                            <div className="border border-gray-700 rounded-xl overflow-hidden bg-gray-800/50 max-h-72 overflow-y-auto">
                                {loading ? (
                                    <div className="p-8 text-center text-gray-500 text-sm">불러오는 중...</div>
                                ) : filteredPartners.length === 0 ? (
                                    <div className="p-8 text-center text-gray-500 text-sm">검색 결과가 없습니다.</div>
                                ) : filteredPartners.map(p => (
                                    <button
                                        key={p.id}
                                        onClick={() => handlePartnerSelect(p)}
                                        className="w-full px-4 py-3.5 text-left text-sm border-b border-gray-700/50 last:border-0 hover:bg-blue-600/20 transition-colors flex items-center gap-3 group"
                                    >
                                        <div className="p-1.5 bg-gray-700 rounded-lg group-hover:bg-blue-600/30">
                                            <Building2 className="w-4 h-4 text-gray-400 group-hover:text-blue-400" />
                                        </div>
                                        <div>
                                            <div className="font-medium text-white">{p.name}</div>
                                            <div className="text-xs text-gray-500">{p.code} {p.representative && `· ${p.representative}`}</div>
                                        </div>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* ── STEP 2: 품목 입력 ── */}
                    {step === 2 && (
                        <div className="space-y-5">
                            {/* 고객사 배지 */}
                            <div className="flex items-center justify-between p-3 bg-blue-600/10 border border-blue-600/20 rounded-xl">
                                <div className="flex items-center gap-2 text-sm">
                                    <Building2 className="w-4 h-4 text-blue-400" />
                                    <span className="text-gray-400">고객사:</span>
                                    <span className="text-blue-400 font-bold">{selectedPartner?.name || '(미선택)'}</span>
                                </div>
                                {!isEdit && (
                                    <button onClick={() => setStep(1)} className="text-xs text-blue-400 hover:underline">변경</button>
                                )}
                            </div>

                            {/* 요청일 (공통) */}
                            <div className="flex items-center gap-3">
                                <label className="text-xs text-gray-500 w-20 shrink-0">요청일</label>
                                <input
                                    type="date"
                                    value={commonDate}
                                    onChange={e => setCommonDate(e.target.value)}
                                    className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white outline-none focus:ring-2 focus:ring-blue-500"
                                />
                            </div>

                            {/* 품목 테이블 */}
                            <div>
                                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className="text-xs font-bold text-gray-400 uppercase tracking-wider">품목 목록</span>
                                        <span className="text-[11px] text-gray-500">
                                            {loadingProducts
                                                ? '(품목 불러오는 중...)'
                                                : `(고객사 전용 ${dedicatedCount}건 · 공용 ${commonCount}건${includeAllPartners && otherCount > 0 ? ` · 타사 ${otherCount}건` : ''})`}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <label className="flex items-center gap-1.5 text-xs text-gray-300 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={includeAllPartners}
                                                onChange={(e) => handleToggleIncludeAll(e.target.checked)}
                                                className="rounded border-gray-600 bg-gray-800 text-blue-500 focus:ring-blue-500"
                                            />
                                            타 거래처 품목 포함
                                        </label>
                                        {!isEdit && (
                                            <button
                                                onClick={addItem}
                                                className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 bg-blue-600/10 hover:bg-blue-600/20 border border-blue-600/20 rounded-lg px-3 py-1.5 transition-all"
                                            >
                                                <Plus className="w-3 h-3" /> 품목 추가
                                            </button>
                                        )}
                                    </div>
                                </div>

                                <div className="space-y-3">
                                    {items.map((it, idx) => (
                                        <ItemRow
                                            key={it._id}
                                            item={it}
                                            idx={idx}
                                            selectOptions={selectOptions}
                                            selectedPartnerId={selectedPartner?.id}
                                            loadingProducts={loadingProducts}
                                            canDelete={items.length > 1 && !isEdit}
                                            onUpdate={(patch) => updateItem(idx, patch)}
                                            onDelete={() => removeItem(idx)}
                                            onProductSelect={(prod) => handleProductSelect(idx, prod)}
                                        />
                                    ))}
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* ── 하단 버튼 ── */}
                <div className="px-6 py-4 border-t border-gray-800 flex justify-between items-center">
                    <div className="text-xs text-gray-600">
                        {step === 2 && !isEdit && `총 ${items.length}건 등록 예정`}
                    </div>
                    <div className="flex gap-3">
                        <button onClick={onClose} className="px-4 py-2 rounded-xl text-gray-400 hover:bg-gray-800 transition-colors text-sm">
                            취소
                        </button>
                        {step === 2 && (
                            <button
                                onClick={handleSubmit}
                                disabled={submitting}
                                className="px-6 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-white font-medium text-sm transition-all"
                            >
                                {submitting ? '저장 중...' : isEdit ? '수정 완료' : `재고생산 요청 (${items.length}건)`}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

// ── 품목 입력 행 컴포넌트 ─────────────────────────────
const ItemRow = ({ item, idx, selectOptions, selectedPartnerId, loadingProducts, canDelete, onUpdate, onDelete, onProductSelect }) => {
    const selectedOption = item.product
        ? selectOptions.find(o => o.value === item.product.id) || {
            value: item.product.id,
            label: `${!item.product.partner_id ? '[공용] ' : ''}${item.product.name || ''}${item.product.specification ? ` (${item.product.specification})` : ''}`,
            product: item.product,
            isDedicated: Boolean(selectedPartnerId && Number(item.product.partner_id) === Number(selectedPartnerId)),
            isCommon: !item.product.partner_id,
            searchText: `${item.product.name || ''} ${item.product.specification || ''} ${item.product.material || ''} ${item.product.partner_name || ''}`.toLowerCase(),
        }
        : null;

    const formatOptionLabel = (opt, { context }) => {
        const p = opt.product || {};
        if (context === 'value') {
            return (
                <div className="flex items-center gap-1.5 truncate">
                    {opt.isCommon && (
                        <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold">
                            공용
                        </span>
                    )}
                    {!opt.isDedicated && !opt.isCommon && p.partner_name && (
                        <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 font-semibold">
                            {p.partner_name}
                        </span>
                    )}
                    <span className="truncate font-medium text-white">{p.name}</span>
                    {p.specification && (
                        <span className="text-xs text-gray-400 truncate">({p.specification})</span>
                    )}
                </div>
            );
        }

        return (
            <div className="space-y-0.5">
                <div className="flex items-center gap-1.5 flex-wrap">
                    {opt.isDedicated ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 font-semibold">
                            전용
                        </span>
                    ) : opt.isCommon ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold">
                            공용
                        </span>
                    ) : (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 font-semibold">
                            타사{p.partner_name ? `: ${p.partner_name}` : ''}
                        </span>
                    )}
                    {p.item_type === 'PART' && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-700 text-gray-300">
                            부품
                        </span>
                    )}
                    <span className="font-medium text-sm text-white">{p.name}</span>
                </div>
                {(p.specification || p.material) && (
                    <div className="text-xs text-gray-400 pl-0.5">
                        {p.specification && <span>규격: {p.specification}</span>}
                        {p.specification && p.material && <span> · </span>}
                        {p.material && <span>재질: {p.material}</span>}
                    </div>
                )}
            </div>
        );
    };

    return (
        <div className="bg-gray-800/60 border border-gray-700 rounded-xl p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
                <span className="text-xs text-gray-500 font-mono pt-2 w-6 shrink-0">#{idx + 1}</span>

                {/* 제품 검색 (react-select 포털 렌더링) */}
                <div className="flex-1 min-w-0">
                    <Select
                        options={selectOptions}
                        value={selectedOption}
                        onChange={(opt) => onProductSelect(opt ? opt.product : null)}
                        filterOption={filterProductOption}
                        formatOptionLabel={formatOptionLabel}
                        styles={productSelectStyles}
                        menuPortalTarget={document.body}
                        menuPosition="fixed"
                        isLoading={loadingProducts}
                        isClearable
                        isSearchable
                        openMenuOnFocus
                        placeholder="품명, 규격, 재질로 검색하거나 클릭하여 선택..."
                        noOptionsMessage={({ inputValue }) =>
                            inputValue
                                ? `'${inputValue}'에 해당하는 품목이 없습니다. (타 거래처 품목이 필요하면 위 체크박스를 선택하세요)`
                                : '등록된 품목이 없습니다.'
                        }
                    />
                    {item.product && (item.product.specification || item.product.material) && (
                        <div className="text-[11px] text-blue-400 mt-1 ml-1 truncate">
                            {item.product.specification && `규격: ${item.product.specification}`}
                            {item.product.specification && item.product.material && ' · '}
                            {item.product.material && `재질: ${item.product.material}`}
                        </div>
                    )}
                </div>

                {canDelete && (
                    <button onClick={onDelete} className="text-red-500/60 hover:text-red-400 p-1.5 transition-colors shrink-0">
                        <Trash2 className="w-4 h-4" />
                    </button>
                )}
            </div>

            {/* 수량 / 완료예정일 / 비고 */}
            <div className="grid grid-cols-3 gap-3 ml-8">
                <div>
                    <label className="text-[10px] text-gray-500 block mb-1">요청 수량</label>
                    <input
                        type="number"
                        min={1}
                        value={item.quantity}
                        onChange={e => onUpdate({ quantity: parseInt(e.target.value) || 1 })}
                        className="w-full bg-gray-900 border border-gray-600 rounded-lg px-3 py-2 text-sm text-white text-right outline-none focus:ring-2 focus:ring-blue-500"
                    />
                </div>
                <div>
                    <label className="text-[10px] text-gray-500 block mb-1">완료 예정일 <span className="text-red-400">*</span></label>
                    <input
                        type="date"
                        value={item.target_date}
                        onChange={e => onUpdate({ target_date: e.target.value })}
                        className="w-full bg-gray-900 border border-gray-600 rounded-lg px-3 py-2 text-sm text-white outline-none focus:ring-2 focus:ring-blue-500"
                    />
                </div>
                <div>
                    <label className="text-[10px] text-gray-500 block mb-1">비고</label>
                    <input
                        type="text"
                        placeholder="특이사항..."
                        value={item.note}
                        onChange={e => onUpdate({ note: e.target.value })}
                        className="w-full bg-gray-900 border border-gray-600 rounded-lg px-3 py-2 text-sm text-white outline-none focus:ring-2 focus:ring-blue-500"
                    />
                </div>
            </div>
        </div>
    );
};

export default StockProductionModal;
