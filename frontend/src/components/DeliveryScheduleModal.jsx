import React, { useState, useEffect, useMemo } from 'react';
import { X, Truck, Search, Check } from 'lucide-react';
import api from '../lib/api';

const DeliveryScheduleModal = ({ open, onClose, initialDate, onSaved }) => {
    const [loading, setLoading] = useState(false);
    const [items, setItems] = useState([]);
    const [query, setQuery] = useState('');
    const [plannedDate, setPlannedDate] = useState(initialDate || '');
    const [selectedMap, setSelectedMap] = useState({}); // { [order_item_id]: { qty, note } }
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setPlannedDate(initialDate || new Date().toISOString().slice(0, 10));
        setSelectedMap({});
        setQuery('');
        setLoading(true);
        api.get('/sales/undelivered-items')
            .then((res) => setItems(Array.isArray(res.data?.items) ? res.data.items : []))
            .catch(() => setItems([]))
            .finally(() => setLoading(false));
    }, [open, initialDate]);

    const filteredItems = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return items;
        return items.filter(
            (it) =>
                (it.partner_name || '').toLowerCase().includes(q) ||
                (it.product_name || '').toLowerCase().includes(q) ||
                (it.specification || '').toLowerCase().includes(q) ||
                (it.order_no || '').toLowerCase().includes(q)
        );
    }, [items, query]);

    if (!open) return null;

    const toggleRow = (it) => {
        setSelectedMap((prev) => {
            const next = { ...prev };
            if (next[it.order_item_id]) {
                delete next[it.order_item_id];
            } else {
                next[it.order_item_id] = {
                    order_id: it.order_id,
                    order_item_id: it.order_item_id,
                    qty: it.remaining_quantity || 1,
                    note: '',
                };
            }
            return next;
        });
    };

    const updateSelectedField = (itemId, field, value) => {
        setSelectedMap((prev) => {
            if (!prev[itemId]) return prev;
            return {
                ...prev,
                [itemId]: { ...prev[itemId], [field]: value },
            };
        });
    };

    const selectedEntries = Object.values(selectedMap);

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!plannedDate) {
            alert('납품계획일을 선택해 주세요.');
            return;
        }
        if (selectedEntries.length === 0) {
            alert('미납 내역에서 납품할 품목을 1건 이상 선택해 주세요.');
            return;
        }
        setSaving(true);
        try {
            await api.post('/calendar/delivery-schedules', {
                items: selectedEntries.map((entry) => ({
                    order_id: entry.order_id,
                    order_item_id: entry.order_item_id,
                    planned_date: plannedDate,
                    planned_quantity: Math.max(0, Number(entry.qty) || 0),
                    note: entry.note || null,
                })),
            });
            onSaved?.();
            onClose();
        } catch (err) {
            alert(err?.response?.data?.detail || '납품계획 등록 중 오류가 발생했습니다.');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={onClose}>
            <div
                className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-5xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="px-6 py-4 border-b border-gray-800 flex items-center justify-between bg-gray-800/50">
                    <div className="flex items-center gap-2">
                        <Truck className="w-5 h-5 text-sky-400" />
                        <h2 className="text-lg font-bold text-white">미납 내역에서 영업 납품계획 추가</h2>
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-white p-1 rounded-lg">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="flex-1 flex flex-col overflow-hidden p-5 space-y-4">
                    {/* 상단 일자 + 검색 */}
                    <div className="flex flex-wrap items-end gap-4 bg-gray-800/40 border border-gray-800 rounded-xl p-3.5">
                        <div>
                            <label className="block text-xs text-gray-400 mb-1">납품계획일 *</label>
                            <input
                                type="date"
                                required
                                value={plannedDate}
                                onChange={(e) => setPlannedDate(e.target.value)}
                                className="bg-gray-900 border border-sky-500/60 rounded-lg px-3 py-2 text-sm text-white font-semibold"
                            />
                        </div>
                        <div className="flex-1 min-w-[220px]">
                            <label className="block text-xs text-gray-400 mb-1">미납 내역 검색 (업체명 · 품명 · 규격 · 수주번호)</label>
                            <div className="relative">
                                <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
                                <input
                                    type="text"
                                    value={query}
                                    onChange={(e) => setQuery(e.target.value)}
                                    placeholder="검색어를 입력하세요..."
                                    className="w-full bg-gray-900 border border-gray-700 rounded-lg pl-9 pr-3 py-2 text-sm text-white placeholder-gray-500"
                                />
                            </div>
                        </div>
                        <div className="text-xs text-gray-300 pb-2">
                            선택된 품목: <strong className="text-sky-400">{selectedEntries.length}</strong>건
                        </div>
                    </div>

                    {/* 미납 내역 테이블 */}
                    <div className="flex-1 overflow-auto border border-gray-800 rounded-xl bg-gray-950/40">
                        <table className="w-full text-xs text-left border-collapse">
                            <thead className="bg-gray-800/90 text-gray-300 sticky top-0 z-10 border-b border-gray-700">
                                <tr>
                                    <th className="px-3 py-2.5 text-center w-10">선택</th>
                                    <th className="px-3 py-2.5">업체명</th>
                                    <th className="px-3 py-2.5">품명 / 규격</th>
                                    <th className="px-3 py-2.5">수주번호</th>
                                    <th className="px-3 py-2.5 text-center">납기요청일</th>
                                    <th className="px-3 py-2.5 text-right">미납수량</th>
                                    <th className="px-3 py-2.5 text-right w-28">계획수량</th>
                                    <th className="px-3 py-2.5 w-44">비고 (배차/메모)</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800 text-gray-200">
                                {loading ? (
                                    <tr>
                                        <td colSpan={8} className="px-4 py-16 text-center text-gray-400 animate-pulse">
                                            미납 내역을 불러오는 중...
                                        </td>
                                    </tr>
                                ) : filteredItems.length === 0 ? (
                                    <tr>
                                        <td colSpan={8} className="px-4 py-16 text-center text-gray-500">
                                            미납 내역이 없습니다.
                                        </td>
                                    </tr>
                                ) : (
                                    filteredItems.map((it) => {
                                        const sel = selectedMap[it.order_item_id];
                                        const checked = Boolean(sel);
                                        return (
                                            <tr
                                                key={it.order_item_id}
                                                onClick={() => toggleRow(it)}
                                                className={`cursor-pointer transition-colors ${
                                                    checked ? 'bg-sky-500/15' : 'hover:bg-gray-800/40'
                                                }`}
                                            >
                                                <td className="px-3 py-2.5 text-center">
                                                    <span className={`inline-flex w-4 h-4 items-center justify-center rounded border ${
                                                        checked ? 'bg-sky-500 border-sky-400 text-white' : 'border-gray-600'
                                                    }`}>
                                                        {checked && <Check className="w-3 h-3" />}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2.5 font-semibold">{it.partner_name}</td>
                                                <td className="px-3 py-2.5">
                                                    <div className="font-semibold text-white">{it.product_name}</div>
                                                    {it.specification && (
                                                        <div className="text-[11px] text-gray-400">{it.specification}</div>
                                                    )}
                                                </td>
                                                <td className="px-3 py-2.5 font-mono text-blue-300">{it.order_no}</td>
                                                <td className="px-3 py-2.5 text-center font-mono">
                                                    <span className={it.is_overdue ? 'text-red-400 font-bold' : 'text-gray-300'}>
                                                        {it.delivery_date || '-'}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-mono font-bold text-amber-300">
                                                    {(it.remaining_quantity || 0).toLocaleString()}
                                                </td>
                                                <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                                                    {checked ? (
                                                        <input
                                                            type="number"
                                                            min={1}
                                                            max={it.remaining_quantity || 999999}
                                                            value={sel.qty}
                                                            onChange={(e) => updateSelectedField(it.order_item_id, 'qty', e.target.value)}
                                                            className="w-full bg-gray-900 border border-sky-500/60 rounded px-2 py-1 text-right text-white font-mono"
                                                        />
                                                    ) : (
                                                        <span className="text-gray-600 block text-right">-</span>
                                                    )}
                                                </td>
                                                <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                                                    {checked ? (
                                                        <input
                                                            type="text"
                                                            value={sel.note}
                                                            onChange={(e) => updateSelectedField(it.order_item_id, 'note', e.target.value)}
                                                            placeholder="예: 오전 직납, 택배"
                                                            className="w-full bg-gray-900 border border-gray-700 rounded px-2 py-1 text-white"
                                                        />
                                                    ) : (
                                                        <span className="text-gray-600">-</span>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>

                    <div className="flex justify-end gap-2 pt-2 border-t border-gray-800">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-lg text-sm font-medium"
                        >
                            취소
                        </button>
                        <button
                            type="submit"
                            disabled={saving || selectedEntries.length === 0}
                            className="px-5 py-2 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-sm font-bold disabled:opacity-50"
                        >
                            {saving ? '등록 중...' : `${selectedEntries.length}건 납품계획 등록`}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default DeliveryScheduleModal;
