import React, { useState, useEffect, useCallback, useMemo } from 'react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useSSE } from '../hooks/useSSE';
import { getCached, setCached, invalidateCache, LIST_TTL_MS } from '../lib/mobileCache';

const MOBILE_LAYER_STORAGE_KEY = 'mes_mobile_calendar_layers_v1';

const LAYERS = [
  { key: 'EVENT', label: '일반일정', color: '#3b82f6' },
  { key: 'LEAVE', label: '휴가·근태', color: '#ef4444' },
  { key: 'DUTY', label: '공용당번', color: '#10b981' },
  { key: 'DELIVERY_PLAN', label: '납품계획', color: '#0ea5e9' },
  { key: 'INBOUND', label: '입고예정', color: '#f59e0b' },
  { key: 'PRODUCTION_DUE', label: '생산완료', color: '#8b5cf6' },
];

const DEFAULT_LAYER_STATE = {
  EVENT: true,
  LEAVE: true,
  DUTY: true,
  DELIVERY_PLAN: true,
  INBOUND: true,
  PRODUCTION_DUE: true,
};

const RECURRENCE_LABELS = {
  NONE: '반복 없음',
  WEEKLY: '매주 반복',
  MONTHLY: '매월 반복',
  YEARLY: '매년 반복',
};

const NOTIFY_MODE_LABELS = {
  NONE: '알림 없음',
  ON_DAY: '당일만 알림',
  DAILY_UNTIL: '등록일~당일 매일',
};

const DAYS = ['일', '월', '화', '수', '목', '금', '토'];

const getLocalTodayIso = () => {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

function buildCalendar(year, month) {
  const firstDay = new Date(year, month - 1, 1).getDay(); // 0=Sun
  const lastDate = new Date(year, month, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= lastDate; d++) {
    const mm = String(month).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    cells.push(`${year}-${mm}-${dd}`);
  }
  return cells;
}

const getChipShortLabel = (item) => {
  if (item.layer === 'EVENT') return item.raw_title || item.title;
  if (item.layer === 'LEAVE' || item.layer === 'DUTY') {
    return item.meta?.staff_name || item.title;
  }
  return item.meta?.partner_name || item.sub_label || item.title;
};

const getLayerIcon = (item) => {
  switch (item.layer) {
    case 'EVENT':
      return item.sub_type === 'BUSINESS_TRIP' ? '✈️'
        : item.sub_type === 'TRAINING' ? '🎓'
        : item.sub_type === 'VISITOR' ? '🤝'
        : '📌';
    case 'LEAVE':
      return item.sub_type === 'SICK' ? '🏥'
        : String(item.sub_label || '').includes('조퇴') || String(item.sub_label || '').includes('외출') ? '🏃'
        : String(item.sub_label || '').includes('야근') ? '🌙'
        : '🏖️';
    case 'DUTY':
      return '🧹';
    case 'DELIVERY_PLAN':
      return '🚚';
    case 'INBOUND':
      return '📦';
    case 'PRODUCTION_DUE':
      return '🏭';
    default:
      return '📅';
  }
};

const MobileTeamCalendar = () => {
  const { user } = useAuth();
  const today = new Date();
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  const [items, setItems] = useState([]);
  const [holidaysMap, setHolidaysMap] = useState({});
  const [loading, setLoading] = useState(false);
  const [selectedDate, setSelectedDate] = useState(null);

  const [activeLayers, setActiveLayers] = useState(() => {
    try {
      const raw = localStorage.getItem(MOBILE_LAYER_STORAGE_KEY);
      if (raw) return { ...DEFAULT_LAYER_STATE, ...JSON.parse(raw) };
    } catch {
      // ignore
    }
    return DEFAULT_LAYER_STATE;
  });

  const userScope = user?.id ?? 'anon';

  const fetchMonth = useCallback(async (y, m, { force = false } = {}) => {
    const cacheKey = `calendar:month:${userScope}:${y}:${m}`;
    const cached = getCached(cacheKey, LIST_TTL_MS);
    if (cached?.data) {
      setItems(cached.data.items || []);
      setHolidaysMap(cached.data.holidays || {});
      if (cached.fresh && !force) return;
    } else {
      setLoading(true);
    }

    try {
      const res = await api.get('/calendar/month', { params: { year: y, month: m } });
      const data = res.data || {};
      const nextItems = Array.isArray(data.items) ? data.items : [];
      const nextHolidays = data.holidays || {};
      setCached(cacheKey, { items: nextItems, holidays: nextHolidays });
      setItems(nextItems);
      setHolidaysMap(nextHolidays);
    } catch (e) {
      console.error('Mobile shared calendar fetch error:', e);
    } finally {
      setLoading(false);
    }
  }, [userScope]);

  useEffect(() => {
    fetchMonth(year, month);
  }, [year, month, fetchMonth]);

  useSSE((eventName) => {
    if (eventName === 'calendar_updated' || eventName === 'approval_updated' || eventName === 'production_updated') {
      invalidateCache('calendar:month:');
      fetchMonth(year, month, { force: true });
    }
  });

  const toggleLayer = (key) => {
    setActiveLayers((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(MOBILE_LAYER_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const prevMonth = () => {
    if (month === 1) {
      setYear((y) => y - 1);
      setMonth(12);
    } else {
      setMonth((m) => m - 1);
    }
    setSelectedDate(null);
  };

  const nextMonth = () => {
    if (month === 12) {
      setYear((y) => y + 1);
      setMonth(1);
    } else {
      setMonth((m) => m + 1);
    }
    setSelectedDate(null);
  };

  const goToday = () => {
    const now = new Date();
    setYear(now.getFullYear());
    setMonth(now.getMonth() + 1);
    setSelectedDate(getLocalTodayIso());
  };

  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;

  const layerCounts = useMemo(() => {
    const counts = {
      EVENT: 0,
      LEAVE: 0,
      DUTY: 0,
      DELIVERY_PLAN: 0,
      INBOUND: 0,
      PRODUCTION_DUE: 0,
    };
    items.forEach((it) => {
      if (it.date?.startsWith(monthPrefix) && counts[it.layer] !== undefined) {
        counts[it.layer] += 1;
      }
    });
    return counts;
  }, [items, monthPrefix]);

  const filteredItems = useMemo(
    () => items.filter((it) => activeLayers[it.layer] !== false),
    [items, activeLayers]
  );

  const eventMap = useMemo(() => {
    const map = {};
    filteredItems.forEach((it) => {
      if (!map[it.date]) map[it.date] = [];
      map[it.date].push(it);
    });
    return map;
  }, [filteredItems]);

  const cells = useMemo(() => buildCalendar(year, month), [year, month]);
  const todayStr = getLocalTodayIso();
  const selectedEvents = selectedDate ? (eventMap[selectedDate] || []) : [];

  return (
    <div style={{ background: '#f5f5f7', minHeight: '100vh', width: '100%', maxWidth: '100%', boxSizing: 'border-box', overflowX: 'hidden', fontFamily: 'inherit', paddingBottom: 24 }}>
      {/* ── 헤더: 월 네비게이션 + 레이어 필터 (Apple Light 통일) ─── */}
      <div
        style={{
          background: '#ffffff',
          color: '#1d1d1f',
          padding: '14px 16px 12px',
          borderBottom: '1px solid #e0e0e0',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <button
            type="button"
            onClick={prevMonth}
            style={{
              background: '#f5f5f7',
              border: '1px solid #e0e0e0',
              borderRadius: 10,
              color: '#1d1d1f',
              width: 36,
              height: 36,
              fontSize: 18,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            ‹
          </button>

          <div style={{ textAlign: 'center', minWidth: 0, flex: 1, padding: '0 6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 8 }}>
              <span style={{ fontSize: 19, fontWeight: 600, letterSpacing: '-0.3px', color: '#1d1d1f' }}>
                {year}년 {month}월
              </span>
              <button
                type="button"
                onClick={goToday}
                style={{
                  background: 'rgba(0,102,204,0.08)',
                  border: '1px solid rgba(0,102,204,0.28)',
                  borderRadius: 999,
                  color: '#0066cc',
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '2px 9px',
                  cursor: 'pointer',
                }}
              >
                오늘
              </button>
            </div>
            <div style={{ fontSize: 11, color: '#7a7a7a', marginTop: 2 }}>
              공유 일정 · 근태 · 당번 · 납품 · 입고 · 생산 (조회 전용)
            </div>
          </div>

          <button
            type="button"
            onClick={nextMonth}
            style={{
              background: '#f5f5f7',
              border: '1px solid #e0e0e0',
              borderRadius: 10,
              color: '#1d1d1f',
              width: 36,
              height: 36,
              fontSize: 18,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            ›
          </button>
        </div>

        {/* 레이어 필터 토글 칩 */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {LAYERS.map((layer) => {
            const on = activeLayers[layer.key] !== false;
            return (
              <button
                key={layer.key}
                type="button"
                onClick={() => toggleLayer(layer.key)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '4px 9px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: on ? `1px solid ${layer.color}66` : '1px solid #e0e0e0',
                  background: on ? `${layer.color}14` : '#f5f5f7',
                  color: on ? '#1d1d1f' : '#7a7a7a',
                  transition: 'all 0.15s',
                }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: on ? layer.color : '#aeaeb2',
                    flexShrink: 0,
                  }}
                />
                <span>{layer.label}</span>
                <span style={{ fontSize: 10, color: on ? '#333333' : '#7a7a7a' }}>{layerCounts[layer.key] ?? 0}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── 캘린더 그리드 ───────────────────────────────────── */}
      <div style={{ padding: '10px 6px 0', width: '100%', boxSizing: 'border-box', overflowX: 'hidden' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', width: '100%', boxSizing: 'border-box', marginBottom: 4 }}>
          {DAYS.map((d, i) => (
            <div
              key={d}
              style={{
                textAlign: 'center',
                fontSize: 11,
                fontWeight: 700,
                padding: '4px 0',
                color: i === 0 ? '#ef4444' : i === 6 ? '#3b82f6' : '#64748b',
              }}
            >
              {d}
            </div>
          ))}
        </div>

        {loading ? (
          <div style={{ textAlign: 'center', padding: '40px 0', color: '#94a3b8', fontSize: 14 }}>
            불러오는 중...
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 2, width: '100%', boxSizing: 'border-box' }}>
            {cells.map((dateStr, idx) => {
              if (!dateStr) return <div key={`empty-${idx}`} style={{ minWidth: 0 }} />;

              const dayNum = parseInt(dateStr.slice(8), 10);
              const dayOfWeek = new Date(`${dateStr}T00:00:00`).getDay();
              const isToday = dateStr === todayStr;
              const isSelected = dateStr === selectedDate;
              const dayEvents = eventMap[dateStr] || [];
              const holidayName = holidaysMap[dateStr];
              const hasEvents = dayEvents.length > 0 || !!holidayName;

              return (
                <div
                  key={dateStr}
                  data-haptic="light"
                  onClick={() => setSelectedDate(isSelected ? null : dateStr)}
                  style={{
                    minWidth: 0,
                    minHeight: 58,
                    overflow: 'hidden',
                    boxSizing: 'border-box',
                    borderRadius: 8,
                    padding: '4px 2px',
                    cursor: 'pointer',
                    background: isSelected
                      ? 'rgba(0,102,204,0.10)'
                      : isToday
                        ? '#eef6ff'
                        : holidayName
                          ? '#fff0f0'
                          : '#fff',
                    border: isSelected
                      ? '2px solid #0066cc'
                      : isToday
                        ? '1.5px solid #93c5fd'
                        : '1px solid #e0e0e0',
                    transition: 'all 0.15s',
                  }}
                >
                  <div
                    style={{
                      textAlign: 'center',
                      fontSize: 12,
                      fontWeight: isToday || isSelected ? 600 : 400,
                      color: isSelected
                        ? '#0066cc'
                        : isToday
                          ? '#0066cc'
                          : holidayName || dayOfWeek === 0
                            ? '#d70015'
                            : dayOfWeek === 6
                              ? '#0066cc'
                              : '#1d1d1f',
                      marginBottom: 1,
                    }}
                  >
                    {dayNum}
                  </div>
                  {holidayName && (
                    <div
                      style={{
                        fontSize: 8,
                        color: '#d70015',
                        fontWeight: 600,
                        textAlign: 'center',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        marginBottom: 1,
                      }}
                    >
                      {holidayName}
                    </div>
                  )}

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '0 1px', minWidth: 0, overflow: 'hidden' }}>
                    {dayEvents.slice(0, 2).map((ev) => {
                      const c = ev.color || '#3b82f6';
                      return (
                        <div
                          key={ev.uid}
                          style={{
                            background: isSelected ? 'rgba(255,255,255,0.16)' : `${c}20`,
                            borderRadius: 3,
                            padding: '1px 3px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 2,
                            minWidth: 0,
                            width: '100%',
                            boxSizing: 'border-box',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: 4,
                              height: 4,
                              borderRadius: '50%',
                              background: ev.is_overdue ? '#ef4444' : (isSelected ? '#fff' : c),
                              flexShrink: 0,
                            }}
                          />
                          <span
                            style={{
                              fontSize: 9,
                              fontWeight: 600,
                              display: 'block',
                              flex: 1,
                              minWidth: 0,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              color: isSelected ? '#e2e8f0' : c,
                            }}
                          >
                            {getChipShortLabel(ev)}
                          </span>
                        </div>
                      );
                    })}
                    {dayEvents.length > 2 && (
                      <div
                        style={{
                          fontSize: 9,
                          color: isSelected ? 'rgba(255,255,255,0.75)' : '#64748b',
                          textAlign: 'center',
                          fontWeight: 700,
                        }}
                      >
                        +{dayEvents.length - 2}건
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── 선택 날짜 상세 패널 (조회 전용) ─────────────────── */}
      {selectedDate && (selectedEvents.length > 0 || holidaysMap[selectedDate]) && (
        <div
          style={{
            margin: '14px 10px 0',
            borderRadius: 14,
            overflow: 'hidden',
            boxShadow: '0 4px 20px rgba(0,0,0,0.08)',
            border: '1px solid #e2e8f0',
          }}
        >
          <div
            style={{
              background: '#ffffff',
              color: '#1d1d1f',
              borderBottom: '1px solid #e0e0e0',
              padding: '11px 14px',
              fontSize: 13,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span>
              {(() => {
                const d = new Date(`${selectedDate}T00:00:00`);
                return `${d.getMonth() + 1}월 ${d.getDate()}일 (${DAYS[d.getDay()]})`;
              })()}
              {holidaysMap[selectedDate] && (
                <span style={{ marginLeft: 8, fontSize: 11, color: '#d70015' }}>
                  ({holidaysMap[selectedDate]})
                </span>
              )}
            </span>
            <span
              style={{
                background: 'rgba(0,102,204,0.08)',
                color: '#0066cc',
                borderRadius: 20,
                padding: '2px 10px',
                fontSize: 11,
                fontWeight: 600,
              }}
            >
              {selectedEvents.length}건
            </span>
          </div>

          <div style={{ background: '#fff' }}>
            {selectedEvents.map((ev, i) => {
              const c = ev.color || '#3b82f6';
              const meta = ev.meta || {};
              return (
                <div
                  key={ev.uid}
                  style={{
                    padding: '12px 14px',
                    borderBottom: i < selectedEvents.length - 1 ? '1px solid #f1f5f9' : 'none',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 10,
                        background: `${c}1f`,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 16,
                        flexShrink: 0,
                      }}
                    >
                      {getLayerIcon(ev)}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          style={{
                            background: `${c}20`,
                            color: c,
                            borderRadius: 6,
                            padding: '1px 7px',
                            fontSize: 10,
                            fontWeight: 800,
                          }}
                        >
                          {ev.sub_label}
                        </span>
                        {ev.is_overdue && (
                          <span
                            style={{
                              background: '#fee2e2',
                              color: '#dc2626',
                              borderRadius: 6,
                              padding: '1px 6px',
                              fontSize: 10,
                              fontWeight: 800,
                            }}
                          >
                            지연
                          </span>
                        )}
                      </div>

                      <div
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: '#0f172a',
                          marginTop: 4,
                          wordBreak: 'break-word',
                        }}
                      >
                        {ev.layer === 'EVENT' ? (ev.raw_title || ev.title) : ev.title}
                      </div>

                      {/* 레이어별 세부 정보 */}
                      {ev.layer === 'EVENT' && (
                        <div style={{ marginTop: 4, fontSize: 11, color: '#475569', display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <div>
                            시간: {meta.is_all_day || !meta.start_time ? '종일' : `${meta.start_time}~${meta.end_time || ''}`}
                            {meta.recurrence_type && meta.recurrence_type !== 'NONE'
                              ? ` · ${RECURRENCE_LABELS[meta.recurrence_type] || ''}`
                              : ''}
                          </div>
                          {meta.location && <div>장소: {meta.location}</div>}
                          {(meta.participant_names || []).length > 0 && (
                            <div>참여: {meta.participant_names.join(', ')}</div>
                          )}
                          {meta.notify_mode && meta.notify_mode !== 'NONE' && (
                            <div style={{ color: '#b45309' }}>
                              알림: {NOTIFY_MODE_LABELS[meta.notify_mode] || meta.notify_mode} ({meta.notify_time || '08:30'})
                            </div>
                          )}
                          {meta.description && (
                            <div
                              style={{
                                marginTop: 4,
                                background: '#f8fafc',
                                padding: '6px 8px',
                                borderRadius: 6,
                                whiteSpace: 'pre-wrap',
                                color: '#334155',
                              }}
                            >
                              {meta.description}
                            </div>
                          )}
                        </div>
                      )}

                      {ev.layer === 'LEAVE' && (meta.content || ev.subtitle) && (
                        <div style={{ marginTop: 3, fontSize: 11, color: '#64748b' }}>
                          {meta.content || ev.subtitle}
                        </div>
                      )}

                      {ev.layer === 'DUTY' && (
                        <div style={{ marginTop: 3, fontSize: 11, color: '#64748b' }}>
                          상태: {meta.status === 'DONE' ? '완료' : '배정됨'}
                          {meta.note ? ` · ${meta.note}` : ''}
                        </div>
                      )}

                      {ev.layer === 'DELIVERY_PLAN' && (
                        <div style={{ marginTop: 4, fontSize: 11, color: '#475569' }}>
                          <div>
                            수주: {meta.order_no || '-'} · 납기: {meta.due_date || '-'}
                          </div>
                          <div>
                            계획수량: {(meta.planned_quantity || 0).toLocaleString()} EA · 미납잔량:{' '}
                            {meta.is_completed ? '납품완료' : `${(meta.remaining_quantity || 0).toLocaleString()} EA`}
                          </div>
                          {meta.note && <div style={{ color: '#64748b' }}>비고: {meta.note}</div>}
                        </div>
                      )}

                      {ev.layer === 'INBOUND' && (
                        <div style={{ marginTop: 4, fontSize: 11, color: '#475569' }}>
                          <div>발주번호: {meta.order_no || '-'} · 상태: {meta.status || '-'}</div>
                          {(meta.items || []).slice(0, 3).map((it, idx) => (
                            <div key={idx} style={{ color: '#64748b' }}>
                              • {it.product_name}
                              {it.specification ? ` (${it.specification})` : ''} — {(it.received_quantity || 0).toLocaleString()}/{(it.quantity || 0).toLocaleString()}
                            </div>
                          ))}
                        </div>
                      )}

                      {ev.layer === 'PRODUCTION_DUE' && (
                        <div style={{ marginTop: 4, fontSize: 11, color: '#475569' }}>
                          <div>
                            {meta.ref_no || '-'} · 공정 진행: {meta.completed_steps || 0}/{meta.total_steps || 0} ({meta.progress_pct || 0}%)
                          </div>
                          <div>상태: {meta.status || '-'}</div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {selectedDate && selectedEvents.length === 0 && !holidaysMap[selectedDate] && (
        <div
          style={{
            margin: '14px 10px 0',
            background: '#fff',
            borderRadius: 14,
            padding: '20px',
            textAlign: 'center',
            color: '#94a3b8',
            fontSize: 13,
            border: '1px solid #f1f5f9',
          }}
        >
          이 날에는 표시할 일정이 없습니다
        </div>
      )}

      {/* ── 이번 달 레이어별 요약 ───────────────────────────── */}
      {!loading && items.length > 0 && (
        <div style={{ margin: '14px 10px 20px' }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#64748b', marginBottom: 8, paddingLeft: 2 }}>
            {year}년 {month}월 일정 요약
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            {LAYERS.map((layer) => (
              <div
                key={layer.key}
                data-haptic="light"
                onClick={() => toggleLayer(layer.key)}
                style={{
                  background: `${layer.color}18`,
                  border: activeLayers[layer.key] !== false ? `1px solid ${layer.color}44` : '1px solid #e2e8f0',
                  borderRadius: 10,
                  padding: '9px 10px',
                  minWidth: 0,
                  boxSizing: 'border-box',
                  opacity: activeLayers[layer.key] !== false ? 1 : 0.45,
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontSize: 10, color: layer.color, fontWeight: 700 }}>{layer.label}</div>
                <div style={{ fontSize: 19, fontWeight: 800, color: '#0f172a', marginTop: 2 }}>
                  {layerCounts[layer.key] ?? 0}
                  <span style={{ fontSize: 10, fontWeight: 600, color: '#64748b', marginLeft: 2 }}>건</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!loading && items.length === 0 && (
        <div style={{ margin: '30px 10px', textAlign: 'center', color: '#94a3b8' }}>
          <div style={{ fontSize: 32, marginBottom: 8 }}>📅</div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>이번 달 등록된 일정이 없습니다</div>
        </div>
      )}
    </div>
  );
};

export default MobileTeamCalendar;
