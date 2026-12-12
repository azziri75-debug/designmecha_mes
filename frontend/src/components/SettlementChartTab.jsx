import React, { useState, useEffect, useCallback } from 'react';
import {
    PieChart, Pie, Cell, Tooltip, ResponsiveContainer, Legend
} from 'recharts';
import api from '../lib/api';

// ── 팔레트 ────────────────────────────────────────────────────────────────────
const COLORS = [
    '#60a5fa','#34d399','#fbbf24','#f87171','#a78bfa',
    '#fb923c','#38bdf8','#4ade80','#e879f9','#94a3b8'
];

const fmt = (n) => new Intl.NumberFormat('ko-KR').format(Math.round(n || 0));
const fmtShort = (n) => {
    if (n >= 1_0000_0000) return `${(n / 1_0000_0000).toFixed(1)}억`;
    if (n >= 1_0000)      return `${(n / 1_0000).toFixed(0)}만`;
    return fmt(n);
};

// ── Tooltip 커스텀 ─────────────────────────────────────────────────────────────
const CustomTooltip = ({ active, payload, unit }) => {
    if (!active || !payload || !payload.length) return null;
    const d = payload[0];
    return (
        <div style={{
            background: '#1e293b',
            border: '1px solid #475569',
            borderRadius: 8,
            padding: '8px 12px',
            fontSize: 12,
        }}>
            <p style={{ color: '#ffffff', fontWeight: 600, marginBottom: 2 }}>{d.name}</p>
            <p style={{ color: d.fill || '#60a5fa', fontWeight: 700 }}>
                {unit === '건' ? `${fmt(d.value)}건` : `${fmt(d.value)}원`}
            </p>
        </div>
    );
};

// ── 개별 파이 카드 ─────────────────────────────────────────────────────────────
const PieCard = ({ title, data, unit = '원', color }) => {
    const total = data.reduce((s, d) => s + d.value, 0);
    const isEmpty = total === 0;

    const RADIAN = Math.PI / 180;
    const renderLabel = ({ cx, cy, midAngle, innerRadius, outerRadius, percent }) => {
        if (percent < 0.05) return null;
        const r = innerRadius + (outerRadius - innerRadius) * 0.5;
        const x = cx + r * Math.cos(-midAngle * RADIAN);
        const y = cy + r * Math.sin(-midAngle * RADIAN);
        return (
            <text x={x} y={y} fill="white" textAnchor="middle" dominantBaseline="central" fontSize={12} fontWeight="bold">
                {`${(percent * 100).toFixed(0)}%`}
            </text>
        );
    };

    return (
        <div style={{
            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
            border: '1px solid #334155',
            borderRadius: 16,
            padding: '24px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            minHeight: 480,
        }}>
            {/* 제목 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ width: 4, height: 18, borderRadius: 2, background: color }} />
                <span style={{ color: '#e2e8f0', fontWeight: 700, fontSize: 15 }}>{title}</span>
                <span style={{ color: '#64748b', fontSize: 12, marginLeft: 'auto' }}>
                    총 {unit === '건' ? `${fmtShort(total)}건` : `${fmtShort(total)}원`}
                </span>
            </div>

            {isEmpty ? (
                <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: 13 }}>
                    데이터 없음
                </div>
            ) : (
                <>
                    {/* 파이 — 1.5배 크게 */}
                    <ResponsiveContainer width="100%" height={270}>
                        <PieChart>
                            <Pie
                                data={data}
                                cx="50%" cy="50%"
                                innerRadius={65} outerRadius={115}
                                paddingAngle={2}
                                dataKey="value"
                                labelLine={false}
                                label={renderLabel}
                            >
                                {data.map((_, i) => (
                                    <Cell key={i} fill={COLORS[i % COLORS.length]} />
                                ))}
                            </Pie>
                            <Tooltip content={<CustomTooltip unit={unit} />} />
                        </PieChart>
                    </ResponsiveContainer>

                    {/* 범례 */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                        {data.map((d, i) => {
                            const pct = total > 0 ? ((d.value / total) * 100).toFixed(1) : '0.0';
                            return (
                                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <div style={{ width: 10, height: 10, borderRadius: '50%', background: COLORS[i % COLORS.length], flexShrink: 0 }} />
                                    <span style={{ color: '#cbd5e1', fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                                    <span style={{ color: '#94a3b8', fontSize: 11, whiteSpace: 'nowrap' }}>{pct}%</span>
                                    <span style={{ color: COLORS[i % COLORS.length], fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap', minWidth: 60, textAlign: 'right' }}>
                                        {unit === '건' ? `${fmt(d.value)}건` : fmtShort(d.value)}
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                </>
            )}
        </div>
    );
};

// ── 순위 카드 ──────────────────────────────────────────────────────────────────
const RankCard = ({ title, data, color }) => {
    const max = data[0]?.value || 1;
    const total = data.reduce((s, d) => s + d.value, 0);

    return (
        <div style={{
            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
            border: '1px solid #334155',
            borderRadius: 16,
            padding: '20px 16px',
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
                <div style={{ width: 4, height: 18, borderRadius: 2, background: color }} />
                <span style={{ color: '#e2e8f0', fontWeight: 700, fontSize: 14 }}>{title}</span>
                <span style={{ color: '#64748b', fontSize: 12, marginLeft: 'auto' }}>
                    합계 {fmtShort(total)}원
                </span>
            </div>

            {data.length === 0 ? (
                <div style={{ color: '#475569', fontSize: 13, textAlign: 'center', padding: '24px 0' }}>데이터 없음</div>
            ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {data.map((d, i) => {
                        const pct = ((d.value / max) * 100).toFixed(0);
                        const share = total > 0 ? ((d.value / total) * 100).toFixed(1) : '0.0';
                        const rankColor = i === 0 ? '#fbbf24' : i === 1 ? '#94a3b8' : i === 2 ? '#fb923c' : '#475569';
                        return (
                            <div key={i}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                                    <span style={{ color: rankColor, fontWeight: 700, fontSize: 13, width: 22, textAlign: 'right' }}>
                                        {i + 1}
                                    </span>
                                    <span style={{ color: '#cbd5e1', fontSize: 13, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                                    <span style={{ color: '#94a3b8', fontSize: 11 }}>{share}%</span>
                                    <span style={{ color: color, fontWeight: 600, fontSize: 13, minWidth: 70, textAlign: 'right' }}>
                                        {fmtShort(d.value)}
                                    </span>
                                </div>
                                <div style={{ display: 'flex', gap: 4, paddingLeft: 30 }}>
                                    <div style={{
                                        height: 5, borderRadius: 3,
                                        width: `${pct}%`, background: color,
                                        opacity: 0.7, transition: 'width .5s ease',
                                        minWidth: 4
                                    }} />
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

// ── 메인 ──────────────────────────────────────────────────────────────────────
const SettlementChartTab = ({ year, month, exchangeRate }) => {
    const [data,  setData]  = useState(null);
    const [loading, setLoading] = useState(false);


    const fetchChart = useCallback(async () => {
        setLoading(true);
        try {
            const params = { exchange_rate: exchangeRate };
            if (year && year !== '전체') params.year  = year;
            if (month && month !== '전체') params.month = month;
            const res = await api.get('/settlement/chart-summary', { params });
            setData(res.data);
        } catch (e) {
            console.error(e);
        } finally {
            setLoading(false);
        }
    }, [year, month, exchangeRate]);

    useEffect(() => { fetchChart(); }, [fetchChart]);

    const pieCards = data ? [
        { title: '수주 (시스템)',       data: data.orders,     color: '#60a5fa' },
        { title: '매출 (시스템)',       data: data.sales,      color: '#34d399' },
        { title: '매입 (시스템)',       data: data.purchases,  color: '#fbbf24' },
        { title: '생산 비용 (시스템)',  data: data.production, color: '#a78bfa' },
        { title: '불량 금액',           data: data.defects,    color: '#f87171' },
        { title: '고객불만',            data: data.complaints, color: '#fb923c', unit: '건' },
    ] : [];

    const acc = data?.accounting;
    const accSalesDivData = acc?.has_data
        ? (acc.by_division || []).filter(d => (d.sales_amount || 0) > 0).map(d => ({ name: d.name, value: d.sales_amount }))
        : [];
    const accPurDivData = acc?.has_data
        ? (acc.by_division || []).filter(d => (d.purchase_total || 0) > 0).map(d => ({ name: d.name, value: d.purchase_total }))
        : [];
    const accExpenseData = acc?.has_data
        ? (acc.by_expense || []).filter(e => (e.amount || 0) > 0).map(e => ({ name: e.label, value: e.amount }))
        : [];
    const sysSalesTotal = (data?.sales || []).reduce((s, d) => s + (d.value || 0), 0);

    return (
        <div style={{ padding: '8px 0', display: 'flex', flexDirection: 'column', gap: 24 }}>
            {/* ── 로딩 인디케이터 ── */}
            {loading && (
                <div style={{ display: 'flex', justifyContent: 'center', py: 4 }}>
                    <span style={{ color: '#60a5fa', fontSize: 13 }} className="animate-pulse">데이터 분석 중...</span>
                </div>
            )}

            {/* ── 회계자료 기준 차트 분석 (별도 집계) ── */}
            {acc?.has_data && (
                <div style={{
                    background: 'rgba(120, 53, 15, 0.14)',
                    border: '1px solid rgba(217, 119, 6, 0.45)',
                    borderRadius: 16,
                    padding: 20,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 18,
                }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                            <span style={{
                                padding: '3px 10px',
                                borderRadius: 6,
                                fontSize: 12,
                                fontWeight: 700,
                                background: 'rgba(245, 158, 11, 0.2)',
                                color: '#fcd34d',
                                border: '1px solid rgba(245, 158, 11, 0.4)',
                            }}>
                                회계자료 기준 (별도 집계)
                            </span>
                            <span style={{ color: '#ffffff', fontWeight: 700, fontSize: 15 }}>
                                {year || '전체'}년 {month ? `${month}월` : '전체'} 사업부별 회계 손익 · 비용 분석
                            </span>
                            {acc.rnd_deducted_total > 0 && (
                                <span style={{
                                    padding: '2px 8px',
                                    borderRadius: 6,
                                    fontSize: 11,
                                    background: 'rgba(59, 130, 246, 0.15)',
                                    color: '#93c5fd',
                                    border: '1px solid rgba(59, 130, 246, 0.35)',
                                }}>
                                    베어링 회계 매출에서 연구소 시스템 매출 {fmt(acc.rnd_deducted_total)}원 자동 차감 분리
                                </span>
                            )}
                        </div>
                        <span style={{ color: '#9ca3af', fontSize: 12 }}>
                            기초정보 &gt; 회계자료 입력값 기준 (하단 시스템 집계와 분리 표시)
                        </span>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 12 }}>
                        <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10, padding: '12px 14px' }}>
                            <div style={{ color: '#94a3b8', fontSize: 11 }}>회계 매출액(A)</div>
                            <div style={{ color: '#fcd34d', fontSize: 17, fontWeight: 800, marginTop: 4 }}>{fmt(acc.total_sales)}원</div>
                        </div>
                        <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10, padding: '12px 14px' }}>
                            <div style={{ color: '#94a3b8', fontSize: 11 }}>회계 매입계(B)</div>
                            <div style={{ color: '#e2e8f0', fontSize: 17, fontWeight: 700, marginTop: 4 }}>{fmt(acc.total_purchase)}원</div>
                        </div>
                        <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10, padding: '12px 14px' }}>
                            <div style={{ color: '#94a3b8', fontSize: 11 }}>회계 손익(A-B)</div>
                            <div style={{ color: acc.profit >= 0 ? '#34d399' : '#f87171', fontSize: 17, fontWeight: 800, marginTop: 4 }}>
                                {fmt(acc.profit)}원
                            </div>
                        </div>
                        <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10, padding: '12px 14px' }}>
                            <div style={{ color: '#94a3b8', fontSize: 11 }}>원가율 / 손익률</div>
                            <div style={{ color: '#e2e8f0', fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                                {acc.cost_rate}% / <span style={{ color: acc.profit_rate >= 0 ? '#34d399' : '#f87171' }}>{acc.profit_rate}%</span>
                            </div>
                        </div>
                        <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10, padding: '12px 14px' }}>
                            <div style={{ color: '#94a3b8', fontSize: 11 }}>시스템 매출 대비 차이</div>
                            <div style={{ color: (acc.total_sales - sysSalesTotal) >= 0 ? '#60a5fa' : '#fbbf24', fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                                {(acc.total_sales - sysSalesTotal) > 0 ? '+' : ''}{fmt(acc.total_sales - sysSalesTotal)}원
                            </div>
                        </div>
                    </div>

                    <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
                        gap: 16,
                    }}>
                        <PieCard title="회계 매출 (사업부별)" data={accSalesDivData} unit="원" color="#fcd34d" />
                        <PieCard title="회계 매입 (사업부별)" data={accPurDivData} unit="원" color="#fb923c" />
                        <PieCard title="회계 매입 항목별" data={accExpenseData} unit="원" color="#38bdf8" />
                    </div>

                    {acc.by_division?.length > 0 && (
                        <div style={{ overflowX: 'auto', background: '#0f172a', border: '1px solid #1e293b', borderRadius: 10 }}>
                            <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse', color: '#e2e8f0' }}>
                                <thead>
                                    <tr style={{ borderBottom: '1px solid #334155', color: '#94a3b8', textAlign: 'left' }}>
                                        <th style={{ padding: '8px 12px' }}>사업부</th>
                                        <th style={{ padding: '8px 12px', textAlign: 'right' }}>매출(A)</th>
                                        <th style={{ padding: '8px 12px', textAlign: 'right' }}>매입(B)</th>
                                        <th style={{ padding: '8px 12px', textAlign: 'right' }}>손익(A-B)</th>
                                        <th style={{ padding: '8px 12px', textAlign: 'right' }}>원가율</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {acc.by_division.map(d => (
                                        <tr key={d.key} style={{ borderBottom: '1px solid #1e293b' }}>
                                            <td style={{ padding: '8px 12px', fontWeight: 600 }}>
                                                {d.name}
                                                {d.purchase_note && (
                                                    <span style={{
                                                        marginLeft: 6,
                                                        fontSize: 10,
                                                        padding: '1px 6px',
                                                        borderRadius: 4,
                                                        background: '#1e293b',
                                                        color: '#94a3b8',
                                                        border: '1px solid #334155',
                                                    }}>
                                                        {d.purchase_note}
                                                    </span>
                                                )}
                                            </td>
                                            <td style={{ padding: '8px 12px', textAlign: 'right', color: '#fcd34d' }}>{fmt(d.sales_amount)}원</td>
                                            {d.is_rnd_deducted ? (
                                                <td colSpan={3} style={{ padding: '8px 12px', textAlign: 'center', color: '#64748b' }}>
                                                    매입·손익은 베어링 사업부에 통합 집계
                                                </td>
                                            ) : (
                                                <>
                                                    <td style={{ padding: '8px 12px', textAlign: 'right' }}>{fmt(d.purchase_total)}원</td>
                                                    <td style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 700, color: d.profit >= 0 ? '#34d399' : '#f87171' }}>
                                                        {fmt(d.profit)}원
                                                    </td>
                                                    <td style={{ padding: '8px 12px', textAlign: 'right', color: '#94a3b8' }}>{d.cost_rate}%</td>
                                                </>
                                            )}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}

            {/* ── 파이 차트 그리드 (시스템 집계) ── */}
            <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))',
                gap: 20,
            }}>
                {pieCards.map(card => (
                    <PieCard
                        key={card.title}
                        title={card.title}
                        data={card.data}
                        unit={card.unit || '원'}
                        color={card.color}
                    />
                ))}
            </div>

            {/* ── 거래처 순위 ── */}
            {data && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                    <RankCard title="매출처 순위 Top10" data={data.sales_ranking}    color="#34d399" />
                    <RankCard title="매입처 순위 Top10" data={data.purchase_ranking} color="#fbbf24" />
                </div>
            )}
        </div>
    );
};

export default SettlementChartTab;
