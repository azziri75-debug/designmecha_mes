import React, { useState, useEffect, useCallback, useRef } from 'react';
import api from '../lib/api';
import { Plus, Search, Calendar, AlertTriangle, CheckCircle, MoreHorizontal, Edit, Trash2 } from 'lucide-react';
import { cn } from '../lib/utils';
import { Card } from '../components/ui/card';
import DefectRegistrationModal from '../components/DefectRegistrationModal';
import DefectDetailModal from '../components/DefectDetailModal';
import ResizableTable from '../components/ResizableTable';
import LoadMoreFooter from '../components/LoadMoreFooter';

const DEFECTS_PAGE_SIZE = 50;

const QUALITY_COLS_OCCURRED = [
    { key: 'date',     label: '발생일시',   width: 150 },
    { key: 'order',    label: '수주번호',   width: 120 },
    { key: 'product',  label: '품목 / 공정', width: 200 },
    { key: 'reason',   label: '불량내용',   width: 200 },
    { key: 'qty',      label: '수량',      width: 80 },
    { key: 'amount',   label: '금액',      width: 120 },
    { key: 'actions',  label: '관리',      width: 100, noResize: true },
];
const QUALITY_COLS_RESOLVED = [
    { key: 'date',          label: '발생일시',   width: 150 },
    { key: 'order',         label: '수주번호',   width: 120 },
    { key: 'product',       label: '품목 / 공정', width: 200 },
    { key: 'reason',        label: '불량내용',   width: 200 },
    { key: 'qty',           label: '수량',      width: 80 },
    { key: 'amount',        label: '금액',      width: 120 },
    { key: 'resolved_date', label: '처리일시',   width: 150 },
    { key: 'actions',       label: '관리',      width: 100, noResize: true },
];

const QualityPage = () => {
    const [activeTab, setActiveTab] = useState('occurred'); // occurred, resolved
    const [defects, setDefects] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadingMoreDefects, setLoadingMoreDefects] = useState(false);
    const [hasMoreDefects, setHasMoreDefects] = useState(false);
    const defectsAbortRef = useRef(null);
    // Modals
    const [showRegModal, setShowRegModal] = useState(false);
    const [showDetailModal, setShowDetailModal] = useState(false);
    const [selectedDefect, setSelectedDefect] = useState(null);

    // Filters
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [selectedMajorGroupId, setSelectedMajorGroupId] = useState('');
    const [groups, setGroups] = useState([]);

    const fetchDefects = useCallback(async ({ append = false } = {}) => {
        if (defectsAbortRef.current) defectsAbortRef.current.abort();
        const controller = new AbortController();
        defectsAbortRef.current = controller;

        const skip = append ? defects.length : 0;
        if (append) setLoadingMoreDefects(true);
        else setLoading(true);
        try {
            const status = activeTab === 'occurred' ? 'OCCURRED' : 'RESOLVED';
            const params = { status, skip, limit: DEFECTS_PAGE_SIZE };
            if (startDate) params.start_date = startDate;
            if (endDate) params.end_date = endDate;
            if (selectedMajorGroupId) params.major_group_id = selectedMajorGroupId;

            const res = await api.get('/quality/defects/', { params, signal: controller.signal });
            const list = Array.isArray(res.data) ? res.data : [];
            setHasMoreDefects(list.length === DEFECTS_PAGE_SIZE);
            if (append) {
                setDefects(prev => {
                    const seen = new Set(prev.map(d => d.id));
                    return [...prev, ...list.filter(d => !seen.has(d.id))];
                });
            } else {
                setDefects(list);
            }
        } catch (error) {
            if (error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') return;
            console.error("Failed to fetch defects", error);
        } finally {
            if (append) setLoadingMoreDefects(false);
            else setLoading(false);
        }
    }, [activeTab, startDate, endDate, selectedMajorGroupId, defects.length]);

    useEffect(() => {
        fetchGroups();
        return () => {
            if (defectsAbortRef.current) defectsAbortRef.current.abort();
        };
    }, []);

    useEffect(() => {
        fetchDefects({ append: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, startDate, endDate, selectedMajorGroupId]);

    const fetchGroups = async () => {
        try {
            const res = await api.get('/product/groups/');
            setGroups(res.data || []);
        } catch (error) {
            console.error("Failed to fetch groups", error);
        }
    };

    const handleDelete = async (id) => {
        if (!window.confirm("정말로 삭제하시겠습니까?")) return;
        try {
            await api.delete(`/quality/defects/${id}`);
            alert("삭제되었습니다.");
            fetchDefects({ append: false });
        } catch (error) {
            console.error("Delete failed", error);
            alert("삭제 실패");
        }
    };

    return (
        <div className="space-y-6">
            {/* Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-700">
                <div className="flex gap-2">
                    <button
                        className={cn(
                            "px-4 py-2 text-sm font-semibold transition-colors relative whitespace-nowrap",
                            activeTab === 'occurred' ? "text-[var(--color-primary-text)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        )}
                        onClick={() => setActiveTab('occurred')}
                    >
                        불량발생현황
                        {activeTab === 'occurred' && (
                            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--color-primary-text)]" />
                        )}
                    </button>
                    <button
                        className={cn(
                            "px-4 py-2 text-sm font-semibold transition-colors relative whitespace-nowrap",
                            activeTab === 'resolved' ? "text-[var(--color-primary-text)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        )}
                        onClick={() => setActiveTab('resolved')}
                    >
                        처리된 불량내역
                        {activeTab === 'resolved' && (
                            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--color-primary-text)]" />
                        )}
                    </button>
                </div>
                <button
                    onClick={() => setShowRegModal(true)}
                    className="mb-1.5 flex items-center gap-2 px-4 py-2 bg-red-600 rounded-lg hover:bg-red-500 text-white font-medium text-sm"
                >
                    <Plus className="w-4 h-4" />
                    불량 발생 등록
                </button>
            </div>

            {/* Filters */}
            <Card className="p-4 flex flex-wrap gap-4 items-end bg-gray-800/50 border-gray-700">
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">사업부</label>
                    <select
                        className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm"
                        value={selectedMajorGroupId}
                        onChange={(e) => setSelectedMajorGroupId(e.target.value)}
                    >
                        <option value="">전체 사업부</option>
                        {groups.filter(g => g.type === 'MAJOR').map(g => (
                            <option key={g.id} value={g.id}>{g.name}</option>
                        ))}
                    </select>
                </div>
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">시작일</label>
                    <input
                        type="date"
                        className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm"
                        value={startDate}
                        onChange={(e) => setStartDate(e.target.value)}
                    />
                </div>
                <div className="space-y-1">
                    <label className="text-xs text-gray-400">종료일</label>
                    <input
                        type="date"
                        className="w-full bg-gray-700 border-gray-600 rounded text-white px-3 py-2 text-sm"
                        value={endDate}
                        onChange={(e) => setEndDate(e.target.value)}
                    />
                </div>
                <button
                    onClick={() => fetchDefects({ append: false })}
                    className="px-4 py-2 bg-gray-700 text-white rounded hover:bg-gray-600 text-sm flex items-center gap-2"
                >
                    <Search className="w-4 h-4" />
                    조회
                </button>
            </Card>

            {/* List */}
            <Card className="overflow-hidden">
                <div className="overflow-x-auto">
                    <ResizableTable
                        columns={activeTab === 'occurred' ? QUALITY_COLS_OCCURRED : QUALITY_COLS_RESOLVED}
                        className="w-full text-sm text-left text-gray-400"
                        theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                        thClassName="px-6 py-3"
                    >
                        {loading ? (
                                <tr><td colSpan="8" className="px-6 py-10 text-center">로딩 중...</td></tr>
                            ) : defects.length === 0 ? (
                                <tr><td colSpan="8" className="px-6 py-10 text-center">데이터가 없습니다.</td></tr>
                            ) : (
                                defects.map(defect => (
                                    <tr
                                        key={defect.id}
                                    className="hover:bg-gray-800/40 cursor-pointer transition-colors border-b border-gray-700 text-gray-300"
                                        onClick={() => {
                                            setSelectedDefect(defect);
                                            setShowDetailModal(true);
                                        }}
                                    >
                                        <td className="px-6 py-4">{new Date(defect.defect_date).toLocaleString()}</td>
                                        <td className="px-6 py-4 font-mono text-xs">{defect.order?.order_no}</td>
                                        <td className="px-6 py-4">
                                            <div className="text-white font-medium">{defect.plan_item?.product?.name}</div>
                                            <div className="text-xs text-gray-500">{defect.plan_item?.process_name}</div>
                                        </td>
                                        <td className="px-6 py-4 truncate max-w-[200px]">{defect.defect_reason}</td>
                                        <td className="px-6 py-4 text-right text-red-400 font-medium">{defect.quantity.toLocaleString()}</td>
                                        <td className="px-6 py-4 text-right">{defect.amount.toLocaleString()} 원</td>
                                        {activeTab === 'resolved' && (
                                            <td className="px-6 py-4 text-xs">
                                                {defect.resolution_date ? new Date(defect.resolution_date).toLocaleString() : '-'}
                                            </td>
                                        )}
                                        <td className="px-6 py-4" onClick={(e) => e.stopPropagation()}>
                                            <div className="flex gap-2">
                                                <button
                                                    onClick={() => {
                                                        setSelectedDefect(defect);
                                                        setShowDetailModal(true);
                                                    }}
                                                    className="p-1 text-blue-400 hover:bg-blue-900/20 rounded"
                                                    title="상세보기/수정"
                                                >
                                                    <Edit className="w-4 h-4" />
                                                </button>
                                                <button
                                                    onClick={() => handleDelete(defect.id)}
                                                    className="p-1 text-red-400 hover:bg-red-900/20 rounded"
                                                    title="삭제"
                                                >
                                                    <Trash2 className="w-4 h-4" />
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))
                        )}
                    </ResizableTable>
                    {!loading && (
                        <LoadMoreFooter
                            hasMore={hasMoreDefects}
                            loadingMore={loadingMoreDefects}
                            onLoadMore={() => fetchDefects({ append: true })}
                            loadedCount={defects.length}
                        />
                    )}
                </div>
            </Card>

            <DefectRegistrationModal
                isOpen={showRegModal}
                onClose={() => setShowRegModal(false)}
                onSuccess={() => {
                    setShowRegModal(false);
                    fetchDefects({ append: false });
                }}
            />

            <DefectDetailModal
                isOpen={showDetailModal}
                onClose={() => {
                    setShowDetailModal(false);
                    setSelectedDefect(null);
                }}
                defect={selectedDefect}
                onSuccess={() => {
                    setShowDetailModal(false);
                    setSelectedDefect(null);
                    fetchDefects({ append: false });
                }}
            />
        </div>
    );
};

export default QualityPage;
