import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import {
    Box,
    Typography,
    Paper,
    List,
    ListItemText,
    ListItemButton,
    Divider,
    TextField,
    Button,
    IconButton,
    Card,
    CardContent,
    Stack,
    CircularProgress,
    Chip,
    InputAdornment,
    FormControl,
    InputLabel,
    Select,
    MenuItem,
    Radio,
    RadioGroup,
    FormControlLabel,
    Dialog,
    DialogTitle,
    DialogContent,
    DialogContentText,
    DialogActions,
    AppBar,
    Toolbar,
    Accordion,
    AccordionSummary,
    AccordionDetails,
    Avatar,
    Alert,
    Badge,
    Checkbox
} from '@mui/material';
import { getProductNameStr } from '../lib/productionUtils';
import {
    normalizeTimeHHMM,
    generateHalfHourOptions,
    timeToMinutes,
    validateEarlyLeaveTimes,
    validateOvertimeTimes,
} from '../lib/approvalTimeUtils';
import {
    BarChart as BarChartIcon,
    PhotoCamera as PhotoCameraIcon,
    Save as SaveIcon,
    Delete as DeleteIcon,
    ArrowBack as ArrowBackIcon,
    Search as SearchIcon,
    ExpandMore as ExpandMoreIcon,
    ChevronRight as ChevronRightIcon,
    Description as DescriptionIcon,
    Add as AddIcon,
    Close as CloseIcon,
    CheckCircle as CheckCircleIcon,
    DeleteOutline as DeleteOutlineIcon,
    Edit as EditIcon,
    BuildCircle as WorkOrderIcon,
    Refresh as RefreshIcon,
} from '@mui/icons-material';
import { useAuth } from '../contexts/AuthContext';
import { useApprovalBadge } from '../contexts/ApprovalBadgeContext';
import { useWorkOrderBadge } from '../contexts/WorkOrderBadgeContext';
import { useSSE } from '../hooks/useSSE';
import useOverlayBack, { markProgrammaticPop, shouldReplaceExitGuard } from '../hooks/useOverlayBack';
import api from '../lib/api';
import { safeParseJSON } from '../lib/utils';
import { getCached, setCached, invalidateCache, MASTER_TTL_MS, LIST_TTL_MS } from '../lib/mobileCache';

const PLANS_PAGE_SIZE = 30;
const APPROVALS_PAGE_SIZE = 30;

const getThreeMonthsAgoStr = () => {
    const d = new Date();
    d.setMonth(d.getMonth() - 3);
    const offset = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - offset).toISOString().split('T')[0];
};

const getDefaultGroupIdFromGroups = (groups) => {
    const majors = (groups || []).filter(g => g.type === 'MAJOR');
    const knife = majors.find(g => g.name.includes('나이프'));
    return knife ? knife.id : '';
};

const MobileWorkLogPage = () => {
    const { user, logout } = useAuth();
    const { waitingCount } = useApprovalBadge();
    const { setCount: setWorkOrderCount, refresh: refreshWorkOrderBadge } = useWorkOrderBadge();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();

    // Tab and selection state driven by URL to support "Back" button
    const tabFromUrl = parseInt(searchParams.get('tab') || '0', 10);
    const tab = isNaN(tabFromUrl) ? 0 : Math.min(3, Math.max(0, tabFromUrl));
    
    // Selection States
    const selectedPlanId = searchParams.get('planId');
    const selectedItemId = searchParams.get('itemId');
    const stepInUrl = searchParams.get('step');
    const createDocInUrl = searchParams.get('create') === 'true';
    const selectedDocIdInUrl = searchParams.get('docId');

    const setTab = (newTab) => {
        const params = new URLSearchParams(searchParams);
        params.set('tab', newTab);
        setSearchParams(params, { replace: true });
    };

    const [loading, setLoading] = useState(false);

    // Data lists (캐시 히트 시 즉시 초기 상태로 반영)
    const initialGroupsCache = useMemo(() => getCached('master:groups', MASTER_TTL_MS), []);
    const [allPlans, setAllPlans] = useState([]);
    const [hasMorePlans, setHasMorePlans] = useState(false);
    const [loadingMorePlans, setLoadingMorePlans] = useState(false);
    const [showAllPeriod, setShowAllPeriod] = useState(false);
    const [selectedPlanDetail, setSelectedPlanDetail] = useState(null);
    const [loadingPlanDetail, setLoadingPlanDetail] = useState(false);
    const [myPerformance, setMyPerformance] = useState([]);
    const [staffList, setStaffList] = useState(() => getCached('master:staff', MASTER_TTL_MS)?.data || []);
    const [searchQuery, setSearchQuery] = useState('');
    const [debouncedSearch, setDebouncedSearch] = useState('');
    const [statusFilter, setStatusFilter] = useState('IN_PROGRESS'); // 기본: 생산중
    const [allProductGroups, setAllProductGroups] = useState(() => initialGroupsCache?.data || []);
    const [selectedGroupId, setSelectedGroupId] = useState(() =>
        initialGroupsCache?.data ? getDefaultGroupIdFromGroups(initialGroupsCache.data) : null
    ); // null = 로딩 전

    // Performance Filters
    const now = new Date();
    const [perfYear, setPerfYear] = useState(now.getFullYear());
    const [perfMonth, setPerfMonth] = useState(now.getMonth() + 1);
    const [selectedWorker, setSelectedWorker] = useState(user?.user_type === 'ADMIN' ? 'ALL' : (user?.id || ''));
    const [perfVisibleCount, setPerfVisibleCount] = useState(20);

    const [comment, setComment] = useState('');
    const [editingDocId, setEditingDocId] = useState(null);
    const [originalAuthor, setOriginalAuthor] = useState(null);

    const [selectedItems, setSelectedItems] = useState([]); // Array of process items
    const [itemRecords, setItemRecords] = useState({}); // { [itemId]: { good: '', bad: '0' } }
    const [showForm, setShowForm] = useState(false); // Step 3 flag
    const [bulkGoodQty, setBulkGoodQty] = useState('');
    const [bulkBadQty, setBulkBadQty] = useState('0');
    const [note, setNote] = useState('');
    const [workDate, setWorkDate] = useState(new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\. /g, '-').replace('.', ''));
    const [itemPhotos, setItemPhotos] = useState({});  // { [itemId]: File[] }

    // Conflict Dialog
    const [conflictOpen, setConflictOpen] = useState(false);
    const [expandedLogId, setExpandedLogId] = useState(null);

    // Approval States
    const [approvalDocs, setApprovalDocs] = useState([]);
    const [hasMoreApprovals, setHasMoreApprovals] = useState(false);
    const [loadingMoreApprovals, setLoadingMoreApprovals] = useState(false);
    const [viewMode, setViewMode] = useState('ALL'); // Filters: ALL, MY_DRAFTS, MY_APPROVALS
    const [showCreateModal, setShowCreateModal] = useState(false);
    const [showDetailModal, setShowDetailModal] = useState(false);
    const [selectedDocType, setSelectedDocType] = useState('LEAVE_REQUEST');
    const [docFormData, setDocFormData] = useState({});
    const [selectedDoc, setSelectedDoc] = useState(null);
    const [loadingDocDetail, setLoadingDocDetail] = useState(false);
    const [mobileApprovalLines, setMobileApprovalLines] = useState([]);
    const [mobileLinesLoading, setMobileLinesLoading] = useState(false);
    const [mobileLinesError, setMobileLinesError] = useState(null);

    const fetchMobileApprovalLines = useCallback(async (type, retries = 1) => {
        if (!type) return [];
        setMobileLinesLoading(true);
        setMobileLinesError(null);
        const deptId = user?.department_id;
        const url = deptId ? `/approval/lines?doc_type=${type}&department_id=${deptId}` : `/approval/lines?doc_type=${type}`;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const res = await api.get(url);
                const lines = Array.isArray(res.data) ? res.data : [];
                setMobileApprovalLines(lines);
                setMobileLinesLoading(false);
                return lines;
            } catch (err) {
                console.error(`Failed to fetch mobile approval lines (attempt ${attempt + 1})`, err);
                if (attempt < retries) {
                    await new Promise(resolve => setTimeout(resolve, 600));
                }
            }
        }
        setMobileApprovalLines([]);
        setMobileLinesError('결재선 정보를 불러오지 못했습니다. 잠시 후 다시 조회해 주세요.');
        setMobileLinesLoading(false);
        return [];
    }, [user?.department_id]);

    useEffect(() => {
        if (showCreateModal && !editingDocId && selectedDocType) {
            fetchMobileApprovalLines(selectedDocType);
        }
    }, [showCreateModal, editingDocId, selectedDocType, fetchMobileApprovalLines]);

    // 회사 근무 시간 (기안 모달 오픈 시 지연 로드 + 캐시)
    const [workStartTime, setWorkStartTime] = useState(() => {
        const c = getCached('master:company', MASTER_TTL_MS)?.data;
        return normalizeTimeHHMM(c?.work_start_time) || '08:30';
    });
    const [workEndTime, setWorkEndTime] = useState(() => {
        const c = getCached('master:company', MASTER_TTL_MS)?.data;
        return normalizeTimeHHMM(c?.work_end_time) || '17:30';
    });

    // 소모품 자동완성 (소모품 신청서 작성 시 지연 로드 + 캐시)
    const [consumableProducts, setConsumableProducts] = useState(() => getCached('master:consumables', MASTER_TTL_MS)?.data || []);
    const [consumableSearch, setConsumableSearch] = useState({}); // { [itemIdx]: '검색어' }
    const [consumableDropdownOpen, setConsumableDropdownOpen] = useState({}); // { [itemIdx]: bool }

    const plansAbortRef = useRef(null);
    const approvalsAbortRef = useRef(null);
    const autoSelectedItemRef = useRef(null);

    // 내부작업 실적 추가 모달
    const [internalWorkModalOpen, setInternalWorkModalOpen] = useState(false);
    const [internalWorkDate, setInternalWorkDate] = useState(new Date().toISOString().split('T')[0]);
    const [internalWorkContent, setInternalWorkContent] = useState('');
    const [internalWorkQty, setInternalWorkQty] = useState(1);
    const [internalWorkWorker, setInternalWorkWorker] = useState(''); // ADMIN용 작업자 선택
    const [internalWorkSaving, setInternalWorkSaving] = useState(false);

    // 실적 항목 수정 모달 state
    const [editingPerfItem, setEditingPerfItem] = useState(null);
    const [savingPerfEdit, setSavingPerfEdit] = useState(false);

    // 작업지시 탭 state
    const [myWorkOrders, setMyWorkOrders] = useState([]);
    const [workOrderLoading, setWorkOrderLoading] = useState(false);
    const [woFileViewerOpen, setWoFileViewerOpen] = useState(false);
    const [woFiles, setWoFiles] = useState([]);   // { name, url } 배열
    const [woFileTitle, setWoFileTitle] = useState('');

    useOverlayBack(internalWorkModalOpen, () => {
        if (!internalWorkSaving) setInternalWorkModalOpen(false);
    }, 'worklog-internal-modal');
    useOverlayBack(Boolean(editingPerfItem), () => {
        if (!savingPerfEdit) setEditingPerfItem(null);
    }, 'worklog-edit-perf-modal');
    useOverlayBack(conflictOpen, () => setConflictOpen(false), 'worklog-conflict-modal');

    useEffect(() => {
        if (!selectedPlanId) {
            setShowForm(false);
        } else {
            setShowForm(stepInUrl === 'form');
        }
    }, [selectedPlanId, stepInUrl]);

    // Derived selections (단건 상세 우선, 없으면 목록 요약 fallback)
    const selectedPlan = useMemo(() => {
        if (!selectedPlanId) return null;
        if (selectedPlanDetail && String(selectedPlanDetail.id) === selectedPlanId) {
            return selectedPlanDetail;
        }
        return allPlans.find(p => String(p.id) === selectedPlanId) || null;
    }, [selectedPlanId, selectedPlanDetail, allPlans]);

    const selectedItem = useMemo(() => {
        if (!selectedPlan || !selectedItemId) return null;
        return selectedPlan.items?.find(i => String(i.id) === selectedItemId) || null;
    }, [selectedPlan, selectedItemId]);

    const setSelectedPlan = (plan) => {
        const params = new URLSearchParams(searchParams);
        if (plan) {
            params.set('tab', '0');
            params.set('planId', plan.id);
            setSearchParams(params, { replace: shouldReplaceExitGuard() });
        } else {
            params.delete('planId');
            params.delete('itemId');
            setSearchParams(params, { replace: true });
        }
    };

    const setSelectedItem = (item) => {
        const params = new URLSearchParams(searchParams);
        if (item) {
            params.set('tab', '0');
            params.set('planId', selectedPlanId);
            params.set('itemId', item.id);
            setSearchParams(params, { replace: shouldReplaceExitGuard() });
        } else {
            params.delete('itemId');
            setSearchParams(params, { replace: true });
        }
    };

    const handleLogout = () => {
        if (window.confirm("로그아웃 하시겠습니까?")) {
            logout();
            navigate('/login');
        }
    };

    // 모든 문서 유형 (목록 표시용)
    const DOC_TYPES = {
        LEAVE_REQUEST: { label: '휴가원', color: '#3b82f6' },
        EARLY_LEAVE: { label: '조퇴/외출원', color: '#a855f7' },
        CONSUMABLES_PURCHASE: { label: '소모품 신청서', color: '#10b981' },
        OVERTIME: { label: '야근/특근신청서', color: '#f97316' },
        INTERNAL_DRAFT: { label: '내부기안', color: '#3b82f6' },
        EXPENSE_REPORT: { label: '지출결의서', color: '#6366f1' },
        PURCHASE_ORDER: { label: '구매발주서', color: '#f59e0b' }
    };
    // 모바일에서 생성 가능한 문서 유형 (내부기안/지출결의서/구매발주서 제외)
    const CREATE_DOC_TYPES = {
        LEAVE_REQUEST: { label: '휴가원', color: '#3b82f6' },
        EARLY_LEAVE: { label: '조퇴/외출원', color: '#a855f7' },
        CONSUMABLES_PURCHASE: { label: '소모품 신청서', color: '#10b981' },
        OVERTIME: { label: '야근/특근신청서', color: '#f97316' }
    };

    const STATUS_MAP = {
        PENDING: { label: '기안대기', color: '#6b7280' },
        IN_PROGRESS: { label: '결재진행', color: '#3b82f6' },
        COMPLETED: { label: '결재완료', color: '#10b981' },
        REJECTED: { label: '반려', color: '#ef4444' }
    };

    // Swipe State
    const [touchStart, setTouchStart] = useState(0);

    const handleTouchStart = (e) => {
        setTouchStart(e.targetTouches[0].clientX);
    };

    const handleTouchEnd = (e) => {
        if (!touchStart) return;
        const touchEnd = e.changedTouches[0].clientX;
        const distance = touchStart - touchEnd;

        // Disable swipe when in sub-pages (Plan/Item details)
        if (selectedPlan || selectedItem) return;

        if (distance > 70) {
            // Swipe Left -> Move Next
            if (tab < 3) setTab(tab + 1);
        } else if (distance < -70) {
            // Swipe Right -> Move Prev
            if (tab > 0) setTab(tab - 1);
        }
        setTouchStart(0);
    };

    // 검색어 300ms 디바운스
    useEffect(() => {
        const timer = setTimeout(() => setDebouncedSearch(searchQuery), 300);
        return () => clearTimeout(timer);
    }, [searchQuery]);

    // 사업부 그룹 로드 및 나이프 자동 선택 (마스터 캐시 5분)
    useEffect(() => {
        const cached = getCached('master:groups', MASTER_TTL_MS);
        if (cached?.data) {
            setAllProductGroups(cached.data);
            if (selectedGroupId === null) {
                setSelectedGroupId(getDefaultGroupIdFromGroups(cached.data));
            }
            if (cached.fresh) return;
        }
        api.get('/product/groups/').then(res => {
            const groups = res.data || [];
            setCached('master:groups', groups);
            setAllProductGroups(groups);
            setSelectedGroupId(prev => (prev === null ? getDefaultGroupIdFromGroups(groups) : prev));
        }).catch(() => {
            setSelectedGroupId(prev => (prev === null ? '' : prev));
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 회사 출/퇴근 시간 및 소모품 목록 — 기안 모달 오픈 시에만 지연 로드 + 캐시
    useEffect(() => {
        if (!showCreateModal) return;

        const cachedCompany = getCached('master:company', MASTER_TTL_MS);
        if (cachedCompany?.data) {
            const wst = normalizeTimeHHMM(cachedCompany.data?.work_start_time);
            const wet = normalizeTimeHHMM(cachedCompany.data?.work_end_time);
            if (wst) setWorkStartTime(wst);
            if (wet) setWorkEndTime(wet);
        }
        if (!cachedCompany?.fresh) {
            api.get('/basics/company').then(res => {
                if (res.data) {
                    setCached('master:company', res.data);
                    const wst = normalizeTimeHHMM(res.data?.work_start_time);
                    const wet = normalizeTimeHHMM(res.data?.work_end_time);
                    if (wst) setWorkStartTime(wst);
                    if (wet) setWorkEndTime(wet);
                }
            }).catch(() => {});
        }

        if (selectedDocType === 'CONSUMABLES_PURCHASE') {
            const cachedCons = getCached('master:consumables', MASTER_TTL_MS);
            if (cachedCons?.data) {
                setConsumableProducts(cachedCons.data);
                if (cachedCons.fresh) return;
            }
            api.get('/product/products/', { params: { item_type: 'CONSUMABLE', limit: 9999 } })
                .then(res => {
                    const list = res.data || [];
                    setCached('master:consumables', list);
                    setConsumableProducts(list);
                })
                .catch(() => {});
        }
    }, [showCreateModal, selectedDocType]);

    // 단건 생산계획 상세 조회 (Step 2 공정 선택 / 작업지시 바로가기)
    useEffect(() => {
        if (!selectedPlanId) {
            setSelectedPlanDetail(null);
            setLoadingPlanDetail(false);
            autoSelectedItemRef.current = null;
            return;
        }
        let active = true;
        const cacheKey = `planDetail:${selectedPlanId}`;
        const cached = getCached(cacheKey, LIST_TTL_MS);
        if (cached?.data) {
            setSelectedPlanDetail(cached.data);
        }
        if (!cached?.fresh) {
            setLoadingPlanDetail(!cached);
            api.get(`/production/plans/${selectedPlanId}`)
                .then(res => {
                    if (!active) return;
                    setCached(cacheKey, res.data);
                    setSelectedPlanDetail(res.data);
                })
                .catch(err => {
                    console.error('Failed to fetch plan detail:', err);
                })
                .finally(() => {
                    if (active) setLoadingPlanDetail(false);
                });
        }
        return () => { active = false; };
    }, [selectedPlanId]);

    // 작업지시 탭에서 특정 itemId로 진입 시 해당 공정 자동 선택
    useEffect(() => {
        if (!selectedItemId || !selectedPlanDetail?.items) return;
        const autoKey = `${selectedPlanId}:${selectedItemId}`;
        if (autoSelectedItemRef.current === autoKey) return;
        const targetItem = selectedPlanDetail.items.find(i => String(i.id) === selectedItemId);
        if (targetItem) {
            autoSelectedItemRef.current = autoKey;
            setSelectedItems(prev => (prev.some(i => i.id === targetItem.id) ? prev : [...prev, targetItem]));
        }
    }, [selectedPlanId, selectedItemId, selectedPlanDetail]);

    // System Back Button / URL Sync Effect
    useEffect(() => {
        if (createDocInUrl) {
            setShowCreateModal(true);
        } else {
            setShowCreateModal(false);
        }

        if (selectedDocIdInUrl) {
            const detailCacheKey = `approvalDetail:${selectedDocIdInUrl}`;
            const cachedDetail = getCached(detailCacheKey, LIST_TTL_MS);
            const listSummary = approvalDocs.find(d => String(d.id) === selectedDocIdInUrl);

            if (cachedDetail?.data) {
                setSelectedDoc(cachedDetail.data);
            } else if (listSummary) {
                setSelectedDoc(listSummary);
            }
            setShowDetailModal(true);

            if (!cachedDetail?.fresh) {
                let active = true;
                setLoadingDocDetail(!cachedDetail);
                api.get(`/approval/documents/${selectedDocIdInUrl}`)
                    .then(res => {
                        if (!active) return;
                        setCached(detailCacheKey, res.data);
                        setSelectedDoc(res.data);
                    })
                    .catch(err => {
                        if (!active) return;
                        if (err?.response?.status === 404) {
                            const params = new URLSearchParams(searchParams);
                            params.delete('docId');
                            setSearchParams(params, { replace: true });
                        }
                    })
                    .finally(() => {
                        if (active) setLoadingDocDetail(false);
                    });
                return () => { active = false; };
            }
        } else {
            setShowDetailModal(false);
            setLoadingDocDetail(false);
        }
    }, [createDocInUrl, selectedDocIdInUrl, approvalDocs, searchParams, setSearchParams]);

    const handleNewDraft = () => {
        const params = new URLSearchParams(searchParams);
        params.set('create', 'true');
        setSearchParams(params, { replace: shouldReplaceExitGuard() });
    };

    const handleDocClick = (doc) => {
        const params = new URLSearchParams(searchParams);
        params.set('docId', doc.id);
        setSearchParams(params, { replace: shouldReplaceExitGuard() });
    };

    const closeModals = (useHistoryBack = false) => {
        setShowCreateModal(false);
        setShowDetailModal(false);
        setEditingDocId(null);
        if (
            useHistoryBack &&
            (searchParams.get('docId') || searchParams.get('create')) &&
            (window.history.state?.idx ?? 0) > 0
        ) {
            markProgrammaticPop();
            navigate(-1);
            return;
        }
        const params = new URLSearchParams(searchParams);
        params.delete('docId');
        params.delete('create');
        setSearchParams(params, { replace: true });
    };

    const fetchStaffList = useCallback(async () => {
        const cached = getCached('master:staff', MASTER_TTL_MS);
        if (cached?.data) {
            setStaffList(cached.data);
            if (cached.fresh) return;
        }
        try {
            const res = await api.get('/basics/staff/');
            const list = res.data || [];
            setCached('master:staff', list);
            setStaffList(list);
        } catch (err) {
            console.error('Staff fetch error:', err);
        }
    }, []);

    const fetchApprovalDocs = useCallback(async ({ append = false, force = false } = {}) => {
        if (!user) return;
        const skip = append ? approvalDocs.length : 0;
        const cacheKey = `approvals:${user.id}:${viewMode}`;

        if (!append) {
            const cached = getCached(cacheKey, LIST_TTL_MS);
            if (cached?.data) {
                setApprovalDocs(cached.data);
                setHasMoreApprovals(cached.data.length === APPROVALS_PAGE_SIZE);
                if (cached.fresh && !force) return;
            }
        }

        if (approvalsAbortRef.current) {
            approvalsAbortRef.current.abort();
        }
        const controller = new AbortController();
        approvalsAbortRef.current = controller;

        if (append) {
            setLoadingMoreApprovals(true);
        } else {
            const hasCached = !!getCached(cacheKey, LIST_TTL_MS)?.data;
            if (!hasCached) setLoading(true);
        }

        try {
            const res = await api.get('/approval/documents', {
                params: {
                    view_mode: viewMode,
                    lite: true,
                    skip,
                    limit: APPROVALS_PAGE_SIZE,
                },
                signal: controller.signal,
            });
            const list = res.data || [];
            setHasMoreApprovals(list.length === APPROVALS_PAGE_SIZE);
            if (append) {
                setApprovalDocs(prev => {
                    const seen = new Set(prev.map(d => d.id));
                    return [...prev, ...list.filter(d => !seen.has(d.id))];
                });
            } else {
                setCached(cacheKey, list);
                setApprovalDocs(list);
            }
        } catch (err) {
            if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
            console.error('Approval fetch error:', err);
        } finally {
            if (append) setLoadingMoreApprovals(false);
            else setLoading(false);
        }
    }, [user, viewMode, approvalDocs.length]);

    const fetchMyWorkOrders = useCallback(async ({ force = false } = {}) => {
        if (!user) return;
        const cacheKey = `workOrders:${user.id}`;
        const cached = getCached(cacheKey, LIST_TTL_MS);
        if (cached?.data) {
            setMyWorkOrders(cached.data);
            setWorkOrderCount(cached.data.length);
            if (cached.fresh && !force) return;
        } else {
            setWorkOrderLoading(true);
        }

        try {
            const res = await api.get('/production/my-work-orders');
            const list = res.data || [];
            setCached(cacheKey, list);
            setMyWorkOrders(list);
            // 배지 카운트는 동일 응답 길이로 직접 동기화 (중복 API 호출 제거)
            setWorkOrderCount(list.length);
        } catch (err) {
            console.error('WorkOrder fetch error:', err);
        } finally {
            setWorkOrderLoading(false);
        }
    }, [user, setWorkOrderCount]);

    const fetchAllPlans = useCallback(async ({ append = false, force = false } = {}) => {
        if (selectedGroupId === null) return;
        const searchTrim = debouncedSearch.trim();
        const skip = append ? allPlans.length : 0;
        const cacheKey = `plans:${statusFilter}:${selectedGroupId}:${searchTrim}:${showAllPeriod}`;

        if (!append) {
            const cached = getCached(cacheKey, LIST_TTL_MS);
            if (cached?.data) {
                setAllPlans(cached.data);
                setHasMorePlans(cached.data.length === PLANS_PAGE_SIZE);
                if (cached.fresh && !force) return;
            }
        }

        if (plansAbortRef.current) {
            plansAbortRef.current.abort();
        }
        const controller = new AbortController();
        plansAbortRef.current = controller;

        if (append) {
            setLoadingMorePlans(true);
        } else {
            const hasCached = !!getCached(cacheKey, LIST_TTL_MS)?.data;
            if (!hasCached) setLoading(true);
        }

        try {
            const params = {
                lite: true,
                skip,
                limit: PLANS_PAGE_SIZE,
            };
            if (selectedGroupId) params.major_group_id = selectedGroupId;
            if (searchTrim) params.product_name = searchTrim;

            if (statusFilter === 'IN_PROGRESS') {
                params.status_group = 'IN_PROGRESS';
            } else if (statusFilter === 'COMPLETED') {
                params.status_group = 'COMPLETED';
                params.exclude_delivered = true;
                if (!showAllPeriod) params.start_date = getThreeMonthsAgoStr();
            } else if (statusFilter === 'DELIVERED') {
                params.status_group = 'DELIVERED';
                if (!showAllPeriod) params.start_date = getThreeMonthsAgoStr();
            } else {
                params.exclude_canceled = true;
                if (!showAllPeriod) params.start_date = getThreeMonthsAgoStr();
            }

            const res = await api.get('/production/plans', {
                params,
                signal: controller.signal,
            });
            const list = res.data || [];
            setHasMorePlans(list.length === PLANS_PAGE_SIZE);
            if (append) {
                setAllPlans(prev => {
                    const seen = new Set(prev.map(p => p.id));
                    return [...prev, ...list.filter(p => !seen.has(p.id))];
                });
            } else {
                setCached(cacheKey, list);
                setAllPlans(list);
            }
        } catch (err) {
            if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
            console.error(err);
        } finally {
            if (append) setLoadingMorePlans(false);
            else setLoading(false);
        }
    }, [selectedGroupId, debouncedSearch, statusFilter, showAllPeriod, allPlans.length]);

    const fetchPerformance = useCallback(async ({ force = false } = {}) => {
        if (!user?.id) return;
        const workerKey = user.user_type === 'ADMIN' ? selectedWorker : user.id;
        const cacheKey = `perf:${user.id}:${perfYear}:${perfMonth}:${workerKey}`;
        const cached = getCached(cacheKey, LIST_TTL_MS);
        if (cached?.data) {
            setMyPerformance(cached.data);
            if (cached.fresh && !force) return;
        } else {
            let verifiedLines = mobileApprovalLines;
        if (!editingDocId) {
            if (!verifiedLines || verifiedLines.length === 0) {
                verifiedLines = await fetchMobileApprovalLines(selectedDocType, 1);
            }
            if (!verifiedLines || verifiedLines.length === 0) {
                alert('결재선이 설정되지 않아 기안할 수 없습니다. 잠시 후 다시 시도하거나 관리자에게 결재선 설정을 요청해 주세요.');
                return;
            }
        }

        setLoading(true);
        }

        try {
            const startDate = `${perfYear}-${String(perfMonth).padStart(2, '0')}-01`;
            const lastDay = new Date(perfYear, perfMonth, 0).getDate();
            const endDate = `${perfYear}-${String(perfMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

            const params = { start_date: startDate, end_date: endDate, lite: true };
            if (user.user_type === 'ADMIN') {
                if (selectedWorker !== 'ALL') params.worker_id = selectedWorker;
            } else {
                params.worker_id = user.id;
            }

            const res = await api.get('/production/performance/details', { params });
            const list = res.data || [];
            setCached(cacheKey, list);
            setMyPerformance(list);
        } catch (err) {
            console.error('Performance fetch error:', err);
        } finally {
            setLoading(false);
        }
    }, [user, perfYear, perfMonth, selectedWorker]);

    // 활성 탭 데이터 로드
    useEffect(() => {
        if (!user) return;
        if (tab === 0) fetchAllPlans();
        else if (tab === 1) fetchMyWorkOrders();
        else if (tab === 2) {
            fetchPerformance();
            if (user.user_type === 'ADMIN') fetchStaffList();
        }
        else if (tab === 3) fetchApprovalDocs();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab, user, selectedGroupId, debouncedSearch, statusFilter, showAllPeriod, perfYear, perfMonth, selectedWorker, viewMode]);

    // SSE: 실시간 이벤트 수신 시 캐시 무효화 및 활성 탭만 즉시 갱신
    useSSE((eventName) => {
        if (eventName === 'approval_updated') {
            invalidateCache('approvals:');
            invalidateCache('approvalDetail:');
            if (tab === 3) fetchApprovalDocs({ force: true });
        } else if (eventName === 'production_updated') {
            invalidateCache('plans:');
            invalidateCache('planDetail:');
            invalidateCache('workOrders:');
            invalidateCache('perf:');
            if (tab === 0) fetchAllPlans({ force: true });
            else if (tab === 1) fetchMyWorkOrders({ force: true });
            else if (tab === 2) fetchPerformance({ force: true });
        }
    });

    const isVirtualAdmin = useMemo(() => (
        user?.user_type === 'ADMIN' && (
            Number(user?.id) === 9999
            || (staffList.length > 0 && !staffList.some(s => Number(s.id) === Number(user?.id)))
        )
    ), [user, staffList]);

    const openInternalWorkModal = () => {
        setInternalWorkDate(new Date().toISOString().split('T')[0]);
        setInternalWorkContent('');
        setInternalWorkQty(1);
        setInternalWorkWorker('');
        if (user?.user_type === 'ADMIN') fetchStaffList();
        setInternalWorkModalOpen(true);
    };

    // 내부작업 실적 저장
    const handleSaveInternalWork = async () => {
        if (!internalWorkContent.trim()) {
            alert('작업내용을 입력해주세요.');
            return;
        }
        if (isVirtualAdmin && !internalWorkWorker) {
            alert('관리자 계정은 실제 작업자를 선택한 후 등록해주세요.');
            return;
        }
        setInternalWorkSaving(true);
        try {
            await api.post('/production/internal-work-log-items', {
                work_date: internalWorkDate,
                content: internalWorkContent.trim(),
                good_quantity: parseInt(internalWorkQty) || 1,
                worker_id: user.user_type === 'ADMIN' && internalWorkWorker ? parseInt(internalWorkWorker) : null,
            });
            setInternalWorkModalOpen(false);
            setInternalWorkContent('');
            setInternalWorkQty(1);
            setInternalWorkWorker('');
            invalidateCache('perf:');
            fetchPerformance({ force: true });
        } catch (err) {
            alert('저장 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setInternalWorkSaving(false);
        }
    };

    // 실적 단건 수정 저장
    const handleSavePerfEdit = async () => {
        if (!editingPerfItem) return;
        if (editingPerfItem.isInternal && !String(editingPerfItem.note || '').trim()) {
            alert('작업내용을 입력해주세요.');
            return;
        }
        setSavingPerfEdit(true);
        try {
            const payload = {
                good_quantity: Math.max(0, parseInt(editingPerfItem.good_quantity) || 0),
                note: editingPerfItem.note ?? '',
            };
            if (!editingPerfItem.isInternal) {
                payload.bad_quantity = Math.max(0, parseInt(editingPerfItem.bad_quantity) || 0);
            }
            await api.patch(`/production/work-log-items/${editingPerfItem.id}`, payload);
            setEditingPerfItem(null);
            invalidateCache('perf:');
            invalidateCache('plans:');
            invalidateCache('planDetail:');
            fetchPerformance({ force: true });
        } catch (err) {
            alert('수정 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSavingPerfEdit(false);
        }
    };

    // 실적 단건 삭제
    const handleDeleteWorkLogItem = async (itemId) => {
        if (!window.confirm('이 실적을 삭제하시겠습니까?')) return;
        try {
            await api.delete(`/production/work-log-items/${itemId}`);
            invalidateCache('perf:');
            invalidateCache('plans:');
            invalidateCache('planDetail:');
            fetchPerformance({ force: true });
        } catch (err) {
            alert('삭제 실패: ' + (err.response?.data?.detail || err.message));
        }
    };

    const handlePhotoCapture = (itemId, e) => {
        const files = Array.from(e.target.files);
        const current = itemPhotos[itemId] || [];
        if (current.length + files.length > 5) {
            alert("사진은 최대 5장까지 가능합니다.");
            return;
        }
        setItemPhotos(prev => ({
            ...prev,
            [itemId]: [...current, ...files]
        }));
    };

    const removePhoto = (itemId, idx) => {
        setItemPhotos(prev => ({
            ...prev,
            [itemId]: (prev[itemId] || []).filter((_, i) => i !== idx)
        }));
    };

    const handleSaveLog = async (mode = "CREATE") => {
        if (selectedItems.length === 0) {
            alert("공정을 선택해주세요.");
            return;
        }

        // 수량 초과 검증
        const exceededItems = [];
        for (const item of selectedItems) {
            const completedQty = (item.work_log_items || [])
                .reduce((sum, wl) => sum + (wl.good_quantity || 0) + (wl.bad_quantity || 0), 0);
            const remaining = Math.max(0, (item.quantity || 0) - completedQty);
            const enteringQty = parseInt(itemRecords[item.id]?.good || 0) + parseInt(itemRecords[item.id]?.bad || 0);
            if (enteringQty > 0 && enteringQty > remaining) {
                exceededItems.push({ item, entering: enteringQty, remaining });
            }
        }

        if (exceededItems.length > 0) {
            const details = exceededItems
                .map(({ item, entering, remaining }) =>
                    `• ${item.process_name}: 입력 ${entering}개 / 잔량 ${remaining}개`
                ).join('\n');
            alert(`⚠️ 수량 초과\n\n${details}\n\n잔량을 초과하여 입력할 수 없습니다. 수량을 확인해주세요.`);
            return;
        }

        let verifiedLines = mobileApprovalLines;
        if (!editingDocId) {
            if (!verifiedLines || verifiedLines.length === 0) {
                verifiedLines = await fetchMobileApprovalLines(selectedDocType, 1);
            }
            if (!verifiedLines || verifiedLines.length === 0) {
                alert('결재선이 설정되지 않아 기안할 수 없습니다. 잠시 후 다시 시도하거나 관리자에게 결재선 설정을 요청해 주세요.');
                return;
            }
        }

        setLoading(true);
        try {
            // 공정별 사진 업로드
            const itemUploadedPhotos = {};
            for (const item of selectedItems) {
                const files = itemPhotos[item.id] || [];
                const uploaded = [];
                for (const file of files) {
                    const formData = new FormData();
                    formData.append('file', file);
                    const uploadRes = await api.post('/upload', formData, {
                        headers: { 'Content-Type': 'multipart/form-data' }
                    });
                    uploaded.push({
                        name: uploadRes.data.filename,
                        url: uploadRes.data.url
                    });
                }
                itemUploadedPhotos[item.id] = uploaded;
            }

            const payload = {
                work_date: workDate,
                worker_id: user.id,
                note: note,
                attachment_file: [],
                mode: mode,
                items: selectedItems.map(item => ({
                    plan_item_id: item.id,
                    worker_id: user.id,
                    good_quantity: parseInt(itemRecords[item.id]?.good || 0),
                    bad_quantity: parseInt(itemRecords[item.id]?.bad || 0),
                    note: note,
                    attachment_file: itemUploadedPhotos[item.id] || []
                }))
            };

            await api.post('/production/work-logs', payload);

            alert("저장되었습니다.");
            setSelectedItems([]);
            setItemRecords({});
            setShowForm(false);
            setBulkGoodQty('');
            setBulkBadQty('0');
            setNote('');
            setItemPhotos({});
            setWorkDate(new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\. /g, '-').replace('.', ''));
            setConflictOpen(false);
            invalidateCache('plans:');
            invalidateCache(`planDetail:${selectedPlanId}`);
            invalidateCache('workOrders:');
            invalidateCache('perf:');
            invalidateCache('inventory:');
            refreshWorkOrderBadge();
            setSearchParams({ tab: '0' }, { replace: true });
            fetchAllPlans({ force: true });
        } catch (err) {
            if (err.response?.status === 409) {
                setConflictOpen(true);
            } else {
                console.error(err);
                alert("저장 실패: " + (err.response?.data?.detail || err.message));
            }
        } finally {
            setLoading(false);
        }
    };

    const handleCreateApproval = async () => {
        // [MODIFIED] 상세 타입별 필수 항목 검증 보강
        const errs = [];
        if (selectedDocType === 'EARLY_LEAVE') {
            if (!docFormData.date) errs.push("일자");
            if (!docFormData.leave_time) errs.push("나가는 시간");
            if (docFormData.leave_type === '외출' && !docFormData.return_time) errs.push("종료(복귀) 시간");
            if (!docFormData.leave_reason) errs.push("조퇴 사유");
        } else if (selectedDocType === 'LEAVE_REQUEST') {
            if (!docFormData.start_date) errs.push("시작일");
            if (!docFormData.end_date) errs.push("종료일");
            if (!docFormData.vacation_reason) errs.push("휴가 사유");
        } else if (selectedDocType === 'OVERTIME') {
            if (!docFormData.date) errs.push("근무일");
            if (!docFormData.start_time) errs.push("시작시간");
            if (!docFormData.end_time) errs.push("종료시간");
            if (!docFormData.reason) errs.push("업무 내용");
        } else if (selectedDocType === 'CONSUMABLES_PURCHASE') {
            const items = Array.isArray(docFormData.items) ? docFormData.items : [];
            if (items.length === 0 || !items[0].product_name) errs.push("품목 내역");
        } else {
            // 기타 일반 문서
            if (!docFormData.reason && !docFormData.items && !docFormData.content) errs.push("내용");
        }

        if (errs.length > 0) {
            alert(`다음 필수 항목을 입력해주세요: ${errs.join(', ')}`);
            return;
        }

        if (selectedDocType === 'EARLY_LEAVE') {
            const check = validateEarlyLeaveTimes({
                leaveType: docFormData.leave_type || '조퇴',
                leaveTime: docFormData.leave_time || docFormData.time,
                returnTime: docFormData.return_time || docFormData.end_time,
                workStartTime,
                workEndTime,
            });
            if (!check.valid) {
                alert(check.message);
                return;
            }
        } else if (selectedDocType === 'OVERTIME') {
            const check = validateOvertimeTimes({
                startTime: docFormData.start_time || docFormData.time,
                endTime: docFormData.end_time,
            });
            if (!check.valid) {
                alert(check.message);
                return;
            }
        }

        let verifiedLines = mobileApprovalLines;
        if (!editingDocId) {
            if (!verifiedLines || verifiedLines.length === 0) {
                verifiedLines = await fetchMobileApprovalLines(selectedDocType, 1);
            }
            if (!verifiedLines || verifiedLines.length === 0) {
                alert('결재선이 설정되지 않아 기안할 수 없습니다. 잠시 후 다시 시도하거나 관리자에게 결재선 설정을 요청해 주세요.');
                return;
            }
        }

        setLoading(true);
        try {
            // [NEW] Calculate leave_days/hours for attendance docs before submission
            let finalDocFormData = { ...docFormData };
            if (selectedDocType === 'LEAVE_REQUEST') {
                const sDate = finalDocFormData.start_date;
                const eDate = finalDocFormData.end_date || sDate;
                const vType = finalDocFormData.vacation_type || '연차';
                
                if (vType.includes('반차')) {
                    finalDocFormData.leave_days = 0.5;
                } else if (sDate && eDate) {
                    const start = new Date(sDate);
                    const end = new Date(eDate);
                    if (end >= start) {
                        finalDocFormData.leave_days = Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24)) + 1;
                    }
                }
            } else if (selectedDocType === 'EARLY_LEAVE') {
                const startTime = finalDocFormData.leave_time;
                const endTime = finalDocFormData.return_time;
                const type = finalDocFormData.leave_type || '조퇴';

                const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
                const netMin = (s, e) => {
                    if (e < s) e += 1440;
                    const overlap = Math.max(0, Math.min(e, 780) - Math.max(s, 720));
                    return Math.max(0, (e - s) - overlap);
                };

                if (startTime) {
                    let calcHours = 0;
                    const startMin = toMin(startTime);
                    if (type === '외출' && endTime) {
                        calcHours = parseFloat((netMin(startMin, toMin(endTime)) / 60).toFixed(1));
                    } else if (type === '조퇴') {
                        const workEndMin = toMin(workEndTime);
                        calcHours = parseFloat((netMin(startMin, workEndMin) / 60).toFixed(1));
                    }
                    finalDocFormData.hours = calcHours;
                }
            } else if (selectedDocType === 'OVERTIME') {
                const startTime = finalDocFormData.start_time;
                const endTime = finalDocFormData.end_time;
                if (startTime && endTime) {
                    const start = new Date(`2000-01-01T${startTime}`);
                    const end = new Date(`2000-01-01T${endTime}`);
                    let diff = (end - start) / (1000 * 60 * 60);
                    if (diff < 0) diff += 24;
                    finalDocFormData.hours = parseFloat(diff.toFixed(1));
                }
            }

            const authorName = (editingDocId && originalAuthor?.name) ? originalAuthor.name : user.name;
            const label = DOC_TYPES[selectedDocType]?.label || '문서';
            const todayStr = new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/ /g, '').replace(/\.$/, '');
            const fmtDate = (d) => d ? d.replace(/-/g, '.') : '';

            let docTitle;
            if (selectedDocType === 'LEAVE_REQUEST') {
                const start = fmtDate(finalDocFormData.start_date);
                const end = fmtDate(finalDocFormData.end_date);
                const period = (start && end && start !== end) ? `${start}~${end}` : (start || todayStr);
                docTitle = `[휴가원] ${authorName} - ${period}`;
            } else if (selectedDocType === 'EARLY_LEAVE') {
                const targetDate = fmtDate(finalDocFormData.date) || todayStr;
                const leaveType = finalDocFormData.leave_type || '';
                docTitle = `[조퇴/외출원] ${authorName}${leaveType ? `(${leaveType})` : ''} - ${targetDate}`;
            } else if (selectedDocType === 'OVERTIME') {
                const targetDate = fmtDate(finalDocFormData.date) || todayStr;
                docTitle = `[야근/특근신청서] ${authorName} - ${targetDate}`;
            } else if (selectedDocType === 'CONSUMABLES_PURCHASE') {
                const items = Array.isArray(finalDocFormData.items) ? finalDocFormData.items : [];
                const firstName = items[0]?.product_name || '';
                const extra = items.length > 1 ? ` 외 ${items.length - 1}건` : '';
                const itemPart = firstName ? `${firstName}${extra}` : '';
                docTitle = itemPart
                    ? `[소모품 구매신청서] ${authorName} - ${itemPart}`
                    : `[소모품 구매신청서] ${authorName} - ${todayStr}`;
            } else {
                docTitle = `[${label}] ${authorName} - ${todayStr}`;
            }

            const payload = {
                title: docTitle,
                doc_type: selectedDocType,
                // [FIX] Ensure content is a valid dictionary (Object) for Pydantic
                content: typeof finalDocFormData === 'string' ? safeParseJSON(finalDocFormData, {}) : (finalDocFormData || {}),
                // [FIX] Ensure attachment_file is a valid list of dicts for Pydantic
                attachment_file: [],
                ...(!editingDocId && verifiedLines?.length > 0 ? {
                    custom_approvers: verifiedLines.map(l => ({
                        staff_id: l.approver_id || l.approver?.id,
                        sequence: l.sequence
                    }))
                } : {})
            };
            if (editingDocId) {
                await api.put(`/approval/documents/${editingDocId}`, payload);
                alert("수정이 완료되었습니다.");
            } else {
                await api.post('/approval/documents', payload);
                alert("기안이 완료되었습니다.");
            }
            closeModals(false);
            invalidateCache('approvals:');
            if (editingDocId) invalidateCache(`approvalDetail:${editingDocId}`);
            fetchApprovalDocs({ force: true });
        } catch (err) {
            console.error('Approval creation error:', err);
            alert("처리 실패: " + (err.response?.data?.detail || err.message));
        } finally {
            setLoading(false);
        }
    };

    const isEditable = (doc) => {
        if (!doc) return false;
        // ADMIN can edit anything
        if (user?.user_type === 'ADMIN') return true;

        if (Number(doc.author_id) !== Number(user?.id)) return false;
        if (doc.status === 'PENDING' || doc.status === 'REJECTED') return true;
        if (doc.status === 'IN_PROGRESS') {
            return (doc.steps || []).every(s => s.status !== 'APPROVED' || s.comment === "기안자 직급에 따른 자동 승인");
        }
        return false;
    };

    const handleEditApproval = (doc) => {
        setSelectedDocType(doc.doc_type);
        setDocFormData(doc.content);
        setEditingDocId(doc.id);
        setOriginalAuthor(doc.author || null); // 원본 기안자 정보 보존
        setShowDetailModal(false);
        setShowCreateModal(true);
        const params = new URLSearchParams(searchParams);
        params.delete('docId');
        params.set('create', 'true');
        setSearchParams(params, { replace: true });
    };

    const handleDeleteApproval = async (docId) => {
        if (!window.confirm("정말 삭제하시겠습니까?")) return;
        let verifiedLines = mobileApprovalLines;
        if (!editingDocId) {
            if (!verifiedLines || verifiedLines.length === 0) {
                verifiedLines = await fetchMobileApprovalLines(selectedDocType, 1);
            }
            if (!verifiedLines || verifiedLines.length === 0) {
                alert('결재선이 설정되지 않아 기안할 수 없습니다. 잠시 후 다시 시도하거나 관리자에게 결재선 설정을 요청해 주세요.');
                return;
            }
        }

        setLoading(true);
        try {
            await api.delete(`/approval/documents/${docId}`);
            alert("삭제되었습니다.");
            closeModals(false);
            invalidateCache('approvals:');
            invalidateCache(`approvalDetail:${docId}`);
            fetchApprovalDocs({ force: true });
        } catch (err) {
            console.error('Delete error:', err);
            alert("삭제 실패: " + (err.response?.data?.detail || err.message));
        } finally {
            setLoading(false);
        }
    };

    const handleProcessApproval = async (status) => {
        if (status === 'REJECTED' && !comment) {
            alert("반려 사유를 입력해주세요.");
            return;
        }

        let verifiedLines = mobileApprovalLines;
        if (!editingDocId) {
            if (!verifiedLines || verifiedLines.length === 0) {
                verifiedLines = await fetchMobileApprovalLines(selectedDocType, 1);
            }
            if (!verifiedLines || verifiedLines.length === 0) {
                alert('결재선이 설정되지 않아 기안할 수 없습니다. 잠시 후 다시 시도하거나 관리자에게 결재선 설정을 요청해 주세요.');
                return;
            }
        }

        setLoading(true);
        try {
            await api.post(`/approval/documents/${selectedDoc.id}/process`, {
                status,
                comment
            });
            alert(status === 'APPROVED' ? "승인되었습니다." : "반려되었습니다.");
            closeModals(false);
            setComment('');
            invalidateCache('approvals:');
            invalidateCache(`approvalDetail:${selectedDoc.id}`);
            fetchApprovalDocs({ force: true });
        } catch (err) {
            console.error('Approval process error:', err);
            alert("처리 실패: " + (err.response?.data?.detail || err.message));
        } finally {
            setLoading(false);
        }
    };

    const majorGroups = useMemo(
        () => allProductGroups.filter(g => g.type === 'MAJOR'),
        [allProductGroups]
    );

    const groupLookup = useMemo(() => {
        const m = new Map();
        allProductGroups.forEach(g => m.set(g.id, g));
        return m;
    }, [allProductGroups]);

    const filteredPlans = useMemo(() => {
        const planMatchesGroup = (plan) => {
            if (!selectedGroupId) return true;
            const items = plan.items || [];
            return items.some(item => {
                const gid = item.product?.group_id;
                if (!gid) return false;
                const grp = groupLookup.get(gid);
                if (!grp) return false;
                return grp.id === selectedGroupId || grp.parent_id === selectedGroupId;
            });
        };

        const q = searchQuery.toLowerCase();
        return allPlans.filter(p => {
            if (p.status === 'CANCELED') return false;

            const orderStatus = p.order?.status;
            const isDelivered = orderStatus === 'DELIVERY_COMPLETED' || orderStatus === 'DELIVERED';
            const isProdCompleted = p.status === 'COMPLETED';

            if (statusFilter === 'IN_PROGRESS') {
                if (isProdCompleted || isDelivered) return false;
            } else if (statusFilter === 'COMPLETED') {
                if (!isProdCompleted || isDelivered) return false;
            } else if (statusFilter === 'DELIVERED') {
                if (!isDelivered) return false;
            }

            if (!planMatchesGroup(p)) return false;

            if (!q) return true;
            const orderNo = p.order?.order_no || p.stock_production?.production_no || '';
            const productNameStr = getProductNameStr(p);
            const partnerName = p.order?.partner?.name || p.stock_production?.partner?.name || '';
            const specStr = p.items?.map(it => it.product?.specification || '').join(' ');
            return orderNo.toLowerCase().includes(q) ||
                productNameStr.toLowerCase().includes(q) ||
                partnerName.toLowerCase().includes(q) ||
                specStr.toLowerCase().includes(q);
        }).sort((a, b) => {
            const dateA = a.order?.order_date || a.stock_production?.created_at || '';
            const dateB = b.order?.order_date || b.stock_production?.created_at || '';
            if (!dateA && !dateB) return 0;
            if (!dateA) return 1;
            if (!dateB) return -1;
            return dateB.localeCompare(dateA);
        });
    }, [allPlans, statusFilter, selectedGroupId, groupLookup, searchQuery]);

    // Performance Aggregation with fallback price
    const calculateItemCost = (item) => {
        let price = item.unit_price || 0;
        if (price === 0 && item.plan_item) {
            const planItem = item.plan_item;
            if (planItem.quantity > 0) {
                price = (planItem.cost || 0) / planItem.quantity;
            }
        }
        return (item.good_quantity || 0) * price;
    };

    const totalCost = useMemo(() => {
        return myPerformance.reduce((sum, item) => sum + calculateItemCost(item), 0);
    }, [myPerformance]);

    // Grouping performance by worker for admin summary
    const workerAggregates = useMemo(() => {
        const groups = {};
        myPerformance.forEach(item => {
            const workerId = item.worker?.id;
            if (!workerId) return;
            if (!groups[workerId]) {
                groups[workerId] = {
                    id: workerId,
                    name: item.worker?.name,
                    role: item.worker?.role,
                    totalCost: 0,
                    count: 0
                };
            }
            groups[workerId].totalCost += calculateItemCost(item);
            groups[workerId].count += 1;
        });
        return Object.values(groups).sort((a, b) => b.totalCost - a.totalCost);
    }, [myPerformance]);

    // Grouping performance by work_log_id for drill-down
    const groupedPerformance = useMemo(() => {
        const groups = {};
        myPerformance.forEach(item => {
            const logId = item.work_log_id;
            if (!groups[logId]) {
                groups[logId] = {
                    id: logId,
                    date: item.work_log?.work_date,
                    workerName: item.worker?.name,
                    totalCost: 0,
                    items: []
                };
            }
            groups[logId].totalCost += calculateItemCost(item);
            groups[logId].items.push(item);
        });
        return Object.values(groups).sort((a, b) => {
            if (!a.date || !b.date) return 0;
            return b.date.localeCompare(a.date);
        });
    }, [myPerformance]);

    return (
        <Box sx={{
            backgroundColor: '#f8f9fa',
        }}>
            {/* Header was removed (now handled by MobileLayout) */}

            {/* Swipe Area */}
            <Box
                sx={{
                    flex: 1,
                    position: 'relative',
                    overflowX: 'hidden' // Only hidden on X to allow swipes
                }}
                onTouchStart={handleTouchStart}
                onTouchEnd={handleTouchEnd}
                onTouchMove={(e) => { /* allow scroll within tab */ }}
            >
                <Box sx={{ width: '100%' }}>
                    {/* Tab 0: Production Status */}
                    {tab === 0 && (
                    <Box sx={{ p: 2 }}>
                        {!selectedPlanId ? (
                            /* Step 1: Browse Production Plans */
                            <Box>
                                {/* 사업부 필터 */}
                                <FormControl fullWidth size="small" sx={{ mb: 1 }}>
                                    <Select
                                        value={selectedGroupId === null ? '' : (selectedGroupId || '')}
                                        onChange={e => setSelectedGroupId(e.target.value === '' ? '' : Number(e.target.value))}
                                        displayEmpty
                                        sx={{ backgroundColor: '#fff', fontSize: '13px' }}
                                    >
                                        <MenuItem value="">전체 사업부</MenuItem>
                                        {majorGroups.map(g => (
                                            <MenuItem key={g.id} value={g.id}>{g.name}</MenuItem>
                                        ))}
                                    </Select>
                                </FormControl>

                                {/* 상태 필터 칩 */}
                                <Box sx={{ display: 'flex', gap: 0.5, mb: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
                                    {[
                                        { key: 'ALL', label: '전체' },
                                        { key: 'IN_PROGRESS', label: '생산중' },
                                        { key: 'COMPLETED', label: '생산완료' },
                                        { key: 'DELIVERED', label: '납품완료' },
                                    ].map(({ key, label }) => (
                                        <Chip
                                            key={key}
                                            label={label}
                                            size="small"
                                            onClick={() => { setStatusFilter(key); setShowAllPeriod(false); }}
                                            color={statusFilter === key ? 'primary' : 'default'}
                                            variant={statusFilter === key ? 'filled' : 'outlined'}
                                            sx={{ fontSize: '11px', fontWeight: statusFilter === key ? 'bold' : 'normal', cursor: 'pointer' }}
                                        />
                                    ))}
                                    {statusFilter !== 'IN_PROGRESS' && (
                                        <Chip
                                            label={showAllPeriod ? '전체 기간' : '최근 3개월 (전체보기)'}
                                            size="small"
                                            onClick={() => setShowAllPeriod(v => !v)}
                                            color={showAllPeriod ? 'secondary' : 'default'}
                                            variant={showAllPeriod ? 'filled' : 'outlined'}
                                            sx={{ ml: 'auto', fontSize: '10px', cursor: 'pointer' }}
                                        />
                                    )}
                                </Box>

                                <TextField
                                    fullWidth
                                    size="small"
                                    placeholder="수주번호, 고객사명, 제품명, 규격 검색"
                                    value={searchQuery}
                                    onChange={e => setSearchQuery(e.target.value)}
                                    sx={{ mb: 2, backgroundColor: '#fff' }}
                                    InputProps={{
                                        startAdornment: (
                                            <InputAdornment position="start">
                                                <SearchIcon fontSize="small" color="action" />
                                            </InputAdornment>
                                        ),
                                    }}
                                />
                                {loading && allPlans.length === 0 ? (
                                    <Box sx={{ textAlign: 'center', mt: 4 }}><CircularProgress size={24} /></Box>
                                ) : (
                                    <Stack spacing={0.8}>
                                        {filteredPlans.map(plan => {
                                            const orderNo = plan.order?.order_no || plan.stock_production?.production_no || '-';
                                            
                                            const productNameStr = getProductNameStr(plan);

                                            return (
                                                <Card key={plan.id} sx={{ borderRadius: 2, boxShadow: '0 2px 4px rgba(0,0,0,0.05)', position: 'relative', overflow: 'hidden' }} onClick={(e) => { if (e.target.closest('a') || e.target.closest('[data-file-chip]')) return; setSelectedPlan(plan); }}>
                                                    <CardContent sx={{ p: '10px !important' }}>
                                                        <Stack direction="row" justifyContent="space-between" alignItems="center">
                                                            <Box sx={{ flex: 1 }}>
                                                                {/* 수주번호 + 배지 */}
                                                                <Stack direction="row" spacing={0.5} alignItems="center" sx={{ mb: 0.3 }}>
                                                                    {plan.status === 'COMPLETED' ? (
                                                                        <Chip label="생산완료" size="small" sx={{ height: 18, fontSize: '10px', bgcolor: '#64748b', color: '#fff', fontWeight: 'bold' }} />
                                                                    ) : plan.order?.order_no ? (
                                                                        <Chip label="수주" size="small" sx={{ height: 18, fontSize: '10px', bgcolor: '#3b82f6', color: '#fff', fontWeight: 'bold' }} />
                                                                    ) : (
                                                                        <Chip label="재고" size="small" sx={{ height: 18, fontSize: '10px', bgcolor: '#10b981', color: '#fff', fontWeight: 'bold' }} />
                                                                    )}
                                                                    {/* 수주번호: 기존 제품명 크기(1rem) */}
                                                                    <Typography color="primary" fontWeight="bold" sx={{ fontSize: '1rem', lineHeight: 1.2 }}>
                                                                        {orderNo}
                                                                    </Typography>
                                                                </Stack>
                                                                {/* 제품명: 크기 업 */}
                                                                <Typography fontWeight="bold" sx={{ fontSize: '1.15rem', lineHeight: 1.25, mb: 0.2 }}>
                                                                    {productNameStr}
                                                                </Typography>
                                                                {/* 규격: 제품명과 동일 크기 */}
                                                                {plan.items?.[0]?.product?.specification && (
                                                                    <Typography color="textSecondary" sx={{ display: 'block', fontSize: '1.15rem', lineHeight: 1.25, mb: 0.2 }}>
                                                                        규격: {plan.items[0].product.specification}
                                                                    </Typography>
                                                                )}
                                                                {/* 비고 (계획 비고 우선, 없으면 수주/재고 비고) */}
                                                                {(() => {
                                                                    const planNoteText = plan.note !== null && plan.note !== undefined
                                                                        ? plan.note
                                                                        : (plan.order?.note || plan.stock_production_order?.note || plan.stock_production?.note || '');
                                                                    if (!planNoteText.trim()) return null;
                                                                    return (
                                                                        <Typography sx={{ display: 'block', fontSize: '0.78rem', lineHeight: 1.35, mb: 0.25, color: '#d97706', fontWeight: 'bold', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                                                            비고: {planNoteText}
                                                                        </Typography>
                                                                    );
                                                                })()}
                                                                {/* 고객사: 제품명과 동일 크기 */}
                                                                <Box sx={{ mt: 0.3, display: 'flex', flexDirection: 'column', gap: 0.2 }}>
                                                                    <Typography color="textSecondary" sx={{ fontWeight: 'bold', fontSize: '1.15rem', lineHeight: 1.25 }}>
                                                                        고객사: {plan.order?.partner?.name || plan.stock_production?.partner?.name || '-'}
                                                                    </Typography>
                                                                    {/* 수주일·납기: 기존 제품명 크기(1rem) */}
                                                                    {plan.order?.order_date && (
                                                                        <Box sx={{ display: 'flex', gap: 1 }}>
                                                                            <Typography color="textSecondary" sx={{ fontSize: '1rem', lineHeight: 1.3 }}>
                                                                                수주일: {plan.order.order_date}
                                                                            </Typography>
                                                                            <Typography color="primary" sx={{ fontWeight: 'bold', fontSize: '1rem', lineHeight: 1.3 }}>
                                                                                납기: {plan.order.delivery_date || '-'}
                                                                            </Typography>
                                                                        </Box>
                                                                    )}
                                                                </Box>
                                                                {/* 공정수: 기존 caption 크기 유지 */}
                                                                <Typography variant="caption" color="textSecondary" sx={{ mt: 0.5, display: 'block' }}>
                                                                    {plan.items?.length || 0}개 공정
                                                                </Typography>

                                                                {/* 첨부파일: 도면 + 생산관리시트 */}
                                                                {(() => {
                                                                    const files = [];
                                                                    // 1) 생산관리시트 (계획 헤더) — JSON 배열
                                                                    const planFiles = Array.isArray(plan.attachment_file)
                                                                        ? plan.attachment_file
                                                                        : (typeof plan.attachment_file === 'string' && plan.attachment_file)
                                                                            ? (() => { try { return JSON.parse(plan.attachment_file); } catch { return []; } })()
                                                                            : [];
                                                                    planFiles.forEach((f, i) => {
                                                                        const url = typeof f === 'string' ? f : f.url;
                                                                        if (url) files.push({ label: `📋 ${f.name || `생산관리시트 ${i + 1}`}`, url });
                                                                    });
                                                                    // 2) 제품별 도면 — drawing_file은 JSON 배열 문자열 [{url, name}]
                                                                    const seenUrls = new Set();
                                                                    (plan.items || []).forEach(item => {
                                                                        const df = item.product?.drawing_file;
                                                                        if (!df) return;
                                                                        const drawingList = (() => {
                                                                            try {
                                                                                const parsed = JSON.parse(df);
                                                                                return Array.isArray(parsed) ? parsed : [parsed];
                                                                            } catch { return []; }
                                                                        })();
                                                                        drawingList.forEach((d, di) => {
                                                                            const url = typeof d === 'string' ? d : d.url;
                                                                            const name = typeof d === 'string' ? null : d.name;
                                                                            if (url && !seenUrls.has(url)) {
                                                                                seenUrls.add(url);
                                                                                const label = `📐 ${item.product?.name || ''}${drawingList.length > 1 ? ` 도면${di + 1}` : ' 도면'}`;
                                                                                files.push({ label, url });
                                                                            }
                                                                        });
                                                                    });
                                                                    if (files.length === 0) return null;
                                                                    return (
                                                                        <Box sx={{ mt: 0.8, display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                                                                            {files.map((f, idx) => (
                                                                                <Chip
                                                                                    key={idx}
                                                                                    label={f.label}
                                                                                    size="small"
                                                                                    variant="outlined"
                                                                                    data-file-chip="true"
                                                                                    onClick={(e) => {
                                                                                        e.stopPropagation();
                                                                                        e.nativeEvent.stopImmediatePropagation();
                                                                                        const url = f.url;
                                                                                        if (url) {
                                                                                            // preview 엔드포인트로 브라우저 인라인 미리보기
                                                                                            const previewUrl = `/api/v1/preview?path=${encodeURIComponent(url)}`;
                                                                                            window.open(previewUrl, '_blank');
                                                                                        }
                                                                                    }}
                                                                                    sx={{
                                                                                        fontSize: '0.68rem',
                                                                                        height: 22,
                                                                                        cursor: 'pointer',
                                                                                        borderColor: '#3b82f6',
                                                                                        color: '#3b82f6',
                                                                                        '&:hover': { bgcolor: '#eff6ff' }
                                                                                    }}
                                                                                />
                                                                            ))}
                                                                        </Box>
                                                                    );
                                                                })()}
                                                            </Box>
                                                            <ChevronRightIcon color="action" />
                                                        </Stack>
                                                    </CardContent>
                                                </Card>

                                            );
                                        })}
                                        {hasMorePlans && (
                                            <Button
                                                variant="outlined"
                                                fullWidth
                                                onClick={() => fetchAllPlans({ append: true })}
                                                disabled={loadingMorePlans}
                                                sx={{ mt: 1, borderRadius: 2, bgcolor: '#fff' }}
                                            >
                                                {loadingMorePlans ? '불러오는 중...' : '더 보기'}
                                            </Button>
                                        )}
                                    </Stack>
                                )}
                            </Box>
                        ) : !selectedPlan ? (
                            <Box sx={{ textAlign: 'center', mt: 6 }}>
                                {loadingPlanDetail ? (
                                    <CircularProgress size={28} />
                                ) : (
                                    <Typography variant="body2" color="textSecondary">생산계획을 불러오지 못했습니다.</Typography>
                                )}
                            </Box>
                        ) : !showForm ? (
                            /* Step 2: Select Process from Plan */
                            <Box sx={{ pb: 8 }}>
                                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, px: 1 }}>
                                    <Typography variant="subtitle2" sx={{ color: '#475569', fontWeight: 600 }}>
                                        {selectedPlan.order?.order_no || selectedPlan.stock_production?.production_no} 상세 공정
                                    </Typography>
                                    <Button 
                                        size="small" 
                                        onClick={() => {
                                            const allValidItems = selectedPlan.items?.filter(it =>
                                                it.status !== 'COMPLETED' || (it.completed_quantity || 0) < (it.quantity || 0)
                                            ) || [];
                                            if (selectedItems.length === allValidItems.length) {
                                                setSelectedItems([]);
                                            } else {
                                                setSelectedItems(allValidItems);
                                            }
                                        }}
                                    >
                                        {(() => {
                                            const validCount = selectedPlan.items?.filter(it => it.status !== 'COMPLETED' || (it.completed_quantity || 0) < (it.quantity || 0)).length || 0;
                                            return validCount > 0 && selectedItems.length === validCount ? '전체 해제' : '전체 선택';
                                        })()}
                                    </Button>
                                </Box>
                                {(() => {
                                    const selectedPlanNote = selectedPlan.note !== null && selectedPlan.note !== undefined
                                        ? selectedPlan.note
                                        : (selectedPlan.order?.note || selectedPlan.stock_production_order?.note || selectedPlan.stock_production?.note || '');
                                    if (!selectedPlanNote.trim()) return null;
                                    return (
                                        <Box sx={{ mx: 1, mb: 1.5, px: 1.25, py: 0.75, bgcolor: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 1.5 }}>
                                            <Typography variant="caption" sx={{ color: '#b45309', fontSize: '0.78rem', fontWeight: 'bold', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                                📌 비고: {selectedPlanNote}
                                            </Typography>
                                        </Box>
                                    );
                                })()}
                                {(() => {
                                    const grouped = (selectedPlan.items || []).reduce((acc, item, index) => {
                                        const pId = item.product_id || `unknown_${index}`;
                                        if (!acc[pId]) {
                                            acc[pId] = {
                                                product: item.product,
                                                product_name: item.product?.name || item.product_name || `품목(${item.product_id || '?'})`,
                                                items: []
                                            };
                                        }
                                        acc[pId].items.push(item);
                                        return acc;
                                    }, {});

                                    return Object.values(grouped).map((group, groupIdx) => (
                                        <Box key={`group-${groupIdx}`} sx={{ mb: 2 }}>
                                            <Typography variant="body2" fontWeight="bold" color="primary" sx={{ px: 1, mb: 1, display: 'flex', alignItems: 'center' }}>
                                                <div style={{ width: 4, height: 14, backgroundColor: '#1976d2', marginRight: 8, borderRadius: 2 }} />
                                                품명: {group.product_name} 
                                                {group.product?.specification ? ` (${group.product?.specification})` : ''}
                                            </Typography>
                                            <Paper sx={{ borderRadius: 2, overflow: 'hidden' }}>
                                                <List disablePadding>
                                                    {group.items.sort((a,b) => a.sequence - b.sequence).map((item, idx, arr) => {
                                                        // 완료 상태여도 실적이 목표수량에 미달이면 활성화
                                                        const isCompleted = item.status === 'COMPLETED' && (item.completed_quantity || 0) >= (item.quantity || 0);
                                                        const isSelected = selectedItems.some(i => i.id === item.id);
                                                        return (
                                                            <React.Fragment key={item.id}>
                                                                <ListItemButton 
                                                                    disabled={isCompleted}
                                                                    onClick={() => {
                                                                        if (isSelected) {
                                                                            setSelectedItems(prev => prev.filter(i => i.id !== item.id));
                                                                        } else {
                                                                            setSelectedItems(prev => [...prev, item]);
                                                                        }
                                                                    }}
                                                                >
                                                                    <Checkbox 
                                                                        edge="start" 
                                                                        checked={isSelected} 
                                                                        disabled={isCompleted} 
                                                                        tabIndex={-1} 
                                                                        disableRipple 
                                                                        sx={{ p: 0.5, mr: 1 }}
                                                                    />
                                                                    <ListItemText
                                                                        primary={<>
                                                                            <Typography variant="caption" sx={{ color: '#666', mr: 1, fontSize: '0.7rem' }}>[{item.sequence}]</Typography>
                                                                            {item.process_name}
                                                                        </>}
                                                                        secondary={
                                                                            <Box>
                                                                                <Typography variant="caption" color="textSecondary" display="block">
                                                                                    실적: {item.completed_quantity || 0} / {item.quantity}
                                                                                </Typography>
                                                                                {item.note && (
                                                                                    <Typography
                                                                                        variant="caption"
                                                                                        display="block"
                                                                                        sx={{
                                                                                            mt: 0.25,
                                                                                            color: '#1e40af',
                                                                                            fontSize: '0.72rem',
                                                                                            whiteSpace: 'pre-wrap',
                                                                                            wordBreak: 'break-word',
                                                                                        }}
                                                                                    >
                                                                                        📝 {item.note}
                                                                                    </Typography>
                                                                                )}
                                                                            </Box>
                                                                        }
                                                                        primaryTypographyProps={{ fontWeight: 500 }}
                                                                        secondaryTypographyProps={{ component: 'div' }}
                                                                    />
                                                                    <Chip
                                                                        size="small"
                                                                        label={item.status}
                                                                        color={isCompleted ? 'success' : 'default'}
                                                                        variant="outlined"
                                                                    />
                                                                </ListItemButton>
                                                                {idx < arr.length - 1 && <Divider />}
                                                            </React.Fragment>
                                                        );
                                                    })}
                                                </List>
                                            </Paper>
                                        </Box>
                                    ));
                                })()}
                                
                                {/* Sticky Bottom Button */}
                                {selectedItems.length > 0 && (
                                    <Box sx={{ 
                                        position: 'sticky', 
                                        bottom: 0, 
                                        left: 0, 
                                        right: 0,
                                        p: 2, 
                                        bgcolor: 'background.paper', 
                                        borderTop: '1px solid #e0e0e0', 
                                        zIndex: 10,
                                        mt: 2
                                    }}>
                                        <Button 
                                            variant="contained" 
                                            fullWidth 
                                            size="large"
                                            onClick={() => {
                                                const initRecords = { ...itemRecords };
                                                selectedItems.forEach(item => {
                                                    if (!initRecords[item.id]) {
                                                        initRecords[item.id] = { good: bulkGoodQty || '', bad: bulkBadQty || '0' };
                                                    }
                                                });
                                                setItemRecords(initRecords);
                                                setShowForm(true);
                                                const params = new URLSearchParams(searchParams);
                                                params.set('step', 'form');
                                                setSearchParams(params, { replace: shouldReplaceExitGuard() });
                                            }}
                                            sx={{ py: 1.5, borderRadius: 2, fontWeight: 'bold' }}
                                        >
                                            작업일지등록
                                        </Button>
                                    </Box>
                                )}
                            </Box>
                        ) : (
                            /* Step 3: Registration Form */
                            <Box component={Paper} sx={{ p: 3, borderRadius: 2, boxShadow: '0 2px 8px rgba(0,0,0,0.1)' }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', mb: 3 }}>
                                    <IconButton
                                        onClick={() => {
                                            if (
                                                searchParams.get('step') === 'form' &&
                                                (window.history.state?.idx ?? 0) > 0
                                            ) {
                                                markProgrammaticPop();
                                                navigate(-1);
                                            } else {
                                                const params = new URLSearchParams(searchParams);
                                                params.delete('step');
                                                setSearchParams(params, { replace: true });
                                                setShowForm(false);
                                            }
                                        }}
                                        sx={{ mr: 1, ml: -1.5, color: '#111827' }}
                                    >
                                        <ArrowBackIcon />
                                    </IconButton>
                                    <Typography variant="subtitle1" fontWeight="bold" sx={{ color: '#111827' }}>실적 등록 ({selectedItems.length}개 공정)</Typography>
                                </Box>

                                <Stack spacing={3}>
                                    {/* Bulk Apply Section */}
                                    <Box sx={{ p: 2, backgroundColor: '#f8fafc', borderRadius: 2, border: '1px solid #e2e8f0' }}>
                                        <Typography variant="subtitle2" color="primary" fontWeight="bold" sx={{ mb: 2, display: 'flex', alignItems: 'center' }}>
                                            <CheckCircleIcon sx={{ fontSize: 18, mr: 0.5 }} /> 일괄 적용 수량
                                        </Typography>
                                        <Stack direction="row" spacing={2}>
                                            <TextField
                                                label="양품 수량"
                                                type="number"
                                                value={bulkGoodQty}
                                                onChange={e => {
                                                    const val = e.target.value;
                                                    setBulkGoodQty(val);
                                                    setItemRecords(prev => {
                                                        const next = { ...prev };
                                                        selectedItems.forEach(item => {
                                                            if (!next[item.id]) next[item.id] = { good: '', bad: '0' };
                                                            next[item.id].good = val;
                                                        });
                                                        return next;
                                                    });
                                                }}
                                                fullWidth
                                                variant="outlined"
                                                size="small"
                                            />
                                            <TextField
                                                label="불량 수량"
                                                type="number"
                                                value={bulkBadQty}
                                                onChange={e => {
                                                    const val = e.target.value;
                                                    setBulkBadQty(val);
                                                    setItemRecords(prev => {
                                                        const next = { ...prev };
                                                        selectedItems.forEach(item => {
                                                            if (!next[item.id]) next[item.id] = { good: '', bad: '0' };
                                                            next[item.id].bad = val;
                                                        });
                                                        return next;
                                                    });
                                                }}
                                                fullWidth
                                                variant="outlined"
                                                size="small"
                                            />
                                        </Stack>
                                    </Box>

                                    {/* Individual Process List */}
                                    <Box>
                                        <Typography variant="caption" color="textSecondary" fontWeight="bold" sx={{ mb: 1, display: 'block' }}>선택된 공정 개별 수량</Typography>
                                        <Stack spacing={1.5}>
                                            {selectedItems.map(item => (
                                                <Paper key={item.id} sx={{ p: 1.5, borderRadius: 2, border: '1px solid #e0e0e0', backgroundColor: '#fafafa' }} elevation={0}>
                                                    <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 1 }}>
                                                        <Typography variant="body2" fontWeight="bold">
                                                            <span style={{ color: '#666', marginRight: 4 }}>[{item.sequence}]</span>
                                                            {item.process_name}
                                                        </Typography>
                                                        <Typography variant="caption" color="primary" fontWeight="bold">
                                                            잔여: {Math.max(0, (item.quantity || 0) - (item.work_log_items || []).reduce((s, wl) => s + (wl.good_quantity || 0) + (wl.bad_quantity || 0), 0))}
                                                        </Typography>
                                                    </Box>
                                                    {item.note && (
                                                        <Box
                                                            sx={{
                                                                mb: 1,
                                                                px: 1.25,
                                                                py: 0.75,
                                                                bgcolor: '#eff6ff',
                                                                border: '1px solid #bfdbfe',
                                                                borderRadius: 1.5,
                                                            }}
                                                        >
                                                            <Typography
                                                                variant="caption"
                                                                sx={{
                                                                    color: '#1e3a8a',
                                                                    fontSize: '0.75rem',
                                                                    whiteSpace: 'pre-wrap',
                                                                    wordBreak: 'break-word',
                                                                }}
                                                            >
                                                                📝 작업내용: {item.note}
                                                            </Typography>
                                                        </Box>
                                                    )}
                                                    <Stack direction="row" spacing={1}>
                                                        <TextField
                                                            label="양품"
                                                            type="number"
                                                            value={itemRecords[item.id]?.good ?? ''}
                                                            onChange={e => {
                                                                const val = e.target.value;
                                                                setItemRecords(prev => ({
                                                                    ...prev,
                                                                    [item.id]: { ...prev[item.id], good: val }
                                                                }));
                                                            }}
                                                            fullWidth
                                                            variant="standard"
                                                            size="small"
                                                            InputProps={{ sx: { fontSize: '0.875rem' } }}
                                                        />
                                                        <TextField
                                                            label="불량"
                                                            type="number"
                                                            value={itemRecords[item.id]?.bad ?? ''}
                                                            onChange={e => {
                                                                const val = e.target.value;
                                                                setItemRecords(prev => ({
                                                                    ...prev,
                                                                    [item.id]: { ...prev[item.id], bad: val }
                                                                }));
                                                            }}
                                                            fullWidth
                                                            variant="standard"
                                                            size="small"
                                                            InputProps={{ sx: { fontSize: '0.875rem' } }}
                                                        />
                                                    </Stack>
                                                    {(() => {
                                                        const completedQty = (item.work_log_items || []).reduce((s, wl) => s + (wl.good_quantity || 0) + (wl.bad_quantity || 0), 0);
                                                        const remaining = Math.max(0, (item.quantity || 0) - completedQty);
                                                        const entering = parseInt(itemRecords[item.id]?.good || 0) + parseInt(itemRecords[item.id]?.bad || 0);
                                                        if (entering > 0 && entering > remaining) {
                                                            return (
                                                                <Alert severity="error" sx={{ mt: 0.5, py: 0.25, fontSize: '0.72rem', '& .MuiAlert-message': { py: 0 } }}>
                                                                    ⚠️ 잔량({remaining})을 {entering - remaining}개 초과
                                                                </Alert>
                                                            );
                                                        }
                                                        return null;
                                                    })()}

                                                    {/* 공정별 사진 첨부 */}
                                                    <Box sx={{ mt: 1 }}>
                                                        <Typography variant="caption" color="textSecondary" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                                            <PhotoCameraIcon sx={{ fontSize: 13 }} />
                                                            사진 ({(itemPhotos[item.id] || []).length}/5)
                                                        </Typography>
                                                        <Stack direction="row" spacing={0.5} flexWrap="wrap" sx={{ mt: 0.5 }}>
                                                            {(itemPhotos[item.id] || []).map((p, idx) => (
                                                                <Box key={idx} sx={{ position: 'relative', width: 52, height: 52 }}>
                                                                    <img
                                                                        src={URL.createObjectURL(p)}
                                                                        style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 6 }}
                                                                        alt="capture"
                                                                    />
                                                                    <IconButton
                                                                        size="small"
                                                                        sx={{ position: 'absolute', top: -6, right: -6, backgroundColor: '#fff', boxShadow: 1, p: 0.2 }}
                                                                        onClick={() => removePhoto(item.id, idx)}
                                                                    >
                                                                        <DeleteIcon sx={{ fontSize: 12 }} color="error" />
                                                                    </IconButton>
                                                                </Box>
                                                            ))}
                                                            {(itemPhotos[item.id] || []).length < 5 && (
                                                                <Button
                                                                    variant="outlined"
                                                                    component="label"
                                                                    sx={{ width: 52, height: 52, borderStyle: 'dashed', borderRadius: 1.5, minWidth: 0, p: 0 }}
                                                                    size="small"
                                                                >
                                                                    <PhotoCameraIcon sx={{ fontSize: 18 }} />
                                                                    <input
                                                                        type="file"
                                                                        accept="image/*"
                                                                        capture="environment"
                                                                        hidden
                                                                        multiple
                                                                        onChange={e => handlePhotoCapture(item.id, e)}
                                                                    />
                                                                </Button>
                                                            )}
                                                        </Stack>
                                                    </Box>
                                                </Paper>
                                            ))}
                                        </Stack>
                                    </Box>

                                    <Divider />

                                    <TextField
                                        label="등록일"
                                        type="date"
                                        value={workDate}
                                        onChange={e => setWorkDate(e.target.value)}
                                        fullWidth
                                        variant="outlined"
                                        size="small"
                                        InputLabelProps={{ shrink: true }}
                                    />
                                    <TextField
                                        label="작업 비고"
                                        multiline
                                        rows={2}
                                        value={note}
                                        onChange={e => setNote(e.target.value)}
                                        fullWidth
                                    />

                                    <Button
                                        variant="contained"
                                        size="large"
                                        startIcon={<SaveIcon />}
                                        fullWidth
                                        onClick={() => handleSaveLog()}
                                        disabled={loading}
                                        sx={{ py: 1.5, borderRadius: 2, fontWeight: 'bold' }}
                                    >
                                        {loading ? "처리 중..." : "실적 제출하기"}
                                    </Button>
                                </Stack>
                            </Box>
                        )}
                    </Box>
                    )}

                    {/* Tab 1: 작업지시 */}
                    {tab === 1 && (
                    <Box sx={{ p: 2 }}>
                        {/* 헤더: 내부작업 추가 & 새로고침 버튼 */}
                        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1.5 }}>
                            <Button
                                size="small"
                                variant="contained"
                                onClick={openInternalWorkModal}
                                sx={{ bgcolor: '#4caf50', '&:hover': { bgcolor: '#388e3c' }, borderRadius: 2, fontSize: '0.75rem', px: 1.5 }}
                            >
                                + 내부작업
                            </Button>
                            <Button
                                size="small"
                                variant="outlined"
                                onClick={() => fetchMyWorkOrders({ force: true })}
                                disabled={workOrderLoading}
                                startIcon={workOrderLoading ? <CircularProgress size={12} /> : <RefreshIcon fontSize="small" />}
                                sx={{ fontSize: '0.72rem', py: 0.4, px: 1.2 }}
                            >
                                {workOrderLoading ? '로딩중' : '새로고침'}
                            </Button>
                        </Stack>

                        {workOrderLoading ? (
                            <Box sx={{ textAlign: 'center', mt: 4 }}><CircularProgress size={28} /></Box>
                        ) : myWorkOrders.length === 0 ? (
                            <Box sx={{ textAlign: 'center', mt: 6, color: '#64748b' }}>
                                <WorkOrderIcon sx={{ fontSize: 52, opacity: 0.25, mb: 1 }} />
                                <Typography variant="body2" fontWeight={600}>배정된 작업지시가 없습니다.</Typography>
                                <Typography variant="caption" color="textSecondary" sx={{ display: 'block', mb: 2 }}>
                                    완료되지 않은 사내 공정이 배정되면 여기에 표시됩니다.
                                </Typography>
                                <Button
                                    size="small"
                                    variant="contained"
                                    onClick={openInternalWorkModal}
                                    sx={{ bgcolor: '#4caf50', '&:hover': { bgcolor: '#388e3c' }, borderRadius: 2, fontSize: '0.8rem', px: 2.5 }}
                                >
                                    + 내부작업 등록하기
                                </Button>
                            </Box>
                        ) : (
                            <Stack spacing={1.5}>
                                {myWorkOrders.map(wo => {
                                    const statusColor = {
                                        PLANNED: '#64748b',
                                        CONFIRMED: '#2563eb',
                                        IN_PROGRESS: '#f59e0b',
                                        PENDING: '#94a3b8',
                                    }[wo.status] || '#64748b';
                                    const statusLabel = {
                                        PLANNED: '계획',
                                        CONFIRMED: '확정',
                                        IN_PROGRESS: '진행중',
                                        PENDING: '대기',
                                    }[wo.status] || wo.status;

                                    const allFiles = [];
                                    // 1) 표준공정 도면/자료
                                    if (wo.std_proc_file) {
                                        allFiles.push({ name: '📐 공정 도면/자료', url: wo.std_proc_file });
                                    }
                                    // 2) 제품 도면 (생산제품관리 등록 도면) — JSON 배열 [{url, name}]
                                    if (wo.product?.drawing_file) {
                                        try {
                                            const drawingList = JSON.parse(wo.product.drawing_file);
                                            (Array.isArray(drawingList) ? drawingList : [drawingList]).forEach((d, di) => {
                                                const url = typeof d === 'string' ? d : d.url;
                                                const name = typeof d === 'string' ? `📐 제품도면 ${di + 1}` : (d.name || `📐 제품도면 ${di + 1}`);
                                                if (url) allFiles.push({ name: `📐 ${name}`, url });
                                            });
                                        } catch { /* 파싱 실패 시 무시 */ }
                                    }
                                    // 3) 생산관리시트 (계획 헤더 첨부)
                                    if (Array.isArray(wo.plan_files)) {
                                        wo.plan_files.forEach((f, idx) => {
                                            allFiles.push({ name: f.name || `📋 생산관리시트 ${idx + 1}`, url: f.url || f });
                                        });
                                    }
                                    // 4) 공정별 개별 첨부파일
                                    if (Array.isArray(wo.plan_item_files)) {
                                        wo.plan_item_files.forEach((f, idx) => {
                                            allFiles.push({ name: f.name || `📎 첨부파일 ${idx + 1}`, url: f.url || f });
                                        });
                                    }

                                    const isOverdue = wo.end_date && new Date(wo.end_date) < new Date() && wo.status !== 'COMPLETED';

                                    return (
                                        <Card key={wo.id} sx={{ borderRadius: 2, border: isOverdue ? '1.5px solid #ef4444' : '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
                                            <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                                                {/* 상단: 상태 뱃지 + 참조번호 */}
                                                <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.8 }}>
                                                    <Chip
                                                        label={statusLabel}
                                                        size="small"
                                                        sx={{ bgcolor: statusColor, color: '#fff', fontSize: '0.7rem', height: 20, fontWeight: 'bold' }}
                                                    />
                                                    <Typography variant="caption" sx={{ color: '#94a3b8', fontSize: '0.68rem' }}>
                                                        {wo.ref_no}
                                                    </Typography>
                                                </Stack>

                                                {/* 제품명 + 규격 */}
                                                <Typography variant="subtitle2" fontWeight="bold" sx={{ fontSize: '0.9rem', mb: 0.3 }}>
                                                    {wo.product?.name || '-'}
                                                    {wo.product?.specification && (
                                                        <Typography component="span" variant="caption" sx={{ ml: 0.5, color: '#64748b' }}>
                                                            ({wo.product.specification})
                                                        </Typography>
                                                    )}
                                                </Typography>

                                                {/* 공정명 + 순서 */}
                                                <Typography variant="body2" sx={{ color: '#1e40af', fontWeight: 'bold', fontSize: '0.82rem', mb: 0.3 }}>
                                                    🔧 {wo.process_name} (순서 {wo.sequence})
                                                </Typography>

                                                {/* 작업내용 (계획 note 또는 기본공정 비고) */}
                                                {wo.note && (
                                                    <Box
                                                        sx={{
                                                            mb: 0.8,
                                                            px: 1.25,
                                                            py: 0.75,
                                                            bgcolor: '#eff6ff',
                                                            border: '1px solid #bfdbfe',
                                                            borderRadius: 1.5,
                                                        }}
                                                    >
                                                        <Typography
                                                            variant="caption"
                                                            sx={{
                                                                color: '#1e3a8a',
                                                                fontSize: '0.75rem',
                                                                whiteSpace: 'pre-wrap',
                                                                wordBreak: 'break-word',
                                                            }}
                                                        >
                                                            📝 작업내용: {wo.note}
                                                        </Typography>
                                                    </Box>
                                                )}

                                                {/* 수량 + 납기 */}
                                                <Stack direction="row" spacing={1.5} sx={{ mb: 0.5 }}>
                                                    <Typography variant="caption" color="textSecondary">
                                                        수량: <strong>{wo.quantity} {wo.product?.unit || 'EA'}</strong>
                                                    </Typography>
                                                    {wo.delivery_date && (
                                                        <Typography variant="caption" sx={{ color: isOverdue ? '#ef4444' : '#475569', fontWeight: isOverdue ? 'bold' : 'normal' }}>
                                                            납기: {wo.delivery_date} {isOverdue && '⚠️'}
                                                        </Typography>
                                                    )}
                                                </Stack>

                                                {/* 계획일 */}
                                                {(wo.start_date || wo.end_date) && (
                                                    <Typography variant="caption" color="textSecondary" display="block" sx={{ mb: 0.8 }}>
                                                        계획: {wo.start_date || '?'} ~ {wo.end_date || '?'}
                                                    </Typography>
                                                )}

                                                {/* 수주/계획 비고 */}
                                                {wo.plan_note && (
                                                    <Box sx={{ mb: 0.8, px: 1.25, py: 0.6, bgcolor: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 1.5 }}>
                                                        <Typography variant="caption" sx={{ color: '#b45309', fontSize: '0.73rem', fontWeight: 'bold', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                                            📌 수주/계획 비고: {wo.plan_note}
                                                        </Typography>
                                                    </Box>
                                                )}

                                                {/* 첨부파일 */}
                                                {allFiles.length > 0 && (
                                                    <Box sx={{ mb: 1 }}>
                                                        {allFiles.map((f, idx) => (
                                                            <Chip
                                                                key={idx}
                                                                label={`📎 ${f.name}`}
                                                                size="small"
                                                                variant="outlined"
                                                                onClick={() => {
                                                                    const fileUrl = typeof f.url === 'string' ? f.url : f.url?.url;
                                                                    if (fileUrl) window.open(fileUrl, '_blank');
                                                                }}
                                                                sx={{ mr: 0.5, mb: 0.5, fontSize: '0.7rem', cursor: 'pointer', borderColor: '#3b82f6', color: '#3b82f6' }}
                                                            />
                                                        ))}
                                                    </Box>
                                                )}

                                                {/* 작업일지 등록 버튼 */}
                                                <Button
                                                    variant="contained"
                                                    size="small"
                                                    fullWidth
                                                    onClick={() => {
                                                        // 생산현황 탭으로 이동 후 해당 plan의 item 선택
                                                        const planId = wo.plan_id;
                                                        const itemId = wo.id;
                                                        setSearchParams(
                                                            { tab: 0, planId: String(planId), itemId: String(itemId) },
                                                            { replace: shouldReplaceExitGuard() }
                                                        );
                                                    }}
                                                    sx={{ mt: 0.5, bgcolor: '#1e40af', '&:hover': { bgcolor: '#1d4ed8' }, fontSize: '0.78rem', py: 0.5 }}
                                                >
                                                    ✅ 작업일지 등록
                                                </Button>
                                            </CardContent>
                                        </Card>
                                    );
                                })}
                            </Stack>
                        )}
                    </Box>
                    )}

                    {/* Tab 2: Performance (내 실적) */}
                    {tab === 2 && (
                    <Box sx={{ p: 2 }}>
                        {/* Filters & Summary (Apple Light Surface) */}
                        <Paper elevation={0} sx={{ p: 2, mb: 2, borderRadius: 3, bgcolor: '#ffffff', color: '#1d1d1f', border: '1px solid #e0e0e0' }}>
                            <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
                                <FormControl size="small" fullWidth sx={{ bgcolor: '#f5f5f7', borderRadius: 1.5 }}>
                                    <Select
                                        value={perfYear}
                                        onChange={e => { setPerfYear(e.target.value); setPerfVisibleCount(20); }}
                                        sx={{ color: '#1d1d1f', '& .MuiSelect-icon': { color: '#7a7a7a' } }}
                                    >
                                        {[2024, 2025, 2026].map(y => <MenuItem key={y} value={y}>{y}년</MenuItem>)}
                                    </Select>
                                </FormControl>
                                <FormControl size="small" fullWidth sx={{ bgcolor: '#f5f5f7', borderRadius: 1.5 }}>
                                    <Select
                                        value={perfMonth}
                                        onChange={e => { setPerfMonth(e.target.value); setPerfVisibleCount(20); }}
                                        sx={{ color: '#1d1d1f', '& .MuiSelect-icon': { color: '#7a7a7a' } }}
                                    >
                                        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <MenuItem key={m} value={m}>{m}월</MenuItem>)}
                                    </Select>
                                </FormControl>
                            </Stack>

                            {user.user_type === 'ADMIN' && (
                                <FormControl size="small" fullWidth sx={{ mb: 2, bgcolor: '#f5f5f7', borderRadius: 1.5 }}>
                                    <Select
                                        value={selectedWorker}
                                        onChange={e => { setSelectedWorker(e.target.value); setPerfVisibleCount(20); }}
                                        displayEmpty
                                        sx={{ color: '#1d1d1f', '& .MuiSelect-icon': { color: '#7a7a7a' } }}
                                    >
                                        <MenuItem value="ALL">전체 작업자</MenuItem>
                                        {staffList.map(s => <MenuItem key={s.id} value={s.id}>{s.name}</MenuItem>)}
                                    </Select>
                                </FormControl>
                            )}

                            <Box sx={{ py: 0.5 }}>
                                {user.user_type === 'ADMIN' && (
                                    <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.5 }}>
                                        <Box>
                                            <Typography variant="caption" sx={{ color: '#7a7a7a', display: 'block', fontWeight: 600 }}>
                                                {selectedWorker === 'ALL' ? '전체' : '선택'} 작업자 실적 합계
                                            </Typography>
                                            <Typography variant="h4" sx={{ fontWeight: 600, color: '#0066cc', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>
                                                {totalCost.toLocaleString()}원
                                            </Typography>
                                        </Box>
                                        <Button
                                            size="small"
                                            variant="contained"
                                            onClick={openInternalWorkModal}
                                            sx={{ bgcolor: '#0066cc', '&:hover': { bgcolor: '#0071e3' }, borderRadius: 999, fontSize: '0.75rem', px: 1.75, fontWeight: 600 }}
                                        >
                                            + 내부작업
                                        </Button>
                                    </Stack>
                                )}
                                {user.user_type !== 'ADMIN' && (
                                    <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ py: 0.5 }}>
                                        <Typography variant="h6" sx={{ fontWeight: 600, color: '#1d1d1f' }}>
                                            작업 실적 현황
                                        </Typography>
                                        <Button
                                            size="small"
                                            variant="contained"
                                            onClick={openInternalWorkModal}
                                            sx={{ bgcolor: '#0066cc', '&:hover': { bgcolor: '#0071e3' }, borderRadius: 999, fontSize: '0.75rem', px: 1.75, fontWeight: 600 }}
                                        >
                                            + 내부작업
                                        </Button>
                                    </Stack>
                                )}
                            </Box>
                        </Paper>

                        {/* Performance List */}
                        {user.user_type === 'ADMIN' ? (
                            <Stack spacing={2}>
                                {workerAggregates.map(agg => (
                                    <Accordion
                                        key={agg.id}
                                        disableGutters
                                        elevation={0}
                                        TransitionProps={{ unmountOnExit: true }}
                                        sx={{
                                            '&:before': { display: 'none' },
                                            borderRadius: 2.5,
                                            overflow: 'hidden',
                                            border: '1px solid #e0e0e0',
                                        }}
                                    >
                                        <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ bgcolor: '#fff', minHeight: 64 }}>
                                            <Stack direction="row" spacing={1.5} alignItems="center" sx={{ width: '100%' }}>
                                                <Avatar sx={{ bgcolor: '#3b82f6', width: 32, height: 32, fontSize: '0.8rem' }}>
                                                    {agg.name?.charAt(0)}
                                                </Avatar>
                                                <Box sx={{ flex: 1 }}>
                                                    <Typography variant="subtitle2" fontWeight="bold">
                                                        {agg.name} ({agg.role})
                                                    </Typography>
                                                    <Typography variant="caption" color="textSecondary">
                                                        {agg.count}건
                                                    </Typography>
                                                </Box>
                                                {user.user_type === 'ADMIN' && (
                                                    <Typography variant="subtitle2" fontWeight="bold" color="primary" sx={{ mr: 1 }}>
                                                        {agg.totalCost.toLocaleString()}원
                                                    </Typography>
                                                )}
                                            </Stack>
                                        </AccordionSummary>
                                        <AccordionDetails sx={{ p: 0, bgcolor: '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
                                            <Box sx={{ p: 1 }}>
                                                {groupedPerformance
                                                    .filter(group => group.items.some(item => item.worker_id === agg.id))
                                                    .map(group => (
                                                        <Box
                                                            key={group.id}
                                                            sx={{
                                                                p: 1.5,
                                                                mb: 1,
                                                                bgcolor: '#fff',
                                                                borderRadius: 1,
                                                                border: '1px solid #f1f5f9'
                                                            }}
                                                        >
                                                            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
                                                                <Typography variant="caption" fontWeight="bold" sx={{ color: '#475569' }}>
                                                                    {group.date}
                                                                </Typography>
                                                                {user.user_type === 'ADMIN' && (
                                                                    <Typography variant="caption" color="primary" fontWeight="bold">
                                                                        {group.items.filter(i => i.worker_id === agg.id).reduce((sum, i) => sum + calculateItemCost(i), 0).toLocaleString()}원
                                                                    </Typography>
                                                                )}
                                                            </Stack>
                                                            <Stack spacing={0.8}>
                                                                {group.items
                                                                    .filter(item => item.worker_id === agg.id)
                                                                    .map((item, idx) => {
                                                                        const isInternal = !item.plan_item_id && !item.plan_item;
                                                                        const canModify = user.user_type === 'ADMIN' || Number(item.worker_id) === Number(user?.id);
                                                                        return (
                                                                            <Box key={item.id || idx} sx={{ pl: 1, borderLeft: isInternal ? '2px solid #4caf50' : '2px solid #cbd5e1', bgcolor: isInternal ? '#f1f8e9' : 'transparent', borderRadius: '0 2px 2px 0', py: 0.2 }}>
                                                                                <Stack direction="row" justifyContent="space-between" alignItems="flex-start">
                                                                                    <Box sx={{ flex: 1, minWidth: 0 }}>
                                                                                        <Typography variant="caption" display="block" sx={{ fontSize: '0.75rem', color: isInternal ? '#2e7d32' : 'inherit', fontWeight: isInternal ? 'bold' : 'normal' }}>
                                                                                            {isInternal ? '🔧 내부작업' : item.plan_item?.process_name}
                                                                                        </Typography>
                                                                                        <Typography variant="caption" color="textSecondary" sx={{ fontSize: '0.7rem' }}>
                                                                                            {isInternal ? (item.note || '-') : (
                                                                                                <>
                                                                                                    {item.plan_item?.product?.name}
                                                                                                    {item.plan_item?.product?.specification && ` (${item.plan_item.product.specification})`}
                                                                                                </>
                                                                                            )}
                                                                                            {' '}• {item.good_quantity}개
                                                                                        </Typography>
                                                                                        {!isInternal && (item.plan_item?.note || item.note) && (
                                                                                            <Typography
                                                                                                variant="caption"
                                                                                                display="block"
                                                                                                sx={{
                                                                                                    mt: 0.2,
                                                                                                    fontSize: '0.68rem',
                                                                                                    color: '#1e40af',
                                                                                                    whiteSpace: 'pre-wrap',
                                                                                                    wordBreak: 'break-word',
                                                                                                }}
                                                                                            >
                                                                                                📝 {item.plan_item?.note || item.note}
                                                                                            </Typography>
                                                                                        )}
                                                                                    </Box>
                                                                                    {canModify && item.id && (
                                                                                        <Stack direction="row" spacing={0.25} sx={{ ml: 0.5, flexShrink: 0 }}>
                                                                                            <IconButton
                                                                                                size="small"
                                                                                                aria-label="수정"
                                                                                                onClick={(e) => {
                                                                                                    e.stopPropagation();
                                                                                                    setEditingPerfItem({
                                                                                                        id: item.id,
                                                                                                        isInternal,
                                                                                                        good_quantity: item.good_quantity ?? 0,
                                                                                                        bad_quantity: item.bad_quantity ?? 0,
                                                                                                        note: item.note || '',
                                                                                                        title: isInternal ? '내부작업' : (item.plan_item?.process_name || '생산실적'),
                                                                                                    });
                                                                                                }}
                                                                                                sx={{ p: 0.3, color: '#2563eb' }}
                                                                                            >
                                                                                                <EditIcon sx={{ fontSize: 16 }} />
                                                                                            </IconButton>
                                                                                            <IconButton
                                                                                                size="small"
                                                                                                aria-label="삭제"
                                                                                                color="error"
                                                                                                onClick={(e) => { e.stopPropagation(); handleDeleteWorkLogItem(item.id); }}
                                                                                                sx={{ p: 0.3 }}
                                                                                            >
                                                                                                <DeleteOutlineIcon sx={{ fontSize: 16 }} />
                                                                                            </IconButton>
                                                                                        </Stack>
                                                                                    )}
                                                                                </Stack>
                                                                            </Box>
                                                                        );
                                                                    })}

                                                            </Stack>
                                                        </Box>
                                                    ))}
                                            </Box>
                                        </AccordionDetails>
                                    </Accordion>
                                ))}
                                {workerAggregates.length === 0 && (
                                    <Box sx={{ textAlign: 'center', mt: 4, color: 'textSecondary' }}>
                                        <BarChartIcon sx={{ fontSize: 48, opacity: 0.2, mb: 1 }} />
                                        <Typography variant="body2">기록된 실적이 없습니다.</Typography>
                                    </Box>
                                )}
                            </Stack>
                        ) : (
                            /* Detailed List View (Mine) */
                            <Box>
                                {loading && groupedPerformance.length === 0 ? (
                                    <Box sx={{ textAlign: 'center', mt: 4 }}><CircularProgress size={24} /></Box>
                                ) : (
                                    <Stack spacing={1.5}>
                                        {groupedPerformance.slice(0, perfVisibleCount).map(group => (
                                            <Card key={group.id} sx={{ borderRadius: 2 }}>
                                                <ListItemButton
                                                    onClick={() => setExpandedLogId(expandedLogId === group.id ? null : group.id)}
                                                    sx={{ p: 2, flexDirection: 'column', alignItems: 'flex-start' }}
                                                >
                                                    <Stack direction="row" justifyContent="space-between" width="100%" alignItems="center">
                                                        <Box>
                                                            <Typography variant="subtitle1" fontWeight="bold">
                                                                {group.date}
                                                            </Typography>
                                                            <Typography variant="caption" color="textSecondary">
                                                                {group.items.length}건의 작업
                                                            </Typography>
                                                        </Box>
                                                        <Stack direction="row" alignItems="center" spacing={1}>
                                                            {user.user_type === 'ADMIN' && (
                                                                <Typography variant="subtitle1" fontWeight="bold" color="primary">
                                                                    {group.totalCost.toLocaleString()}원
                                                                </Typography>
                                                            )}
                                                            <ExpandMoreIcon sx={{ transform: expandedLogId === group.id ? 'rotate(180deg)' : 'none', transition: '0.2s' }} />
                                                        </Stack>
                                                    </Stack>

                                                    {expandedLogId === group.id && (
                                                        <Box sx={{ width: '100%', mt: 2, pt: 2, borderTop: '1px solid #eee' }}>
                                                        {group.items.map(item => {
                                                                const isInternal = !item.plan_item_id && !item.plan_item;
                                                                const canModify = user.user_type === 'ADMIN' || Number(item.worker_id) === Number(user?.id);
                                                                return (
                                                                    <Box key={item.id} sx={{
                                                                        mb: 1.5, p: 1,
                                                                        borderLeft: isInternal ? '3px solid #4caf50' : '3px solid #3b82f6',
                                                                        borderRadius: '0 4px 4px 0',
                                                                        bgcolor: isInternal ? '#f1f8e9' : '#f8faff',
                                                                    }}>
                                                                        <Stack direction="row" justifyContent="space-between" alignItems="flex-start">
                                                                            <Box sx={{ flex: 1 }}>
                                                                                {isInternal ? (
                                                                                    <>
                                                                                        <Typography variant="body2" fontWeight="bold" sx={{ color: '#2e7d32' }}>
                                                                                            🔧 내부작업
                                                                                        </Typography>
                                                                                        <Typography variant="caption" display="block" color="textSecondary">
                                                                                            {item.note || '-'} • {item.good_quantity}개
                                                                                        </Typography>
                                                                                    </>
                                                                                ) : (
                                                                                    <>
                                                                                        <Typography variant="body2" fontWeight="bold">{item.plan_item?.process_name}</Typography>
                                                                                        <Typography variant="caption" display="block" color="textSecondary">
                                                                                            {item.plan_item?.product?.name}
                                                                                            {item.plan_item?.product?.specification && ` (${item.plan_item.product.specification})`}
                                                                                        </Typography>
                                                                                        {(item.plan_item?.note || item.note) && (
                                                                                            <Typography
                                                                                                variant="caption"
                                                                                                display="block"
                                                                                                sx={{
                                                                                                    mt: 0.25,
                                                                                                    fontSize: '0.7rem',
                                                                                                    color: '#1e40af',
                                                                                                    whiteSpace: 'pre-wrap',
                                                                                                    wordBreak: 'break-word',
                                                                                                }}
                                                                                            >
                                                                                                📝 {item.plan_item?.note || item.note}
                                                                                            </Typography>
                                                                                        )}
                                                                                        <Stack direction="row" justifyContent="space-between" sx={{ mt: 0.5 }}>
                                                                                            <Typography variant="caption">
                                                                                                수량: {item.good_quantity} (불량: {item.bad_quantity})
                                                                                            </Typography>
                                                                                            {user.user_type === 'ADMIN' && (
                                                                                                <Typography variant="caption" fontWeight="bold">
                                                                                                    {calculateItemCost(item).toLocaleString()}원
                                                                                                </Typography>
                                                                                            )}
                                                                                        </Stack>
                                                                                    </>
                                                                                )}
                                                                            </Box>
                                                                            {canModify && item.id && (
                                                                                <Stack direction="row" spacing={0.25} sx={{ ml: 1, flexShrink: 0 }}>
                                                                                    <IconButton
                                                                                        size="small"
                                                                                        aria-label="수정"
                                                                                        onClick={(e) => {
                                                                                            e.stopPropagation();
                                                                                            setEditingPerfItem({
                                                                                                id: item.id,
                                                                                                isInternal,
                                                                                                good_quantity: item.good_quantity ?? 0,
                                                                                                bad_quantity: item.bad_quantity ?? 0,
                                                                                                note: item.note || '',
                                                                                                title: isInternal ? '내부작업' : (item.plan_item?.process_name || '생산실적'),
                                                                                            });
                                                                                        }}
                                                                                        sx={{ p: 0.3, color: '#2563eb' }}
                                                                                    >
                                                                                        <EditIcon fontSize="small" />
                                                                                    </IconButton>
                                                                                    <IconButton
                                                                                        size="small"
                                                                                        aria-label="삭제"
                                                                                        color="error"
                                                                                        onClick={(e) => { e.stopPropagation(); handleDeleteWorkLogItem(item.id); }}
                                                                                        sx={{ p: 0.3 }}
                                                                                    >
                                                                                        <DeleteOutlineIcon fontSize="small" />
                                                                                    </IconButton>
                                                                                </Stack>
                                                                            )}
                                                                        </Stack>
                                                                    </Box>
                                                                );
                                                            })}

                                                        </Box>
                                                    )}
                                                </ListItemButton>
                                            </Card>
                                        ))}
                                        {groupedPerformance.length > perfVisibleCount && (
                                            <Button
                                                fullWidth
                                                variant="outlined"
                                                onClick={() => setPerfVisibleCount(c => c + 20)}
                                                sx={{ borderRadius: 2, borderColor: '#d2d2d7', color: '#1d1d1f', bgcolor: '#ffffff' }}
                                            >
                                                더 보기 (남은 {groupedPerformance.length - perfVisibleCount}건)
                                            </Button>
                                        )}
                                        {groupedPerformance.length === 0 && (
                                            <Typography sx={{ textAlign: 'center', mt: 4, color: 'textSecondary' }}>
                                                해당 기간의 실적 데이터가 없습니다.
                                            </Typography>
                                        )}
                                    </Stack>
                                )}
                            </Box>
                        )}
                    </Box>
                    )}

                    {/* Tab 3: Approval (전자결재) */}
                    {tab === 3 && (
                    <Box sx={{ p: 2, bgcolor: '#f5f5f7', minHeight: 'calc(100vh - 112px)' }}>
                        <Stack direction="row" spacing={1} sx={{ mb: 2, pr: 2, overflowX: 'auto', flexWrap: 'nowrap', pb: 1, '&::-webkit-scrollbar': { display: 'none' } }}>
                            {[
                                { id: 'ALL', label: '전체' },
                                { id: 'MY_WAITING', label: '기안대기' },
                                { id: 'MY_COMPLETED', label: '결재완료' },
                                { id: 'MY_REJECTED', label: '반려문서' },
                                { id: 'WAITING_FOR_ME', label: '나의결재대기', badge: waitingCount }
                            ].map(m => (
                                <Badge
                                    key={m.id}
                                    badgeContent={m.badge || 0}
                                    color="error"
                                    invisible={!m.badge || m.badge === 0}
                                    sx={{ flexShrink: 0, '& .MuiBadge-badge': { fontSize: '9px', height: 16, minWidth: 16 } }}
                                >
                                    <Chip
                                        label={m.label}
                                        onClick={() => setViewMode(m.id)}
                                        color={viewMode === m.id ? "primary" : "default"}
                                        variant={viewMode === m.id ? "filled" : "outlined"}
                                        size="small"
                                        sx={{ flexShrink: 0 }}
                                    />
                                </Badge>
                            ))}
                        </Stack>

                        <Button
                            fullWidth
                            variant="contained"
                            startIcon={<AddIcon />}
                            onClick={() => {
                                setSelectedDocType('LEAVE_REQUEST');
                                const today = new Date().toISOString().split('T')[0];
                                setDocFormData({
                                    date: today,
                                    request_date: today,
                                    draft_date: today,
                                    staff_no: user?.staff_no || '',
                                    dept: user?.department || '',
                                    role: user?.role || '',
                                });
                                setEditingDocId(null);
                                handleNewDraft();
                            }}
                            sx={{ mb: 2, borderRadius: 2, py: 1.5, fontWeight: 'bold' }}
                        >
                            신규 문서 기안
                        </Button>

                        {loading ? (
                            <Box sx={{ textAlign: 'center', mt: 4 }}><CircularProgress size={24} /></Box>
                        ) : (
                            <Stack spacing={1.5}>
                                {approvalDocs.map(doc => (
                                    <Card
                                        key={doc.id}
                                        sx={{
                                            borderRadius: 2,
                                            borderLeft: `4px solid ${STATUS_MAP[doc.status]?.color}`,
                                            boxShadow: '0 2px 4px rgba(0,0,0,0.05)'
                                        }}
                                        onClick={() => handleDocClick(doc)}
                                    >
                                        <CardContent sx={{ p: 2 }}>
                                            <Stack direction="row" justifyContent="space-between" alignItems="flex-start">
                                                <Box sx={{ flex: 1 }}>
                                                    <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.5 }}>
                                                        <Typography variant="caption" sx={{ color: DOC_TYPES[doc.doc_type]?.color, fontWeight: 'bold' }}>
                                                            {DOC_TYPES[doc.doc_type]?.label}
                                                        </Typography>
                                                        <Typography variant="caption" color="textSecondary">•</Typography>
                                                        <Typography variant="caption" color="textSecondary">
                                                            {doc.created_at?.includes('T') ? doc.created_at.split('T')[0] : (doc.created_at || '')}
                                                        </Typography>
                                                    </Stack>
                                                    <Typography variant="body1" sx={{ mb: 0.5, fontWeight: 900, color: '#1a202c', lineHeight: 1.2 }}>
                                                        {doc.title}
                                                    </Typography>
                                                    <Typography variant="caption" color="textSecondary" sx={{ display: 'block' }}>
                                                        기안자: {doc.author?.name} ({doc.author?.role})
                                                    </Typography>
                                                </Box>
                                                <Chip
                                                    label={STATUS_MAP[doc.status]?.label}
                                                    size="small"
                                                    sx={{
                                                        height: 22,
                                                        fontSize: '10px',
                                                        fontWeight: 'bold',
                                                        backgroundColor: `${STATUS_MAP[doc.status]?.color}20`,
                                                        color: STATUS_MAP[doc.status]?.color,
                                                        border: `1px solid ${STATUS_MAP[doc.status]?.color}50`
                                                    }}
                                                />
                                            </Stack>
                                        </CardContent>
                                    </Card>
                                ))}
                                {approvalDocs.length === 0 && (
                                    <Box sx={{ mt: 8, textAlign: 'center', color: 'textSecondary' }}>
                                        <DescriptionIcon sx={{ fontSize: 48, opacity: 0.2, mb: 1 }} />
                                        <Typography variant="body2">해당하는 문서가 없습니다.</Typography>
                                    </Box>
                                )}
                                {hasMoreApprovals && (
                                    <Button
                                        variant="outlined"
                                        fullWidth
                                        onClick={() => fetchApprovalDocs({ append: true })}
                                        disabled={loadingMoreApprovals}
                                        sx={{ mt: 1, borderRadius: 2, bgcolor: '#fff' }}
                                    >
                                        {loadingMoreApprovals ? '불러오는 중...' : '더 보기'}
                                    </Button>
                                )}
                            </Stack>
                        )}
                    </Box>
                    )}
                </Box>
            </Box >

            {/* Bottom Nav was removed (now handled by MobileLayout) */}

            {/* Conflict Dialog */}
            < Dialog open={conflictOpen} onClose={() => setConflictOpen(false)}>
                <DialogTitle>일지 중복 감지</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        해당 날짜에 이미 등록된 작업일지가 있습니다.<br /><br />
                        <b>[합치기]</b>: 기존 일지에 현재 내역을 추가합니다.<br />
                        <b>[덮어쓰기]</b>: 기존 일지를 삭제하고 현재 내역으로 새로 등록합니다.
                    </DialogContentText>
                </DialogContent>
                <DialogActions sx={{ flexDirection: 'column', p: 2, gap: 1 }}>
                    <Button variant="contained" fullWidth onClick={() => handleSaveLog("MERGE")}>기존 일지에 합치기</Button>
                    <Button variant="outlined" color="error" fullWidth onClick={() => handleSaveLog("REPLACE")}>기존 일지 삭제 후 새로 등록</Button>
                    <Button variant="text" fullWidth onClick={() => setConflictOpen(false)}>취소</Button>
                </DialogActions>
            </Dialog >

            {/* Create Doc Modal (Mobile optimized) */}
            < Dialog fullScreen open={showCreateModal} onClose={() => closeModals(true)}>
                <AppBar sx={{ position: 'relative', bgcolor: '#fff', color: '#000' }}>
                    <Toolbar size="small">
                        <IconButton edge="start" color="inherit" onClick={() => closeModals(true)}>
                            <CloseIcon />
                        </IconButton>
                        <Typography sx={{ ml: 2, flex: 1, fontWeight: 'bold' }}>
                            {editingDocId ? "문서 수정" : "신규 문서 기안"}
                        </Typography>
                        <Button color="primary" onClick={handleCreateApproval} disabled={loading} sx={{ fontWeight: 'bold' }}>
                            {editingDocId ? "수정" : "기안"}
                        </Button>
                    </Toolbar>
                </AppBar>
                <Box sx={{ p: 2, bgcolor: '#f8f9fa', minHeight: '100%' }}>
                    {!editingDocId && (
                        <Paper sx={{ p: 2, mb: 2, borderRadius: 2 }}>
                            <Typography variant="subtitle2" gutterBottom fontWeight="bold">문서 종류 선택</Typography>
                            <Stack direction="row" spacing={1} sx={{ overflowX: 'auto', pb: 1, '&::-webkit-scrollbar': { display: 'none' } }}>
                                {Object.entries(CREATE_DOC_TYPES).map(([key, info]) => (
                                    <Chip
                                        key={key}
                                        label={info.label}
                                        onClick={() => {
                                            setSelectedDocType(key);
                                            const today = new Date().toISOString().split('T')[0];
                                            setDocFormData({
                                                date: today,
                                                request_date: today,
                                                draft_date: today,
                                                staff_no: user?.staff_no || '',
                                                dept: user?.department || '',
                                                role: user?.role || '',
                                            });
                                        }}
                                        color={selectedDocType === key ? "primary" : "default"}
                                        variant={selectedDocType === key ? "filled" : "outlined"}
                                        size="small"
                                        sx={{ flexShrink: 0 }}
                                    />
                                ))}
                            </Stack>
                        </Paper>
                    )}

                    {!editingDocId && (
                        <Paper
                            sx={{
                                p: 1.5,
                                mb: 2,
                                borderRadius: 2,
                                border: '1px solid',
                                borderColor: (!mobileLinesLoading && (mobileLinesError || mobileApprovalLines.length === 0)) ? 'error.light' : 'divider',
                                bgcolor: (!mobileLinesLoading && (mobileLinesError || mobileApprovalLines.length === 0)) ? '#fef2f2' : 'background.paper',
                            }}
                        >
                            {mobileLinesLoading ? (
                                <Typography variant="caption" color="text.secondary">결재선 확인 중...</Typography>
                            ) : mobileApprovalLines.length > 0 ? (
                                <Typography variant="caption" sx={{ color: 'text.primary', fontWeight: 600 }}>
                                    결재선: {mobileApprovalLines.map(l => `${l.approver?.role || ''} ${l.approver?.name || ''}`.trim()).join(' → ')}
                                </Typography>
                            ) : (
                                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
                                    <Typography variant="caption" sx={{ color: '#b91c1c', fontWeight: 600 }}>
                                        {mobileLinesError || '설정된 결재선이 없어 기안할 수 없습니다. 관리자에게 문의하세요.'}
                                    </Typography>
                                    <Button
                                        size="small"
                                        variant="outlined"
                                        color="error"
                                        onClick={() => fetchMobileApprovalLines(selectedDocType, 1)}
                                        sx={{ flexShrink: 0, fontSize: '0.7rem', py: 0.25, px: 1 }}
                                    >
                                        다시 조회
                                    </Button>
                                </Box>
                            )}
                        </Paper>
                    )}

                    <Paper sx={{ p: 2, borderRadius: 2 }}>
                        {selectedDocType === 'LEAVE_REQUEST' && (
                            <Stack spacing={2}>
                                <TextField label="시작일" type="date" fullWidth size="small" value={docFormData.start_date || ''} InputLabelProps={{ shrink: true }} onChange={e => setDocFormData({ ...docFormData, start_date: e.target.value })} />
                                <TextField label="종료일" type="date" fullWidth size="small" value={docFormData.end_date || ''} InputLabelProps={{ shrink: true }} onChange={e => setDocFormData({ ...docFormData, end_date: e.target.value })} />
                                
                                <Box>
                                    <Typography variant="caption" color="textSecondary" fontWeight="bold">휴가 종류</Typography>
                                    <RadioGroup 
                                        value={docFormData.vacation_type === '반차' ? (docFormData.half_day_type === '오전' ? '오전 반차' : '오후 반차') : (docFormData.vacation_type || '연차')} 
                                        onChange={e => {
                                            const val = e.target.value;
                                            let newData = { ...docFormData };
                                            if (val === '오전 반차') {
                                                newData.vacation_type = '반차';
                                                newData.half_day_type = '오전';
                                            } else if (val === '오후 반차') {
                                                newData.vacation_type = '반차';
                                                newData.half_day_type = '오후';
                                            } else {
                                                newData.vacation_type = val;
                                                delete newData.half_day_type;
                                            }
                                            setDocFormData(newData);
                                        }}
                                    >
                                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 1 }}>
                                            <FormControlLabel value="연차" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>연차</Typography>} />
                                            <FormControlLabel value="오전 반차" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>오전 반차</Typography>} />
                                            <FormControlLabel value="오후 반차" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>오후 반차</Typography>} />
                                            <FormControlLabel value="경조휴가" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>경조휴가</Typography>} />
                                            <FormControlLabel value="병가" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>병가</Typography>} />
                                            <FormControlLabel value="기타" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>기타</Typography>} />
                                        </Box>
                                    </RadioGroup>
                                </Box>
                                {(() => {
                                    const sDate = docFormData.start_date;
                                    const eDate = docFormData.end_date || sDate;
                                    const vType = docFormData.vacation_type || '연차';
                                    let days = 0;
                                    if (vType.includes('반차')) {
                                        days = 0.5;
                                    } else if (sDate && eDate) {
                                        const start = new Date(sDate);
                                        const end = new Date(eDate);
                                        if (end >= start) {
                                            days = Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24)) + 1;
                                        }
                                    }
                                    if (days > 0) return (
                                        <Box sx={{ p: 1, bgcolor: '#e0f2f1', borderRadius: 1, textAlign: 'center' }}>
                                            <Typography variant="body2" color="primary" fontWeight="bold">계산된 기간: {days}일</Typography>
                                        </Box>
                                    );
                                    return null;
                                })()}
                                <TextField label="사유" multiline rows={4} fullWidth size="small" value={docFormData.vacation_reason || ''} onChange={e => setDocFormData({ ...docFormData, vacation_reason: e.target.value })} />
                            </Stack>
                        )}
                        {selectedDocType === 'EARLY_LEAVE' && (() => {
                            const startOptions = generateHalfHourOptions({
                                startTime: workStartTime,
                                endTime: workEndTime,
                                includeStart: true,
                                includeEnd: false,
                            });
                            const currentLeave = normalizeTimeHHMM(docFormData.leave_time || docFormData.time || '');
                            const validLeave = startOptions.includes(currentLeave) ? currentLeave : '';
                            const returnOptions = generateHalfHourOptions({
                                startTime: validLeave || workStartTime,
                                endTime: workEndTime,
                                includeStart: false,
                                includeEnd: true,
                            });
                            const currentReturn = normalizeTimeHHMM(docFormData.return_time || docFormData.end_time || '');
                            const validReturn = returnOptions.includes(currentReturn) ? currentReturn : '';

                            return (
                            <Stack spacing={2}>
                                <TextField label="일자" type="date" fullWidth size="small" value={docFormData.date || ''} InputLabelProps={{ shrink: true }} onChange={e => setDocFormData({ ...docFormData, date: e.target.value })} />
                                <Box>
                                    <Typography variant="caption" color="textSecondary" fontWeight="bold">구분</Typography>
                                    <RadioGroup 
                                        row
                                        value={docFormData.leave_type || '조퇴'} 
                                        onChange={e => {
                                            const nextType = e.target.value;
                                            setDocFormData({
                                                ...docFormData,
                                                leave_type: nextType,
                                                ...(nextType === '조퇴' ? { return_time: '' } : {}),
                                            });
                                        }}
                                    >
                                        <FormControlLabel value="조퇴" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>조퇴</Typography>} />
                                        <FormControlLabel value="외출" control={<Radio size="small" />} label={<Typography sx={{ fontSize: '13px' }}>외출</Typography>} />
                                    </RadioGroup>
                                </Box>
                                <TextField
                                    select
                                    label={docFormData.leave_type === '외출' ? '시작 시간' : '나가는 시간'}
                                    fullWidth
                                    size="small"
                                    value={validLeave}
                                    InputLabelProps={{ shrink: true }}
                                    onChange={e => {
                                        const newLeave = e.target.value;
                                        const next = { ...docFormData, leave_time: newLeave };
                                        if (docFormData.leave_type === '외출') {
                                            const newMin = timeToMinutes(newLeave);
                                            const retMin = timeToMinutes(currentReturn);
                                            const weMin = timeToMinutes(workEndTime);
                                            if (!currentReturn || newMin === null || retMin === null || retMin <= newMin || (weMin !== null && retMin > weMin)) {
                                                next.return_time = '';
                                            }
                                        }
                                        setDocFormData(next);
                                    }}
                                >
                                    <MenuItem value="">선택</MenuItem>
                                    {startOptions.map(t => (
                                        <MenuItem key={t} value={t}>{t}</MenuItem>
                                    ))}
                                </TextField>
                                {docFormData.leave_type === '외출' && (
                                    <TextField
                                        select
                                        label="종료(복귀) 시간"
                                        fullWidth
                                        size="small"
                                        value={validReturn}
                                        InputLabelProps={{ shrink: true }}
                                        onChange={e => setDocFormData({ ...docFormData, return_time: e.target.value })}
                                    >
                                        <MenuItem value="">선택</MenuItem>
                                        {returnOptions.map(t => (
                                            <MenuItem key={t} value={t}>{t}</MenuItem>
                                        ))}
                                    </TextField>
                                )}
                                <Typography variant="caption" color="text.secondary">
                                    근무시간({workStartTime}~{workEndTime}) 내 30분 단위 선택
                                </Typography>
                                {(() => {
                                    const startTime = docFormData.leave_time;
                                    const endTime = docFormData.return_time;
                                    const type = docFormData.leave_type || '조퇴';
                                    const toMin = (t) => { const [h2, m2] = t.split(':').map(Number); return h2 * 60 + m2; };
                                    const netMin = (s, e) => {
                                        if (e < s) e += 1440;
                                        const overlap = Math.max(0, Math.min(e, 780) - Math.max(s, 720));
                                        return Math.max(0, (e - s) - overlap);
                                    };
                                    if (startTime) {
                                        let h = 0;
                                        let lunchDeducted = false;
                                        const startMin = toMin(startTime);
                                        if (type === '외출' && endTime) {
                                            const endMin = toMin(endTime);
                                            const raw = (endMin < startMin ? endMin + 1440 : endMin) - startMin;
                                            const net = netMin(startMin, endMin);
                                            lunchDeducted = net < raw;
                                            h = parseFloat((net / 60).toFixed(1));
                                        } else if (type === '조퇴') {
                                            const workEndMin = toMin(workEndTime);
                                            const raw = workEndMin - startMin;
                                            const net = netMin(startMin, workEndMin);
                                            lunchDeducted = net < raw;
                                            h = parseFloat((net / 60).toFixed(1));
                                        }
                                        if (h > 0) return (
                                            <Box sx={{ p: 1, bgcolor: '#f3e5f5', borderRadius: 1, textAlign: 'center' }}>
                                                <Typography variant="body2" color="secondary" fontWeight="bold">계산된 시간: {h}시간</Typography>
                                                {lunchDeducted && <Typography variant="caption" color="textSecondary">(점심시간 12:00~13:00 제외)</Typography>}
                                            </Box>
                                        );
                                    }
                                    return null;
                                })()}
                                <TextField label="사유" multiline rows={4} fullWidth size="small" value={docFormData.leave_reason || ''} onChange={e => setDocFormData({ ...docFormData, leave_reason: e.target.value })} />
                            </Stack>
                            );
                        })()}
                        {selectedDocType === 'CONSUMABLES_PURCHASE' && (
                            <Stack spacing={2}>
                                {(() => {
                                    const items = Array.isArray(docFormData.items) ? docFormData.items : [{ product_name: '', manufacturer: '', spec: '', unit: 'EA', quantity: 1, partner_name: '', remarks: '' }];
                                    
                                    const updateItems = (newItems) => {
                                        setDocFormData({ ...docFormData, items: newItems });
                                    };

                                    return (
                                        <>
                                            {items.map((item, idx) => (
                                                <Paper key={idx} variant="outlined" sx={{ p: 1.5, borderRadius: 2, position: 'relative', bgcolor: '#fff' }}>
                                                    <Stack spacing={1.5}>
                                                        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                                            <Typography variant="caption" fontWeight="bold" color="primary">품목 {idx + 1}</Typography>
                                                            {items.length > 1 && (
                                                                <IconButton size="small" color="error" onClick={() => updateItems(items.filter((_, i) => i !== idx))}>
                                                                    <DeleteIcon fontSize="small" />
                                                                </IconButton>
                                                            )}
                                                        </Box>
                                                        {/* 품명 자동완성 입력 */}
                                                        <Box sx={{ position: 'relative' }}>
                                                            <TextField
                                                                label="품명 (용도)"
                                                                fullWidth
                                                                size="small"
                                                                value={consumableSearch[idx] !== undefined ? consumableSearch[idx] : (item.product_name || '')}
                                                                onChange={e => {
                                                                    const val = e.target.value;
                                                                    setConsumableSearch(prev => ({ ...prev, [idx]: val }));
                                                                    setConsumableDropdownOpen(prev => ({ ...prev, [idx]: val.length > 0 }));
                                                                    // 직접 입력도 반영
                                                                    const next = [...items];
                                                                    next[idx].product_name = val;
                                                                    updateItems(next);
                                                                }}
                                                                onFocus={() => {
                                                                    const val = consumableSearch[idx] !== undefined ? consumableSearch[idx] : (item.product_name || '');
                                                                    if (val.length > 0) {
                                                                        setConsumableDropdownOpen(prev => ({ ...prev, [idx]: true }));
                                                                    }
                                                                }}
                                                                onBlur={() => {
                                                                    // 약간 딜레이 후 닫기 (클릭 이벤트 먼저 처리)
                                                                    setTimeout(() => setConsumableDropdownOpen(prev => ({ ...prev, [idx]: false })), 200);
                                                                }}
                                                                placeholder="품명 입력 시 등록 품목 검색"
                                                                InputProps={{
                                                                    endAdornment: (item.product_name || consumableSearch[idx]) ? (
                                                                        <InputAdornment position="end">
                                                                            <IconButton size="small" onClick={() => {
                                                                                setConsumableSearch(prev => ({ ...prev, [idx]: '' }));
                                                                                setConsumableDropdownOpen(prev => ({ ...prev, [idx]: false }));
                                                                                const next = [...items];
                                                                                next[idx] = { ...next[idx], product_name: '', manufacturer: '', spec: '', unit: 'EA', partner_name: '' };
                                                                                updateItems(next);
                                                                            }}>
                                                                                <CloseIcon fontSize="small" />
                                                                            </IconButton>
                                                                        </InputAdornment>
                                                                    ) : null
                                                                }}
                                                            />
                                                            {/* 자동완성 드롭다운 */}
                                                            {consumableDropdownOpen[idx] && (() => {
                                                                const query = (consumableSearch[idx] || item.product_name || '').toLowerCase();
                                                                const filtered = consumableProducts.filter(p =>
                                                                    p.name.toLowerCase().includes(query) ||
                                                                    (p.specification || '').toLowerCase().includes(query)
                                                                ).slice(0, 8);
                                                                if (filtered.length === 0) return null;
                                                                return (
                                                                    <Paper
                                                                        elevation={4}
                                                                        sx={{
                                                                            position: 'absolute',
                                                                            top: '100%',
                                                                            left: 0,
                                                                            right: 0,
                                                                            zIndex: 1300,
                                                                            maxHeight: 220,
                                                                            overflowY: 'auto',
                                                                            border: '1px solid #e0e0e0',
                                                                            borderRadius: 1,
                                                                            mt: 0.5,
                                                                        }}
                                                                    >
                                                                        {filtered.map((p, pIdx) => (
                                                                            <Box
                                                                                key={p.id}
                                                                                onMouseDown={() => {
                                                                                    // 품목 선택 시 자동 기입
                                                                                    const next = [...items];
                                                                                    next[idx] = {
                                                                                        ...next[idx],
                                                                                        product_name: p.name,
                                                                                        manufacturer: p.material || next[idx].manufacturer || '',
                                                                                        spec: p.specification || next[idx].spec || '',
                                                                                        unit: p.unit || 'EA',
                                                                                        partner_name: p.partner_name || next[idx].partner_name || '',
                                                                                    };
                                                                                    updateItems(next);
                                                                                    setConsumableSearch(prev => ({ ...prev, [idx]: p.name }));
                                                                                    setConsumableDropdownOpen(prev => ({ ...prev, [idx]: false }));
                                                                                }}
                                                                                sx={{
                                                                                    px: 1.5,
                                                                                    py: 1,
                                                                                    cursor: 'pointer',
                                                                                    borderBottom: pIdx < filtered.length - 1 ? '1px solid #f0f0f0' : 'none',
                                                                                    '&:hover': { bgcolor: '#e8f5e9' },
                                                                                    '&:active': { bgcolor: '#c8e6c9' },
                                                                                }}
                                                                            >
                                                                                <Typography variant="body2" fontWeight="bold" sx={{ lineHeight: 1.3 }}>{p.name}</Typography>
                                                                                <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.2 }}>
                                                                                    {[p.specification, p.material, p.partner_name].filter(Boolean).join(' · ')}
                                                                                </Typography>
                                                                            </Box>
                                                                        ))}
                                                                    </Paper>
                                                                );
                                                            })()}
                                                        </Box>
                                                        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1.5 }}>
                                                            <TextField 
                                                                label="제조사" fullWidth size="small" 
                                                                value={item.manufacturer || ''} 
                                                                onChange={e => {
                                                                    const next = [...items];
                                                                    next[idx].manufacturer = e.target.value;
                                                                    updateItems(next);
                                                                }} 
                                                            />
                                                            <TextField 
                                                                label="규격" fullWidth size="small" 
                                                                value={item.spec || ''} 
                                                                onChange={e => {
                                                                    const next = [...items];
                                                                    next[idx].spec = e.target.value;
                                                                    updateItems(next);
                                                                }} 
                                                            />
                                                            <TextField 
                                                                label="단위" fullWidth size="small" 
                                                                value={item.unit || 'EA'} 
                                                                onChange={e => {
                                                                    const next = [...items];
                                                                    next[idx].unit = e.target.value;
                                                                    updateItems(next);
                                                                }} 
                                                            />
                                                            <TextField 
                                                                label="수량" fullWidth size="small" type="number"
                                                                value={item.quantity || 1} 
                                                                onChange={e => {
                                                                    const next = [...items];
                                                                    next[idx].quantity = e.target.value;
                                                                    updateItems(next);
                                                                }} 
                                                            />
                                                        </Box>
                                                        <TextField 
                                                            label="거래처 (공급사)" fullWidth size="small" 
                                                            value={item.partner_name || ''} 
                                                            onChange={e => {
                                                                const next = [...items];
                                                                next[idx].partner_name = e.target.value;
                                                                updateItems(next);
                                                            }} 
                                                            placeholder="공급사 이름 (발주 연동)"
                                                        />
                                                        <TextField 
                                                            label="비고" fullWidth size="small" 
                                                            value={item.remarks || ''} 
                                                            onChange={e => {
                                                                const next = [...items];
                                                                next[idx].remarks = e.target.value;
                                                                updateItems(next);
                                                            }} 
                                                        />
                                                    </Stack>
                                                </Paper>
                                            ))}
                                            <Button 
                                                variant="outlined" 
                                                startIcon={<AddIcon />} 
                                                onClick={() => updateItems([...items, { product_name: '', manufacturer: '', spec: '', unit: 'EA', quantity: 1, partner_name: '', remarks: '' }])}
                                                sx={{ mt: 1, borderRadius: 2 }}
                                            >
                                                품목 추가
                                            </Button>
                                            <TextField 
                                                label="전체 특기사항" multiline rows={2} fullWidth size="small" 
                                                value={docFormData.special_notes || ''} 
                                                onChange={e => setDocFormData({ ...docFormData, special_notes: e.target.value })} 
                                                sx={{ mt: 2 }}
                                            />
                                        </>
                                    );
                                })()}
                            </Stack>
                        )}
                        {selectedDocType === 'OVERTIME' && (() => {
                            const overtimeOptions = generateHalfHourOptions();
                            const startVal = normalizeTimeHHMM(docFormData.start_time || '');
                            const endVal = normalizeTimeHHMM(docFormData.end_time || '');
                            return (
                            <Stack spacing={2}>
                                <TextField label="근무일" type="date" fullWidth size="small" value={docFormData.date || ''} InputLabelProps={{ shrink: true }} onChange={e => setDocFormData({ ...docFormData, date: e.target.value })} />
                                <Stack direction="row" spacing={1}>
                                    <TextField
                                        select
                                        label="시작"
                                        fullWidth
                                        size="small"
                                        value={overtimeOptions.includes(startVal) ? startVal : ''}
                                        InputLabelProps={{ shrink: true }}
                                        onChange={e => setDocFormData({ ...docFormData, start_time: e.target.value })}
                                    >
                                        <MenuItem value="">선택</MenuItem>
                                        {overtimeOptions.map(t => (
                                            <MenuItem key={t} value={t}>{t}</MenuItem>
                                        ))}
                                    </TextField>
                                    <TextField
                                        select
                                        label="종료"
                                        fullWidth
                                        size="small"
                                        value={overtimeOptions.includes(endVal) ? endVal : ''}
                                        InputLabelProps={{ shrink: true }}
                                        onChange={e => setDocFormData({ ...docFormData, end_time: e.target.value })}
                                    >
                                        <MenuItem value="">선택</MenuItem>
                                        {overtimeOptions.map(t => (
                                            <MenuItem key={t} value={t}>{t}</MenuItem>
                                        ))}
                                    </TextField>
                                </Stack>
                                <TextField label="업무 내용" multiline rows={4} fullWidth size="small" value={docFormData.reason || ''} onChange={e => setDocFormData({ ...docFormData, reason: e.target.value })} />
                            </Stack>
                            );
                        })()}
                    </Paper>
                </Box>
            </Dialog >

            {/* Doc Detail Modal */}
            < Dialog fullScreen open={showDetailModal} onClose={() => closeModals(true)}>
                <AppBar sx={{ position: 'relative', bgcolor: '#fff', color: '#000' }}>
                    <Toolbar size="small">
                        <IconButton edge="start" color="inherit" onClick={() => closeModals(true)}>
                            <CloseIcon />
                        </IconButton>
                        <Typography sx={{ ml: 2, flex: 1, fontWeight: 'bold' }}>문서 상세</Typography>
                    </Toolbar>
                </AppBar>
                <Box sx={{ p: 2, bgcolor: '#f8f9fa', minHeight: '100%' }}>
                    {loadingDocDetail && !selectedDoc && (
                        <Box sx={{ textAlign: 'center', py: 6 }}><CircularProgress size={28} /></Box>
                    )}
                    {selectedDoc && (
                        <Stack spacing={2}>
                            <Paper sx={{ p: 2, borderRadius: 2 }}>
                                <Typography variant="caption" sx={{ color: DOC_TYPES[selectedDoc.doc_type]?.color, fontWeight: 'bold' }}>
                                    {DOC_TYPES[selectedDoc.doc_type]?.label}
                                </Typography>
                                <Typography variant="h5" sx={{ fontWeight: 900, color: '#1a202c', mb: 1, lineHeight: 1.2, letterSpacing: '-0.02em' }}>
                                    {selectedDoc.title}
                                </Typography>
                                <Divider sx={{ my: 1 }} />
                                <Box sx={{ mt: 1 }}>
                                    {(selectedDoc.doc_type === 'VACATION' || selectedDoc.doc_type === 'LEAVE_REQUEST') && (
                                        <Stack spacing={1}>
                                            <Typography variant="body2"><b>기간:</b> {selectedDoc.content.start_date} ~ {selectedDoc.content.end_date} ({selectedDoc.content.vacation_type}{selectedDoc.content.half_day_type ? ` - ${selectedDoc.content.half_day_type}` : ''})</Typography>
                                            {selectedDoc.content.leave_days && (
                                                <Typography variant="body2" color="primary"><b>신청일수:</b> {selectedDoc.content.leave_days}일</Typography>
                                            )}
                                            <Typography variant="body2"><b>사유:</b> {selectedDoc.content.vacation_reason || selectedDoc.content.reason}</Typography>
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'EARLY_LEAVE' && (
                                        <Stack spacing={1}>
                                            <Typography variant="body2"><b>일시:</b> {selectedDoc.content.date} {selectedDoc.content.leave_time || selectedDoc.content.time}{(selectedDoc.content.return_time || selectedDoc.content.end_time) ? ` ~ ${selectedDoc.content.return_time || selectedDoc.content.end_time}` : ''} ({selectedDoc.content.leave_type || selectedDoc.content.type})</Typography>
                                            {selectedDoc.content.hours && (
                                                <Typography variant="body2" sx={{ color: '#a855f7' }}><b>신청시간:</b> {selectedDoc.content.hours}시간</Typography>
                                            )}
                                            <Typography variant="body2"><b>사유:</b> {selectedDoc.content.leave_reason || selectedDoc.content.reason}</Typography>
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'CONSUMABLES_PURCHASE' && (
                                        <Stack spacing={1}>
                                            <Typography variant="body2" component="div">
                                                <b>품목:</b>
                                                {(() => {
                                                    const items = Array.isArray(selectedDoc.content.items)
                                                        ? selectedDoc.content.items
                                                        : (selectedDoc.content.items ? [selectedDoc.content.items] : []);

                                                    if (items.length === 0) return " -";

                                                    return (
                                                        <Box sx={{ mt: 0.5, pl: 1 }}>
                                                            {items.map((item, idx) => (
                                                                <Typography key={idx} variant="caption" display="block" sx={{ mb: 0.5, borderLeft: '2px solid #e0e0e0', pl: 1, color: 'text.secondary' }}>
                                                                    {typeof item === 'object'
                                                                        ? (
                                                                            <>
                                                                                <Box component="span" sx={{ fontWeight: 'bold', color: 'text.primary' }}>{item.product_name || '-'}</Box>
                                                                                <Box component="span" sx={{ ml: 0.5 }}>
                                                                                    {item.manufacturer && `[${item.manufacturer}] `}
                                                                                    {item.spec && `${item.spec} `}
                                                                                    {item.quantity && `(${item.quantity}${item.unit || 'EA'})`}
                                                                                    {item.remarks && ` - ${item.remarks}`}
                                                                                </Box>
                                                                            </>
                                                                        )
                                                                        : String(item)
                                                                    }
                                                                </Typography>
                                                            ))}
                                                        </Box>
                                                    );
                                                })()}
                                            </Typography>
                                            {selectedDoc.content.remarks && <Typography variant="body2"><b>비고:</b> {selectedDoc.content.remarks}</Typography>}
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'OVERTIME' && (
                                        <Stack spacing={1}>
                                            <Typography variant="body2"><b>일자:</b> {selectedDoc.content.date}</Typography>
                                            <Typography variant="body2"><b>시간:</b> {selectedDoc.content.start_time} ~ {selectedDoc.content.end_time}</Typography>
                                            <Typography variant="body2"><b>내용:</b> {selectedDoc.content.reason}</Typography>
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'INTERNAL_DRAFT' && (
                                        <Stack spacing={1}>
                                            <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>
                                                {selectedDoc.content.reason || selectedDoc.content.content}
                                            </Typography>
                                            {selectedDoc.content.items?.filter(item => item.name || item.description)?.length > 0 && (
                                                <Box sx={{ mt: 2 }}>
                                                    <Typography variant="subtitle2" fontWeight="bold" gutterBottom>품목 내역</Typography>
                                                    {selectedDoc.content.items.filter(item => item.name || item.description).map((item, idx) => (
                                                        <Box key={idx} sx={{ mb: 1, pl: 1, borderLeft: '2px solid #e2e8f0' }}>
                                                            <Typography variant="body2">{item.name || item.description}</Typography>
                                                            <Typography variant="caption" color="textSecondary">
                                                                {item.spec} • {item.quantity || item.qty}{item.unit} • {parseInt(item.amount || item.total || 0).toLocaleString()}원
                                                            </Typography>
                                                        </Box>
                                                    ))}
                                                </Box>
                                            )}
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'EXPENSE_REPORT' && (
                                        <Stack spacing={1}>
                                            <Box sx={{ p: 1, bgcolor: '#f1f5f9', borderRadius: 1, mb: 1 }}>
                                                <Typography variant="caption" color="textSecondary">총 지출 금액</Typography>
                                                <Typography variant="h6" color="primary" fontWeight="bold">
                                                    {(selectedDoc.content.total_amount || 0).toLocaleString()}원
                                                </Typography>
                                            </Box>
                                            <Typography variant="subtitle2" fontWeight="bold">지출 내역</Typography>
                                            {selectedDoc.content.items?.filter(item => item.description || item.amount)?.map((item, idx) => (
                                                <Box key={idx} sx={{ pl: 1, borderLeft: '2px solid #e2e8f0', mb: 1 }}>
                                                    <Typography variant="body2">{item.description}</Typography>
                                                    <Typography variant="caption" color="textSecondary">{item.date} • {parseInt(item.amount || 0).toLocaleString()}원</Typography>
                                                </Box>
                                            ))}
                                            {selectedDoc.content.summary && <Typography variant="body2"><b>요약:</b> {selectedDoc.content.summary}</Typography>}
                                        </Stack>
                                    )}
                                    {selectedDoc.doc_type === 'PURCHASE_ORDER' && (
                                        <Stack spacing={1}>
                                            <Box sx={{ p: 1, bgcolor: '#fff7ed', borderRadius: 1, mb: 1 }}>
                                                <Typography variant="caption" color="textSecondary">공급처</Typography>
                                                <Typography variant="subtitle2" fontWeight="bold">{selectedDoc.content.partner_name || '-'}</Typography>
                                                <Typography variant="caption" color="textSecondary">발주일: {selectedDoc.content.order_date || '-'}</Typography>
                                            </Box>
                                            <Typography variant="subtitle2" fontWeight="bold">발주 품목</Typography>
                                            {selectedDoc.content.items?.filter(item => item.name || item.qty)?.map((item, idx) => (
                                                <Box key={idx} sx={{ pl: 1, borderLeft: '2px solid #fdba74', mb: 1 }}>
                                                    <Typography variant="body2">{item.name}</Typography>
                                                    <Typography variant="caption" color="textSecondary">{item.spec} • {item.qty} {item.unit || 'EA'}</Typography>
                                                    {item.total && <Typography variant="caption" sx={{ ml: 1, fontWeight: 'bold' }}>{parseInt(item.total).toLocaleString()}원</Typography>}
                                                </Box>
                                            ))}
                                        </Stack>
                                    )}
                                </Box>
                            </Paper>

                            <Paper sx={{ p: 2, borderRadius: 2 }}>
                                <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
                                    <Typography variant="subtitle2" fontWeight="bold">결재 진행 상태</Typography>
                                    {loadingDocDetail && <CircularProgress size={16} />}
                                </Stack>
                                <Stack spacing={1.5}>
                                    {selectedDoc.steps?.map((step, idx) => (
                                        <Box key={idx}>
                                            <Stack direction="row" justifyContent="space-between" alignItems="center">
                                                <Typography variant="body2">
                                                    {step.sequence}. {step.approver?.name} ({step.approver?.role})
                                                </Typography>
                                                <Chip
                                                    label={STATUS_MAP[step.status]?.label || step.status}
                                                    size="small"
                                                    color={step.status === 'APPROVED' ? 'success' : step.status === 'REJECTED' ? 'error' : 'default'}
                                                    sx={{ height: 20, fontSize: '10px' }}
                                                />
                                            </Stack>
                                            {step.comment && (
                                                <Typography variant="caption" color="textSecondary" sx={{ ml: 2, display: 'block', mt: 0.5 }}>
                                                    의견: {step.comment}
                                                </Typography>
                                            )}
                                        </Box>
                                    ))}
                                </Stack>
                            </Paper>

                            {/* Processing for current approver */}
                            {(selectedDoc.status === 'PENDING' || selectedDoc.status === 'IN_PROGRESS') && selectedDoc.steps?.some(s => s.approver_id === user.id && s.sequence === selectedDoc.current_sequence && s.status === 'PENDING') && (
                                <Paper sx={{ p: 2, borderRadius: 2, border: '1px solid #3b82f6' }}>
                                    <TextField
                                        label="의견 (반려 시 필수)"
                                        fullWidth
                                        size="small"
                                        value={comment}
                                        onChange={e => setComment(e.target.value)}
                                        sx={{ mb: 2 }}
                                    />
                                    <Stack direction="row" spacing={1}>
                                        <Button
                                            variant="outlined"
                                            color="error"
                                            fullWidth
                                            onClick={() => handleProcessApproval('REJECTED')}
                                        >
                                            반려
                                        </Button>
                                        <Button
                                            variant="contained"
                                            color="success"
                                            fullWidth
                                            onClick={() => handleProcessApproval('APPROVED')}
                                        >
                                            승인
                                        </Button>
                                    </Stack>
                                </Paper>
                            )}

                            {/* Self Edit/Delete (PENDING, REJECTED, or IN_PROGRESS with only auto-approvals) */}
                            {isEditable(selectedDoc) && (
                                <Stack direction="row" spacing={1}>
                                    <Button
                                        variant="outlined"
                                        color="primary"
                                        fullWidth
                                        startIcon={<SaveIcon />}
                                        onClick={() => handleEditApproval(selectedDoc)}
                                    >
                                        수정
                                    </Button>
                                    <Button
                                        variant="outlined"
                                        color="error"
                                        fullWidth
                                        startIcon={<DeleteIcon />}
                                        onClick={() => handleDeleteApproval(selectedDoc.id)}
                                    >
                                        삭제
                                    </Button>
                                </Stack>
                            )}
                        </Stack>
                    )}
                </Box>
            </Dialog >

            {/* 내부작업 실적 추가 모달 */}
            <Dialog
                open={internalWorkModalOpen}
                onClose={() => !internalWorkSaving && setInternalWorkModalOpen(false)}
                fullWidth
                maxWidth="xs"
                PaperProps={{ sx: { borderRadius: 3, mx: 2 } }}
            >
                <DialogTitle sx={{ pb: 1, fontWeight: 'bold' }}>
                    🔧 내부작업 실적 추가
                </DialogTitle>
                <DialogContent>
                    <Stack spacing={2} sx={{ mt: 1 }}>
                        <TextField
                            label="날짜"
                            type="date"
                            fullWidth
                            size="small"
                            value={internalWorkDate}
                            onChange={e => setInternalWorkDate(e.target.value)}
                            InputLabelProps={{ shrink: true }}
                        />
                        {/* ADMIN: 작업자 선택 */}
                        {user.user_type === 'ADMIN' && (
                            <FormControl size="small" fullWidth>
                                <InputLabel shrink>작업자 선택</InputLabel>
                                <Select
                                    value={internalWorkWorker}
                                    onChange={e => setInternalWorkWorker(e.target.value)}
                                    label="작업자 선택"
                                    notched
                                    displayEmpty
                                >
                                    <MenuItem value="">
                                        <em>{isVirtualAdmin ? '작업자를 선택하세요' : '직접 등록 (본인)'}</em>
                                    </MenuItem>
                                    {staffList.map(s => (
                                        <MenuItem key={s.id} value={s.id}>{s.name} {s.role ? `(${s.role})` : ''}</MenuItem>
                                    ))}
                                </Select>
                            </FormControl>
                        )}
                        <TextField
                            label="작업내용"
                            multiline
                            rows={3}
                            fullWidth
                            size="small"
                            placeholder="예) 장비 청소, 회의 참석, 자재 정리..."
                            value={internalWorkContent}
                            onChange={e => setInternalWorkContent(e.target.value)}
                        />
                        <TextField
                            label="수량"
                            type="number"
                            fullWidth
                            size="small"
                            value={internalWorkQty}
                            onChange={e => setInternalWorkQty(Math.max(1, parseInt(e.target.value) || 1))}
                            inputProps={{ min: 1 }}
                            helperText="기본값: 1"
                        />
                    </Stack>
                </DialogContent>
                <DialogActions sx={{ px: 3, pb: 2, gap: 1 }}>
                    <Button
                        fullWidth
                        variant="outlined"
                        onClick={() => setInternalWorkModalOpen(false)}
                        disabled={internalWorkSaving}
                    >
                        취소
                    </Button>
                    <Button
                        fullWidth
                        variant="contained"
                        onClick={handleSaveInternalWork}
                        disabled={internalWorkSaving || !internalWorkContent.trim() || (isVirtualAdmin && !internalWorkWorker)}
                        sx={{ bgcolor: '#4caf50', '&:hover': { bgcolor: '#388e3c' } }}
                    >
                        {internalWorkSaving ? '저장 중...' : '저장'}
                    </Button>
                </DialogActions>
            </Dialog>

            {/* 실적 항목 수정 모달 */}
            <Dialog
                open={Boolean(editingPerfItem)}
                onClose={() => !savingPerfEdit && setEditingPerfItem(null)}
                fullWidth
                maxWidth="xs"
                PaperProps={{ sx: { borderRadius: 3, mx: 2 } }}
            >
                <DialogTitle sx={{ pb: 1, fontWeight: 'bold' }}>
                    {editingPerfItem?.isInternal ? '🔧 내부작업 실적 수정' : `✏️ 실적 수정 (${editingPerfItem?.title || ''})`}
                </DialogTitle>
                <DialogContent>
                    <Stack spacing={2} sx={{ mt: 1 }}>
                        <TextField
                            label={editingPerfItem?.isInternal ? '작업내용' : '비고'}
                            multiline
                            rows={2}
                            fullWidth
                            size="small"
                            value={editingPerfItem?.note ?? ''}
                            onChange={e => setEditingPerfItem(prev => prev ? { ...prev, note: e.target.value } : prev)}
                        />
                        <TextField
                            label={editingPerfItem?.isInternal ? '수량' : '양품 수량'}
                            type="number"
                            fullWidth
                            size="small"
                            value={editingPerfItem?.good_quantity ?? 0}
                            onChange={e => setEditingPerfItem(prev => prev ? { ...prev, good_quantity: Math.max(0, parseInt(e.target.value) || 0) } : prev)}
                            inputProps={{ min: 0 }}
                        />
                        {!editingPerfItem?.isInternal && (
                            <TextField
                                label="불량 수량"
                                type="number"
                                fullWidth
                                size="small"
                                value={editingPerfItem?.bad_quantity ?? 0}
                                onChange={e => setEditingPerfItem(prev => prev ? { ...prev, bad_quantity: Math.max(0, parseInt(e.target.value) || 0) } : prev)}
                                inputProps={{ min: 0 }}
                            />
                        )}
                    </Stack>
                </DialogContent>
                <DialogActions sx={{ px: 3, pb: 2, gap: 1 }}>
                    <Button
                        fullWidth
                        variant="outlined"
                        onClick={() => setEditingPerfItem(null)}
                        disabled={savingPerfEdit}
                    >
                        취소
                    </Button>
                    <Button
                        fullWidth
                        variant="contained"
                        onClick={handleSavePerfEdit}
                        disabled={savingPerfEdit}
                    >
                        {savingPerfEdit ? '저장 중...' : '저장'}
                    </Button>
                </DialogActions>
            </Dialog>
        </Box >
    );
};

export default MobileWorkLogPage;
