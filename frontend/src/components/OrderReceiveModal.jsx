import React, { useState, useEffect } from 'react';
import { X, PackageCheck } from 'lucide-react';

/**
 * 자재구매 및 외주발주 공용 품목별 부분/전체 입고 모달
 */
const OrderReceiveModal = ({
    order,
    orderType = 'purchase', // 'purchase' | 'outsourcing'
    onClose,
    onSubmit,
    submitting = false,
}) => {
    const [actualDate, setActualDate] = useState(() => new Date().toISOString().split('T')[0]);
    const [qtyMap, setQtyMap] = useState({});

    useEffect(() => {
        if (!order) return;
        setActualDate(new Date().toISOString().split('T')[0]);
        const initial = {};
        (order.items || []).forEach((it) => {
            const total = Math.max(0, Number(it.quantity || 0));
            const received = Math.max(0, Number(it.received_quantity || 0));
            const remaining = Math.max(0, total - received);
            initial[it.id] = remaining;
        });
        setQtyMap(initial);
    }, [order]);

    if (!order) return null;

    const items = order.items || [];
    const showProcessCol = !(orderType === 'purchase' && order.purchase_type === 'CONSUMABLE');

    const fillAllRemaining = () => {
        const next = {};
        items.forEach((it) => {
            const total = Math.max(0, Number(it.quantity || 0));
            const received = Math.max(0, Number(it.received_quantity || 0));
            next[it.id] = Math.max(0, total - received);
        });
        setQtyMap(next);
    };

    const resetAllZero = () => {
        const next = {};
        items.forEach((it) => {
            next[it.id] = 0;
        });
        setQtyMap(next);
    };

    const handleQtyChange = (itemId, rawValue, remaining) => {
        const parsed = parseInt(rawValue, 10);
        const safe = Number.isNaN(parsed) ? 0 : Math.min(remaining, Math.max(0, parsed));
        setQtyMap((prev) => ({ ...prev, [itemId]: safe }));
    };

    let thisReceiveTotal = 0;
    let afterRemainingTotal = 0;
    items.forEach((it) => {
        const total = Math.max(0, Number(it.quantity || 0));
        const received = Math.max(0, Number(it.received_quantity || 0));
        const remaining = Math.max(0, total - received);
        const recInput = Math.min(remaining, Math.max(0, Number(qtyMap[it.id] ?? 0)));
        thisReceiveTotal += recInput;
        afterRemainingTotal += Math.max(0, remaining - recInput);
    });

    const handleConfirm = () => {
        if (thisReceiveTotal <= 0) return;
        const payloadItems = items.map((it) => ({
            item_id: it.id,
            receive_quantity: Number(qtyMap[it.id] ?? 0),
        }));
        onSubmit({
            actual_delivery_date: actualDate,
            items: payloadItems,
        });
    };

    return (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
                {/* Header */}
                <div className="p-5 border-b border-gray-800 flex items-center justify-between shrink-0">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-emerald-500/20 rounded-lg">
                            <PackageCheck className="w-5 h-5 text-emerald-400" />
                        </div>
                        <div>
                            <h3 className="text-lg font-black text-white">
                                {orderType === 'outsourcing' ? '외주 입고 처리 (전체 / 부분)' : '자재 입고 처리 (전체 / 부분)'}
                            </h3>
                            <p className="text-xs text-gray-400 mt-0.5">
                                발주번호: <span className="font-mono text-gray-200 font-semibold">{order.order_no}</span>
                                {' · '}
                                거래처: <span className="text-gray-200 font-semibold">{order.partner?.name || '-'}</span>
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1.5 text-gray-400 hover:text-white rounded-lg hover:bg-gray-800 transition-colors"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Top Controls */}
                <div className="px-5 py-3.5 bg-gray-800/40 border-b border-gray-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <div className="flex items-center gap-3">
                        <label className="text-xs text-gray-400 font-bold whitespace-nowrap">실제 입고일</label>
                        <input
                            type="date"
                            value={actualDate}
                            onChange={(e) => setActualDate(e.target.value)}
                            className="bg-gray-800 border border-gray-600 rounded-lg px-3 py-1.5 text-white text-sm focus:outline-none focus:border-blue-500"
                        />
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={fillAllRemaining}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600/20 text-blue-300 border border-blue-500/40 hover:bg-blue-600/30 transition-colors"
                        >
                            잔량 전체 채우기
                        </button>
                        <button
                            type="button"
                            onClick={resetAllZero}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-800 text-gray-300 border border-gray-600 hover:bg-gray-700 transition-colors"
                        >
                            전체 0으로 초기화
                        </button>
                    </div>
                </div>

                {/* Items Table */}
                <div className="p-5 overflow-y-auto flex-1">
                    <div className="rounded-xl border border-gray-800 overflow-hidden bg-gray-950/60">
                        <table className="w-full text-xs text-left text-gray-300">
                            <thead className="bg-gray-800/80 text-gray-400 font-semibold border-b border-gray-700">
                                <tr>
                                    {showProcessCol && <th className="px-3 py-2.5">공정명</th>}
                                    <th className="px-3 py-2.5">품목명</th>
                                    <th className="px-3 py-2.5">규격</th>
                                    <th className="px-3 py-2.5 text-right">발주수량</th>
                                    <th className="px-3 py-2.5 text-right">기입고</th>
                                    <th className="px-3 py-2.5 text-right text-amber-400">잔여수량</th>
                                    <th className="px-3 py-2.5 text-right text-emerald-400 w-36">이번 입고수량</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800">
                                {items.map((it) => {
                                    const total = Math.max(0, Number(it.quantity || 0));
                                    const received = Math.max(0, Number(it.received_quantity || 0));
                                    const remaining = Math.max(0, total - received);
                                    const unit = it.product?.unit || 'EA';
                                    const isDone = remaining === 0;
                                    const currentInput = Number(qtyMap[it.id] ?? 0);

                                    return (
                                        <tr key={it.id} className={isDone ? 'bg-gray-900/40 text-gray-500' : 'hover:bg-gray-800/30'}>
                                            {showProcessCol && (
                                                <td className="px-3 py-2.5 text-blue-300 font-medium">
                                                    {it.process_name || '-'}
                                                </td>
                                            )}
                                            <td className="px-3 py-2.5 font-bold text-white">
                                                {it.product?.name || '-'}
                                            </td>
                                            <td className="px-3 py-2.5 text-gray-400">
                                                {it.product?.specification || it.order_size || '-'}
                                            </td>
                                            <td className="px-3 py-2.5 text-right font-mono">
                                                {total.toLocaleString()} {unit}
                                            </td>
                                            <td className="px-3 py-2.5 text-right font-mono text-gray-400">
                                                {received.toLocaleString()} {unit}
                                            </td>
                                            <td className="px-3 py-2.5 text-right font-mono font-bold text-amber-400">
                                                {remaining.toLocaleString()} {unit}
                                            </td>
                                            <td className="px-3 py-2.5 text-right">
                                                {isDone ? (
                                                    <span className="inline-block px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-bold text-[11px]">
                                                        입고완료
                                                    </span>
                                                ) : (
                                                    <div className="flex items-center justify-end gap-1.5">
                                                        <input
                                                            type="number"
                                                            min={0}
                                                            max={remaining}
                                                            value={currentInput}
                                                            onChange={(e) => handleQtyChange(it.id, e.target.value, remaining)}
                                                            className="w-24 bg-gray-800 border border-emerald-500/50 rounded-lg px-2 py-1 text-right text-white font-bold font-mono focus:outline-none focus:border-emerald-400"
                                                        />
                                                        <span className="text-[11px] text-gray-500">{unit}</span>
                                                    </div>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                    <p className="text-[11px] text-gray-500 mt-2.5">
                        ※ 이번 입고수량을 입력하면 재고 및 연결된 생산공정에 반영되며, 잔여 수량이 남은 경우 &lsquo;부분 입고&rsquo; 상태로 발주 현황에 유지됩니다.
                    </p>
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-gray-800 bg-gray-900/95 flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <div className="text-xs flex items-center gap-2">
                        {thisReceiveTotal <= 0 ? (
                            <span className="text-amber-400 font-medium">입고할 수량을 1개 이상 입력해주세요.</span>
                        ) : afterRemainingTotal === 0 ? (
                            <span className="px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-bold">
                                전체 입고 완료 예정 (금회 {thisReceiveTotal.toLocaleString()}개)
                            </span>
                        ) : (
                            <span className="px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 font-bold">
                                부분 입고 예정 · 금회 {thisReceiveTotal.toLocaleString()}개 입고 / 잔여 {afterRemainingTotal.toLocaleString()}개 남음
                            </span>
                        )}
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 rounded-lg text-sm text-gray-400 border border-gray-600 hover:bg-gray-800"
                        >
                            취소
                        </button>
                        <button
                            type="button"
                            disabled={thisReceiveTotal <= 0 || submitting}
                            onClick={handleConfirm}
                            className="px-5 py-2 rounded-lg text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                        >
                            {submitting ? '처리 중...' : '입고 확인'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default OrderReceiveModal;
