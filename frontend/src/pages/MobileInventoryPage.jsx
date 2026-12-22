import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
    Box, CircularProgress, Chip, TextField, MenuItem, Select, FormControl,
    InputLabel, InputAdornment, IconButton, Drawer, Typography, Button,
    Divider, Fab
} from '@mui/material';
import {
    Search as SearchIcon,
    FilterList as FilterIcon,
    Close as CloseIcon,
    Inventory2 as InventoryIcon,
    Edit as EditIcon,
    Check as CheckIcon,
    Refresh as RefreshIcon,
} from '@mui/icons-material';
import api from '../lib/api';
import useSSE from '../hooks/useSSE';
import useOverlayBack from '../hooks/useOverlayBack';
import { getCached, setCached, invalidateCache, MASTER_TTL_MS, LIST_TTL_MS } from '../lib/mobileCache';
import { hapticSuccess, hapticError } from '../lib/haptics';

const INVENTORY_PAGE_SIZE = 30;

const TYPE_MAP = {
    PRODUCED: '제품',
    PRODUCT: '제품',
    PART: '부품',
    RAW_MATERIAL: '원자재',
};

const TYPE_COLOR = {
    PRODUCED: '#3b82f6',
    PRODUCT: '#3b82f6',
    PART: '#f59e0b',
    RAW_MATERIAL: '#6b7280',
};

/* ──────────────────────────────────────────────────────────
   편집 드로어
────────────────────────────────────────────────────────── */
const EditDrawer = ({ open, stock, onClose, onSaved }) => {
    const [currentQty, setCurrentQty] = useState(0);
    const [inProdQty, setInProdQty] = useState(0);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (open && stock) {
            setCurrentQty(stock.current_quantity ?? 0);
            setInProdQty(stock.producing_total ?? 0);
        }
    }, [open, stock]);

    const handleSave = async () => {
        if (!stock) return;
        setLoading(true);
        try {
            await api.put(`/inventory/stocks/${stock.product_id}`, {
                current_quantity: Number(currentQty),
            });
            hapticSuccess();
            onSaved();
            onClose();
        } catch (e) {
            hapticError();
            alert('수정 실패: ' + (e.response?.data?.detail || e.message));
        } finally {
            setLoading(false);
        }
    };

    return (
        <Drawer
            anchor="bottom"
            open={open}
            onClose={onClose}
            PaperProps={{
                sx: {
                    borderRadius: '20px 20px 0 0',
                    px: 3, pb: 4, pt: 2,
                    bgcolor: '#ffffff',
                    color: '#1d1d1f',
                    maxHeight: '80vh',
                }
            }}
        >
            {/* 핸들 */}
            <Box sx={{ display: 'flex', justifyContent: 'center', mb: 1.5 }}>
                <Box sx={{ width: 40, height: 4, bgcolor: '#d2d2d7', borderRadius: 2 }} />
            </Box>

            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
                <Typography sx={{ fontWeight: 600, color: '#1d1d1f', fontSize: '1.1rem' }}>
                    재고 수정
                </Typography>
                <IconButton onClick={onClose} sx={{ color: '#7a7a7a' }}>
                    <CloseIcon />
                </IconButton>
            </Box>

            {stock && (
                <>
                    {/* 품목 정보 */}
                    <Box sx={{ bgcolor: '#f5f5f7', border: '1px solid #e0e0e0', borderRadius: 2, p: 2, mb: 3 }}>
                        <Typography sx={{ fontWeight: 600, color: '#1d1d1f', fontSize: '0.95rem' }}>
                            {stock.product?.name}
                        </Typography>
                        <Typography sx={{ color: '#7a7a7a', fontSize: '0.78rem', mt: 0.5 }}>
                            {stock.product?.code && `${stock.product.code} · `}{stock.product?.specification || '규격 없음'}
                        </Typography>
                    </Box>

                    <Divider sx={{ borderColor: '#e0e0e0', mb: 3 }} />

                    {/* 현재고 */}
                    <Box sx={{ mb: 3 }}>
                        <Typography sx={{ color: '#333333', fontSize: '0.82rem', mb: 1, fontWeight: 600 }}>
                            현재고 수량 (수정 가능)
                        </Typography>
                        <TextField
                            fullWidth
                            type="number"
                            value={currentQty}
                            onChange={(e) => setCurrentQty(e.target.value)}
                            inputProps={{ min: 0 }}
                            sx={{
                                '& .MuiInputBase-root': { bgcolor: '#ffffff', borderRadius: 2, color: '#1d1d1f' },
                                '& .MuiOutlinedInput-notchedOutline': { borderColor: '#d2d2d7' },
                                '& input': { fontSize: '1.5rem', fontWeight: 600, textAlign: 'right', p: 2 },
                            }}
                        />
                    </Box>

                    {/* 생산중 재고 (읽기전용) */}
                    <Box sx={{ mb: 4 }}>
                        <Typography sx={{ color: '#333333', fontSize: '0.82rem', mb: 1, fontWeight: 600 }}>
                            생산중 재고 (자동 계산 — 읽기 전용)
                        </Typography>
                        <Box sx={{
                            bgcolor: '#eef6ff', borderRadius: 2, p: 2,
                            border: '1px solid #b3d4fc',
                            display: 'flex', justifyContent: 'flex-end',
                        }}>
                            <Typography sx={{ color: '#0066cc', fontWeight: 600, fontSize: '1.5rem' }}>
                                {Number(inProdQty).toLocaleString()}
                            </Typography>
                        </Box>
                    </Box>

                    <Button
                        fullWidth
                        variant="contained"
                        disabled={loading}
                        onClick={handleSave}
                        startIcon={<CheckIcon />}
                        sx={{
                            bgcolor: '#0066cc', '&:hover': { bgcolor: '#0071e3' },
                            borderRadius: 999, py: 1.4, fontSize: '0.95rem', fontWeight: 600,
                        }}
                    >
                        {loading ? '저장 중...' : '수정 완료'}
                    </Button>
                </>
            )}
        </Drawer>
    );
};

/* ──────────────────────────────────────────────────────────
   재고 카드 (싱글탭 → 수정, 컴팩트 레이아웃)
────────────────────────────────────────────────────────── */
const StockCard = React.memo(({ stock, partnerName, onEdit }) => {
    const itemType = stock.product?.item_type;
    const typeLabel = TYPE_MAP[itemType] || itemType || '-';
    const typeColor = TYPE_COLOR[itemType] || '#6b7280';
    const currentQty = stock.current_quantity ?? 0;
    const producingQty = stock.producing_total ?? 0;

    return (
        <Box
            data-haptic="light"
            onClick={() => onEdit(stock)}
            sx={{
                bgcolor: '#ffffff',
                borderRadius: 2.5,
                px: 1.5,
                py: 1.15,
                mb: 1,
                border: '1px solid #e0e0e0',
                cursor: 'pointer',
                '&:active': { opacity: 0.85 },
                transition: 'opacity 0.1s',
            }}
        >
            {/* 상단: 구분 칩 + 품목명 + 수정 아이콘 */}
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.4 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flex: 1, mr: 1 }}>
                    <Chip
                        label={typeLabel}
                        size="small"
                        sx={{
                            bgcolor: `${typeColor}16`,
                            color: itemType === 'PRODUCED' || itemType === 'PRODUCT' ? '#0066cc' : itemType === 'PART' ? '#b25000' : '#555558',
                            border: `1px solid ${typeColor}44`,
                            fontWeight: 600,
                            fontSize: '0.68rem',
                            height: 19,
                            flexShrink: 0,
                        }}
                    />
                    <Typography sx={{ color: '#1d1d1f', fontWeight: 600, fontSize: '0.9rem', lineHeight: 1.25 }} noWrap>
                        {stock.product?.name || '-'}
                    </Typography>
                </Box>
                <EditIcon sx={{ color: '#7a7a7a', fontSize: 15, flexShrink: 0 }} />
            </Box>

            {/* 규격 · 고객사 1줄 */}
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75, px: 0.25 }}>
                <Typography sx={{ color: '#7a7a7a', fontSize: '0.73rem', flex: 1 }} noWrap>
                    {stock.product?.specification || '규격 없음'}
                </Typography>
                <Typography sx={{ color: '#333333', fontSize: '0.73rem', fontWeight: 500, flexShrink: 0, maxWidth: '42%' }} noWrap>
                    {partnerName}
                </Typography>
            </Box>

            {/* 재고 수치 (가로 1줄 컴팩트) */}
            <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1 }}>
                <Box sx={{
                    bgcolor: '#f5f5f7',
                    borderRadius: 1.5,
                    px: 1.25,
                    py: 0.6,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                }}>
                    <Typography sx={{ color: '#7a7a7a', fontSize: '0.72rem' }}>현재고</Typography>
                    <Typography sx={{
                        color: currentQty > 0 ? '#1d1d1f' : '#aeaeb2',
                        fontWeight: 600,
                        fontSize: '0.98rem',
                        fontVariantNumeric: 'tabular-nums',
                    }}>
                        {currentQty.toLocaleString()}
                    </Typography>
                </Box>
                <Box sx={{
                    bgcolor: producingQty > 0 ? '#eef6ff' : '#f5f5f7',
                    border: producingQty > 0 ? '1px solid #b3d4fc' : '1px solid transparent',
                    borderRadius: 1.5,
                    px: 1.25,
                    py: 0.6,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                }}>
                    <Typography sx={{ color: producingQty > 0 ? '#0066cc' : '#7a7a7a', fontSize: '0.72rem' }}>생산중</Typography>
                    <Typography sx={{
                        color: producingQty > 0 ? '#0066cc' : '#aeaeb2',
                        fontWeight: 600,
                        fontSize: '0.98rem',
                        fontVariantNumeric: 'tabular-nums',
                    }}>
                        {producingQty > 0 ? `+${producingQty.toLocaleString()}` : '-'}
                    </Typography>
                </Box>
            </Box>
        </Box>
    );
});

/* ──────────────────────────────────────────────────────────
   메인 페이지
────────────────────────────────────────────────────────── */
const MobileInventoryPage = () => {
    const [stocks, setStocks] = useState([]);
    const [partners, setPartners] = useState(() => getCached('master:partners', MASTER_TTL_MS)?.data || []);
    const [groups, setGroups] = useState(() => getCached('master:groups', MASTER_TTL_MS)?.data || []);
    const [loading, setLoading] = useState(true);
    const [hasMore, setHasMore] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);

    // 필터
    const [searchTerm, setSearchTerm] = useState('');
    const [debouncedSearch, setDebouncedSearch] = useState('');
    const [itemType, setItemType] = useState('');
    const [majorGroupId, setMajorGroupId] = useState('');
    const [hideEmpty, setHideEmpty] = useState(true);
    const [filterOpen, setFilterOpen] = useState(false);

    // 편집
    const [editingStock, setEditingStock] = useState(null);
    const [editOpen, setEditOpen] = useState(false);

    const stocksAbortRef = useRef(null);

    useOverlayBack(filterOpen, () => setFilterOpen(false), 'mobile-inv-filter');
    useOverlayBack(editOpen, () => setEditOpen(false), 'mobile-inv-edit');

    useEffect(() => {
        const timer = setTimeout(() => setDebouncedSearch(searchTerm), 300);
        return () => clearTimeout(timer);
    }, [searchTerm]);

    const partnerMap = useMemo(() => {
        const map = new Map();
        partners.forEach(p => map.set(p.id, p.name));
        return map;
    }, [partners]);

    const fetchGroups = useCallback(async () => {
        const cached = getCached('master:groups', MASTER_TTL_MS);
        if (cached?.data) {
            setGroups(cached.data);
            if (cached.fresh) return;
        }
        try {
            const res = await api.get('/product/groups/');
            const list = res.data || [];
            setCached('master:groups', list);
            setGroups(list);
        } catch (e) {
            console.error('fetch groups failed', e);
        }
    }, []);

    const fetchPartners = useCallback(async () => {
        const cached = getCached('master:partners', MASTER_TTL_MS);
        if (cached?.data) {
            setPartners(cached.data);
            if (cached.fresh) return;
        }
        try {
            const res = await api.get('/basics/partners/');
            const list = res.data || [];
            setCached('master:partners', list);
            setPartners(list);
        } catch (e) {
            console.error('fetch partners failed', e);
        }
    }, []);

    const fetchStocks = useCallback(async ({ append = false, force = false } = {}) => {
        const searchTrim = debouncedSearch.trim();
        const skip = append ? stocks.length : 0;
        const cacheKey = `inventory:${searchTrim}:${itemType}:${majorGroupId}:${hideEmpty}`;

        if (!append) {
            const cached = getCached(cacheKey, LIST_TTL_MS);
            if (cached?.data) {
                setStocks(cached.data);
                setHasMore(cached.data.length === INVENTORY_PAGE_SIZE);
                setLoading(false);
                if (cached.fresh && !force) return;
            }
        }

        if (stocksAbortRef.current) {
            stocksAbortRef.current.abort();
        }
        const controller = new AbortController();
        stocksAbortRef.current = controller;

        if (append) {
            setLoadingMore(true);
        } else {
            const hasCached = !!getCached(cacheKey, LIST_TTL_MS)?.data;
            if (!hasCached) setLoading(true);
        }

        try {
            const params = {
                hide_empty: hideEmpty,
                skip,
                limit: INVENTORY_PAGE_SIZE,
            };
            if (searchTrim) params.product_name = searchTrim;
            if (itemType) params.item_type = itemType;
            if (majorGroupId) params.major_group_id = majorGroupId;

            const res = await api.get('/inventory/stocks', {
                params,
                signal: controller.signal,
            });
            // 중복 제거 (product_id 기준)
            const uniqueMap = new Map();
            (res.data || []).forEach(s => {
                if (s.product_id) uniqueMap.set(s.product_id, s);
            });
            const list = Array.from(uniqueMap.values());
            setHasMore((res.data || []).length === INVENTORY_PAGE_SIZE);

            if (append) {
                setStocks(prev => {
                    const merged = new Map(prev.map(s => [s.product_id, s]));
                    list.forEach(s => merged.set(s.product_id, s));
                    return Array.from(merged.values());
                });
            } else {
                setCached(cacheKey, list);
                setStocks(list);
            }
        } catch (e) {
            if (e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED') return;
            console.error('fetch stocks failed', e);
        } finally {
            if (append) setLoadingMore(false);
            else setLoading(false);
        }
    }, [debouncedSearch, itemType, majorGroupId, hideEmpty, stocks.length]);

    useEffect(() => {
        fetchGroups();
        fetchPartners();
    }, [fetchGroups, fetchPartners]);

    useEffect(() => {
        fetchStocks();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [debouncedSearch, itemType, majorGroupId, hideEmpty]);

    useSSE((eventType) => {
        if (eventType === 'inventory_updated' || eventType === 'production_updated') {
            invalidateCache('inventory:');
            fetchStocks({ force: true });
        }
    });

    const handleEdit = useCallback((stock) => {
        setEditingStock(stock);
        setEditOpen(true);
    }, []);

    const handleSaved = () => {
        invalidateCache('inventory:');
        fetchStocks({ force: true });
    };

    // 활성 필터 수
    const activeFilterCount = [itemType, majorGroupId, hideEmpty ? 'hide' : ''].filter(Boolean).length;

    return (
        <Box sx={{ px: 2, pt: 2, pb: 2 }}>
            {/* 검색 + 필터 버튼 */}
            <Box sx={{ display: 'flex', gap: 1, mb: 2 }}>
                <TextField
                    fullWidth
                    size="small"
                    placeholder="품명 / 규격 검색..."
                    value={searchTerm}
                    onChange={e => setSearchTerm(e.target.value)}
                    InputProps={{
                        startAdornment: (
                            <InputAdornment position="start">
                                <SearchIcon sx={{ color: '#64748b', fontSize: 18 }} />
                            </InputAdornment>
                        ),
                        endAdornment: searchTerm ? (
                            <InputAdornment position="end">
                                <IconButton size="small" onClick={() => setSearchTerm('')}>
                                    <CloseIcon sx={{ fontSize: 16, color: '#64748b' }} />
                                </IconButton>
                            </InputAdornment>
                        ) : null,
                        sx: {
                            bgcolor: '#ffffff',
                            borderRadius: 2,
                            color: '#1d1d1f',
                            '& fieldset': { borderColor: '#e0e0e0' },
                            '& input': { color: '#1d1d1f', fontSize: '0.9rem' },
                        }
                    }}
                />
                <IconButton
                    onClick={() => setFilterOpen(true)}
                    sx={{
                        bgcolor: activeFilterCount > 0 ? '#0066cc' : '#ffffff',
                        border: '1px solid',
                        borderColor: activeFilterCount > 0 ? '#0066cc' : '#e0e0e0',
                        borderRadius: 2,
                        px: 1.5,
                        position: 'relative',
                    }}
                >
                    <FilterIcon sx={{ color: activeFilterCount > 0 ? '#ffffff' : '#333333' }} />
                    {activeFilterCount > 0 && (
                        <Box sx={{
                            position: 'absolute', top: 4, right: 4,
                            width: 8, height: 8, bgcolor: '#d70015', borderRadius: '50%',
                        }} />
                    )}
                </IconButton>
                <IconButton
                    onClick={() => {
                        invalidateCache('inventory:');
                        fetchStocks({ force: true });
                    }}
                    sx={{ bgcolor: '#ffffff', border: '1px solid #e0e0e0', borderRadius: 2 }}
                >
                    <RefreshIcon sx={{ color: '#333333' }} />
                </IconButton>
            </Box>

            {/* 활성 필터 칩 표시 */}
            {activeFilterCount > 0 && (
                <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 2 }}>
                    {hideEmpty && (
                        <Chip
                            label="재고있는 품목만"
                            size="small"
                            onDelete={() => setHideEmpty(false)}
                            sx={{ bgcolor: '#edf9f0', color: '#1d8a3c', border: '1px solid #b6e3c2', fontWeight: 600 }}
                        />
                    )}
                    {itemType && (
                        <Chip
                            label={TYPE_MAP[itemType] || itemType}
                            size="small"
                            onDelete={() => setItemType('')}
                            sx={{ bgcolor: '#fff7e6', color: '#b25000', border: '1px solid #f5d093', fontWeight: 600 }}
                        />
                    )}
                    {majorGroupId && (
                        <Chip
                            label={groups.find(g => g.id.toString() === majorGroupId)?.name || '사업부'}
                            size="small"
                            onDelete={() => setMajorGroupId('')}
                            sx={{ bgcolor: '#f7efff', color: '#8944ab', border: '1px solid #dec2f0', fontWeight: 600 }}
                        />
                    )}
                </Box>
            )}

            {/* 결과 카운트 */}
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
                <InventoryIcon sx={{ color: '#7a7a7a', fontSize: 16 }} />
                <Typography sx={{ color: '#7a7a7a', fontSize: '0.8rem' }}>
                    {loading ? '로딩 중...' : `총 ${stocks.length}건`}
                </Typography>
                <Typography sx={{ color: '#7a7a7a', fontSize: '0.75rem', ml: 'auto' }}>
                    탭하여 수정
                </Typography>
            </Box>

            {/* 리스트 */}
            {loading ? (
                <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
                    <CircularProgress size={32} sx={{ color: '#0066cc' }} />
                </Box>
            ) : stocks.length === 0 ? (
                <Box sx={{ textAlign: 'center', py: 8 }}>
                    <InventoryIcon sx={{ fontSize: 48, color: '#d2d2d7', mb: 1 }} />
                    <Typography sx={{ color: '#7a7a7a' }}>재고 데이터가 없습니다</Typography>
                </Box>
            ) : (
                <>
                    {stocks.map(stock => (
                        <StockCard
                            key={stock.product_id}
                            stock={stock}
                            partnerName={partnerMap.get(stock.product?.partner_id) || '-'}
                            onEdit={handleEdit}
                        />
                    ))}
                    {hasMore && (
                        <Button
                            fullWidth
                            variant="outlined"
                            onClick={() => fetchStocks({ append: true })}
                            disabled={loadingMore}
                            sx={{
                                mt: 1, mb: 2, borderRadius: 2,
                                borderColor: '#d2d2d7', color: '#1d1d1f',
                                bgcolor: '#ffffff',
                            }}
                        >
                            {loadingMore ? '불러오는 중...' : '더 보기'}
                        </Button>
                    )}
                </>
            )}

            {/* 필터 드로어 */}
            <Drawer
                anchor="bottom"
                open={filterOpen}
                onClose={() => setFilterOpen(false)}
                PaperProps={{
                    sx: {
                        borderRadius: '20px 20px 0 0',
                        px: 3, pb: 4, pt: 2,
                        bgcolor: '#ffffff',
                        color: '#1d1d1f',
                    }
                }}
            >
                <Box sx={{ display: 'flex', justifyContent: 'center', mb: 1.5 }}>
                    <Box sx={{ width: 40, height: 4, bgcolor: '#d2d2d7', borderRadius: 2 }} />
                </Box>

                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3 }}>
                    <Typography sx={{ fontWeight: 600, color: '#1d1d1f', fontSize: '1.05rem' }}>
                        필터
                    </Typography>
                    <Button
                        size="small"
                        onClick={() => { setItemType(''); setMajorGroupId(''); setHideEmpty(true); }}
                        sx={{ color: '#7a7a7a', fontSize: '0.8rem' }}
                    >
                        초기화
                    </Button>
                </Box>

                {/* 재고없는 품목 숨기기 토글 */}
                <Box sx={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    bgcolor: '#f5f5f7', borderRadius: 2, px: 2, py: 1.5, mb: 3,
                    border: '1px solid', borderColor: hideEmpty ? '#b6e3c2' : '#e0e0e0',
                    cursor: 'pointer',
                }}
                    onClick={() => setHideEmpty(v => !v)}
                >
                    <Box>
                        <Typography sx={{ color: '#1d1d1f', fontSize: '0.9rem', fontWeight: 600 }}>재고없는 품목 숨기기</Typography>
                        <Typography sx={{ color: '#7a7a7a', fontSize: '0.75rem', mt: 0.3 }}>현재고와 생산중이 모두 0인 품목을 숨깁니다</Typography>
                    </Box>
                    <Box sx={{
                        width: 44, height: 24, borderRadius: 12,
                        bgcolor: hideEmpty ? '#1d8a3c' : '#d2d2d7',
                        position: 'relative', transition: 'background 0.2s', flexShrink: 0, ml: 2,
                    }}>
                        <Box sx={{
                            position: 'absolute', top: 2,
                            left: hideEmpty ? 22 : 2,
                            width: 20, height: 20, borderRadius: '50%',
                            bgcolor: 'white', transition: 'left 0.2s',
                            boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                        }} />
                    </Box>
                </Box>

                {/* 사업부 */}
                <Typography sx={{ color: '#333333', fontSize: '0.8rem', fontWeight: 600, mb: 1 }}>사업부</Typography>
                <FormControl fullWidth size="small" sx={{ mb: 3 }}>
                    <Select
                        value={majorGroupId}
                        onChange={e => setMajorGroupId(e.target.value)}
                        displayEmpty
                        sx={{
                            bgcolor: '#ffffff',
                            color: '#1d1d1f',
                            borderRadius: 2,
                            '& .MuiOutlinedInput-notchedOutline': { borderColor: '#d2d2d7' },
                            '& .MuiSvgIcon-root': { color: '#7a7a7a' },
                        }}
                    >
                        <MenuItem value="">전체 사업부</MenuItem>
                        {groups.filter(g => g.type === 'MAJOR').map(g => (
                            <MenuItem key={g.id} value={g.id.toString()}>{g.name}</MenuItem>
                        ))}
                    </Select>
                </FormControl>

                {/* 구분 (제품/부품) */}
                <Typography sx={{ color: '#333333', fontSize: '0.8rem', fontWeight: 600, mb: 1 }}>제품 / 부품 구분</Typography>
                <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 4 }}>
                    {[
                        { value: '', label: '전체' },
                        { value: 'PRODUCED', label: '제품' },
                        { value: 'PART', label: '부품' },
                        { value: 'RAW_MATERIAL', label: '원자재' },
                    ].map(opt => (
                        <Chip
                            key={opt.value}
                            label={opt.label}
                            onClick={() => setItemType(opt.value)}
                            sx={{
                                bgcolor: itemType === opt.value ? '#0066cc' : '#f5f5f7',
                                color: itemType === opt.value ? '#ffffff' : '#333333',
                                border: '1px solid',
                                borderColor: itemType === opt.value ? '#0066cc' : '#e0e0e0',
                                fontWeight: 600,
                                cursor: 'pointer',
                                '&:hover': { opacity: 0.9 },
                            }}
                        />
                    ))}
                </Box>

                <Button
                    fullWidth
                    variant="contained"
                    onClick={() => setFilterOpen(false)}
                    sx={{
                        bgcolor: '#0066cc', '&:hover': { bgcolor: '#0071e3' },
                        borderRadius: 999, py: 1.4, fontWeight: 600,
                    }}
                >
                    적용
                </Button>
            </Drawer>

            {/* 편집 드로어 */}
            <EditDrawer
                open={editOpen}
                stock={editingStock}
                onClose={() => setEditOpen(false)}
                onSaved={handleSaved}
            />
        </Box>
    );
};

export default MobileInventoryPage;
