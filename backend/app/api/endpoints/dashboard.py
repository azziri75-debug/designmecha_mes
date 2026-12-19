from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload
from sqlalchemy import func, extract, cast, String, or_, and_, case
from datetime import datetime, date, timedelta
from typing import Dict, Any, Optional, List

from app.api.deps import get_db, get_current_user
from app.core.timezone import now_kst
from app.models.sales import SalesOrder, SalesOrderItem, OrderStatus, DeliveryHistory, DeliveryHistoryItem
from app.models.basics import Partner, Staff, AccountingMonthlyRecord
from app.models.product import Product, ProductGroup
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus
from app.models.purchasing import (
    PurchaseOrder, PurchaseOrderItem, PurchaseStatus,
    OutsourcingOrder, OutsourcingOrderItem, OutsourcingStatus,
    MaterialRequirement, ConsumablePurchaseWait
)
from app.models.inventory import Stock
from app.models.approval import ApprovalDocument, ApprovalStep, ApprovalStatus
from app.models.quality import QualityDefect, DefectStatus

router = APIRouter()

EFFECTIVE_SALES_DATE = func.coalesce(DeliveryHistory.tax_invoice_date, DeliveryHistory.delivery_date)


@router.get("/stats")
async def get_dashboard_stats(db: AsyncSession = Depends(get_db)) -> Dict[str, Any]:
    now = now_kst()
    this_month_start = datetime(now.year, now.month, 1)

    # 1. Total Order Amount (All non-cancelled)
    order_query = select(func.sum(SalesOrder.total_amount)).where(
        SalesOrder.status != OrderStatus.CANCELLED
    )
    total_order_res = await db.execute(order_query)
    total_order_amount = total_order_res.scalar() or 0.0

    # 2. Monthly Order Amount
    month_order_query = select(func.sum(SalesOrder.total_amount)).where(
        SalesOrder.status != OrderStatus.CANCELLED,
        SalesOrder.order_date >= this_month_start.date()
    )
    month_order_res = await db.execute(month_order_query)
    month_order_amount = month_order_res.scalar() or 0.0

    # 3. Total Sales Amount (Delivered/Completed)
    sales_query = select(func.sum(SalesOrder.total_amount)).where(
        SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED])
    )
    total_sales_res = await db.execute(sales_query)
    total_sales_amount = total_sales_res.scalar() or 0.0

    # 4. Monthly Sales Amount
    month_sales_query = select(func.sum(SalesOrder.total_amount)).where(
        SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
        SalesOrder.order_date >= this_month_start.date()
    )
    month_sales_res = await db.execute(month_sales_query)
    month_sales_amount = month_sales_res.scalar() or 0.0

    # 5. Master Data Counts (경량 COUNT 집계)
    partner_count = (await db.execute(select(func.count(Partner.id)))).scalar() or 0
    product_count = (await db.execute(select(func.count(Product.id)))).scalar() or 0
    active_staff_count = (await db.execute(select(func.count(Staff.id)).where(Staff.is_active == True))).scalar() or 0

    return {
        "total_order_amount": total_order_amount,
        "month_order_amount": month_order_amount,
        "total_sales_amount": total_sales_amount,
        "month_sales_amount": month_sales_amount,
        "partner_count": partner_count,
        "product_count": product_count,
        "active_staff_count": active_staff_count,
    }


def _build_group_breakdown(
    amount_by_major: Dict[Any, float],
    major_groups: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    rows = [
        {"id": mg["id"], "name": mg["name"], "amount": round(float(amount_by_major.get(mg["id"], 0.0)), 2)}
        for mg in major_groups
    ]
    unassigned = float(amount_by_major.get(None, 0.0))
    if unassigned > 0:
        rows.append({"id": None, "name": "기타/미분류", "amount": round(unassigned, 2)})
    return rows


@router.get("/summary")
async def get_dashboard_summary(
    year: Optional[int] = Query(None),
    exchange_rate: float = Query(default=1350.0, gt=0, description="USD→KRW 환율"),
    db: AsyncSession = Depends(get_db),
    current_user: Staff = Depends(get_current_user),
) -> Dict[str, Any]:
    """대시보드 통합 요약 조회 (SQL 집계 기반 단건 API, 수출 USD→KRW 환산 포함)"""
    now = now_kst()
    target_year = year or now.year
    target_month = now.month if target_year == now.year else 12
    year_start = date(target_year, 1, 1)
    year_end = date(target_year, 12, 31)
    today = now.date()

    def krw_expr(amount_expr, currency_col):
        return case(
            (func.upper(func.coalesce(currency_col, "KRW")) == "USD", amount_expr * exchange_rate),
            else_=amount_expr,
        )

    # 1. 사업부(대그룹) 및 그룹 매핑 로드
    pg_rows = (await db.execute(
        select(ProductGroup.id, ProductGroup.name, ProductGroup.type, ProductGroup.parent_id)
        .order_by(ProductGroup.id)
    )).all()
    major_groups: List[Dict[str, Any]] = []
    group_to_major: Dict[int, Optional[int]] = {}
    bearing_major_id: Optional[int] = None
    rnd_major_id: Optional[int] = None
    for gid, gname, gtype, parent_id in pg_rows:
        if gtype == "MAJOR":
            major_groups.append({"id": gid, "name": gname})
            group_to_major[gid] = gid
            if bearing_major_id is None and "베어링" in (gname or ""):
                bearing_major_id = gid
            if rnd_major_id is None and "연구소" in (gname or ""):
                rnd_major_id = gid
        elif parent_id:
            group_to_major[gid] = parent_id
        else:
            group_to_major[gid] = None

    # 월별 [1..12] x 사업부별 금액 누적 구조
    monthly_order: Dict[int, Dict[Optional[int], float]] = {m: {} for m in range(1, 13)}
    monthly_sales: Dict[int, Dict[Optional[int], float]] = {m: {} for m in range(1, 13)}

    # 2. 수주금액 집계 (월 x 품목그룹, 취소 제외, SalesOrderItem 단가*수량 기준, USD→KRW 환산)
    order_month_expr = extract("month", SalesOrder.order_date)
    order_amt_krw = krw_expr(SalesOrderItem.quantity * SalesOrderItem.unit_price, SalesOrderItem.currency)
    order_agg_stmt = (
        select(
            order_month_expr.label("m"),
            Product.group_id.label("group_id"),
            func.coalesce(func.sum(order_amt_krw), 0.0).label("amt"),
        )
        .select_from(SalesOrder)
        .join(SalesOrderItem, SalesOrder.id == SalesOrderItem.order_id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status != OrderStatus.CANCELLED,
            SalesOrder.order_date.is_not(None),
            SalesOrder.order_date >= year_start,
            SalesOrder.order_date <= year_end,
        )
        .group_by(order_month_expr, Product.group_id)
    )
    for m_val, gid, amt in (await db.execute(order_agg_stmt)).all():
        if not m_val:
            continue
        m_int = int(m_val)
        major_id = group_to_major.get(gid) if gid else None
        monthly_order[m_int][major_id] = monthly_order[m_int].get(major_id, 0.0) + float(amt or 0.0)

    # 3. 매출액 집계 (settlement.py 기준: 납품완료 + 명세서 발행/수출 부분납품, 세금계산서 발행일 우선, USD→KRW 환산)
    sales_month_expr = extract("month", EFFECTIVE_SALES_DATE)
    sales_amt_krw = krw_expr(DeliveryHistoryItem.quantity * SalesOrderItem.unit_price, SalesOrderItem.currency)
    sales_comp_stmt = (
        select(
            sales_month_expr.label("m"),
            Product.group_id.label("group_id"),
            func.coalesce(func.sum(sales_amt_krw), 0.0).label("amt"),
        )
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
            EFFECTIVE_SALES_DATE.is_not(None),
            EFFECTIVE_SALES_DATE >= year_start,
            EFFECTIVE_SALES_DATE <= year_end,
        )
        .group_by(sales_month_expr, Product.group_id)
    )
    for m_val, gid, amt in (await db.execute(sales_comp_stmt)).all():
        if not m_val:
            continue
        m_int = int(m_val)
        major_id = group_to_major.get(gid) if gid else None
        monthly_sales[m_int][major_id] = monthly_sales[m_int].get(major_id, 0.0) + float(amt or 0.0)

    sales_partial_stmt = (
        select(
            extract("month", EFFECTIVE_SALES_DATE).label("m"),
            Product.group_id.label("group_id"),
            sales_amt_krw.label("amt"),
            DeliveryHistory.statement_json.label("stmt_json"),
            DeliveryHistory.is_export.label("is_export"),
        )
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
            or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True),  # noqa: E712
            EFFECTIVE_SALES_DATE.is_not(None),
            EFFECTIVE_SALES_DATE >= year_start,
            EFFECTIVE_SALES_DATE <= year_end,
        )
    )
    for m_val, gid, amt, stmt_json, is_export in (await db.execute(sales_partial_stmt)).all():
        if (not is_export) and isinstance(stmt_json, dict) and set(stmt_json.keys()) == {"extra_statements"}:
            continue
        if not m_val:
            continue
        m_int = int(m_val)
        major_id = group_to_major.get(gid) if gid else None
        monthly_sales[m_int][major_id] = monthly_sales[m_int].get(major_id, 0.0) + float(amt or 0.0)

    # 3-2. 회계자료 매출 조회 (해당 월에 회계 매출 합계 > 0 이면 시스템 매출 대신 표시)
    # 베어링 회계매출에 연구소가 통합되어 있으므로 시스템에 연구소 매출이 있으면 베어링에서 차감해 분리 표시
    acc_rows = (await db.execute(
        select(AccountingMonthlyRecord).where(AccountingMonthlyRecord.year == target_year)
    )).scalars().all()
    acc_sales_by_month: Dict[int, Dict[Any, float]] = {m: {} for m in range(1, 13)}
    name_to_major = {mg["name"]: mg["id"] for mg in major_groups}
    seen_major_ids = {mg["id"] for mg in major_groups}
    for ar in acc_rows:
        m_int = int(ar.month or 0)
        if not (1 <= m_int <= 12):
            continue
        amt = float(ar.sales_amount or 0.0)
        ar_name = ar.division_name or ""
        if ar.division_key == "custom:연구기타" or ar_name in ("연구기타", "사업부외(연구기타)"):
            div_id: Any = "custom:연구기타"
            if amt > 0 and div_id not in seen_major_ids:
                major_groups.append({"id": div_id, "name": "사업부외(연구기타)"})
                seen_major_ids.add(div_id)
        elif "연구소" in ar_name:
            # 연구소는 회계자료 입력 대상에서 제외되므로 레거시 행 무시
            continue
        elif ar.major_group_id and ar.major_group_id in seen_major_ids:
            div_id = ar.major_group_id
        elif ar_name in name_to_major:
            div_id = name_to_major[ar_name]
        else:
            div_id = f"custom:{ar_name}"
            if amt > 0 and div_id not in seen_major_ids:
                major_groups.append({"id": div_id, "name": ar_name})
                seen_major_ids.add(div_id)
        if amt != 0.0:
            acc_sales_by_month[m_int][div_id] = acc_sales_by_month[m_int].get(div_id, 0.0) + amt

    effective_monthly_sales: Dict[int, Dict[Any, float]] = {}
    used_acc_months = set()
    used_sys_months = set()
    for m_int in range(1, 13):
        if sum(acc_sales_by_month[m_int].values()) > 0:
            month_acc = dict(acc_sales_by_month[m_int])
            if bearing_major_id is not None and rnd_major_id is not None:
                rnd_sys = float(monthly_sales[m_int].get(rnd_major_id, 0.0))
                acc_bearing = float(month_acc.get(bearing_major_id, 0.0))
                if rnd_sys > 0 and acc_bearing > 0:
                    rnd_alloc = min(rnd_sys, acc_bearing)
                    month_acc[bearing_major_id] = acc_bearing - rnd_alloc
                    month_acc[rnd_major_id] = month_acc.get(rnd_major_id, 0.0) + rnd_alloc
            effective_monthly_sales[m_int] = month_acc
            used_acc_months.add(m_int)
        else:
            effective_monthly_sales[m_int] = monthly_sales[m_int]
            if sum(monthly_sales[m_int].values()) > 0:
                used_sys_months.add(m_int)

    month_sales_source = "ACCOUNTING" if target_month in used_acc_months else "SYSTEM"
    if used_acc_months and not used_sys_months:
        year_sales_source = "ACCOUNTING"
    elif used_acc_months and used_sys_months:
        year_sales_source = "MIXED"
    else:
        year_sales_source = "SYSTEM"

    # 연/월 합계 및 사업부별 계산
    year_order_by_major: Dict[Any, float] = {}
    year_sales_by_major: Dict[Any, float] = {}
    for m_int in range(1, 13):
        for k, v in monthly_order[m_int].items():
            year_order_by_major[k] = year_order_by_major.get(k, 0.0) + v
        for k, v in effective_monthly_sales[m_int].items():
            year_sales_by_major[k] = year_sales_by_major.get(k, 0.0) + v

    month_order_by_major = monthly_order[target_month]
    month_sales_by_major = effective_monthly_sales[target_month]

    financial = {
        "year_order": {
            "total": round(sum(year_order_by_major.values()), 2),
            "by_group": _build_group_breakdown(year_order_by_major, major_groups),
        },
        "month_order": {
            "total": round(sum(month_order_by_major.values()), 2),
            "by_group": _build_group_breakdown(month_order_by_major, major_groups),
        },
        "year_sales": {
            "total": round(sum(year_sales_by_major.values()), 2),
            "by_group": _build_group_breakdown(year_sales_by_major, major_groups),
            "source": year_sales_source,
        },
        "month_sales": {
            "total": round(sum(month_sales_by_major.values()), 2),
            "by_group": _build_group_breakdown(month_sales_by_major, major_groups),
            "source": month_sales_source,
        },
    }

    monthly_trends = []
    for m_int in range(1, 13):
        groups_dict = {}
        for mg in major_groups:
            mid = mg["id"]
            groups_dict[str(mid)] = {
                "order": round(monthly_order[m_int].get(mid, 0.0), 2),
                "sales": round(effective_monthly_sales[m_int].get(mid, 0.0), 2),
            }
        monthly_trends.append({
            "month": m_int,
            "label": f"{m_int}월",
            "total_order": round(sum(monthly_order[m_int].values()), 2),
            "total_sales": round(sum(effective_monthly_sales[m_int].values()), 2),
            "sales_source": "ACCOUNTING" if m_int in used_acc_months else "SYSTEM",
            "groups": groups_dict,
        })

    # 4. 생산진행건수 & 납품대기건수
    production_in_progress = (await db.execute(
        select(func.count(ProductionPlan.id)).where(
            cast(ProductionPlan.status, String).notin_([
                ProductionStatus.COMPLETED.value,
                ProductionStatus.CANCELED.value,
            ])
        )
    )).scalar() or 0

    delivery_rows = (await db.execute(
        select(SalesOrder.status, func.count(SalesOrder.id))
        .where(SalesOrder.status.in_([OrderStatus.PRODUCTION_COMPLETED, OrderStatus.PARTIALLY_DELIVERED]))
        .group_by(SalesOrder.status)
    )).all()
    prod_comp_cnt = 0
    partial_deliv_cnt = 0
    for st, cnt in delivery_rows:
        st_val = getattr(st, "value", str(st))
        if st_val == OrderStatus.PRODUCTION_COMPLETED.value:
            prod_comp_cnt = int(cnt or 0)
        elif st_val == OrderStatus.PARTIALLY_DELIVERED.value:
            partial_deliv_cnt = int(cnt or 0)

    # 5. 미발주건수 (외주, 자재, MRP, 소모품)
    oo_ordered_subq = (
        select(
            OutsourcingOrderItem.production_plan_item_id.label("pi_id"),
            func.coalesce(func.sum(OutsourcingOrderItem.quantity), 0).label("ordered_qty"),
        )
        .join(OutsourcingOrder, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
        .where(
            OutsourcingOrderItem.production_plan_item_id.is_not(None),
            cast(OutsourcingOrder.status, String) != OutsourcingStatus.CANCELED.value,
        )
        .group_by(OutsourcingOrderItem.production_plan_item_id)
        .subquery()
    )
    unordered_outsourcing = (await db.execute(
        select(func.count(ProductionPlanItem.id))
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .outerjoin(oo_ordered_subq, ProductionPlanItem.id == oo_ordered_subq.c.pi_id)
        .where(
            or_(
                ProductionPlanItem.course_type.ilike("%OUTSOURCING%"),
                ProductionPlanItem.course_type.like("%외주%"),
            ),
            cast(ProductionPlanItem.status, String).notin_([ProductionStatus.COMPLETED.value, ProductionStatus.CANCELED.value]),
            ProductionPlanItem.quantity > 0,
            cast(ProductionPlan.status, String).notin_([ProductionStatus.COMPLETED.value, ProductionStatus.CANCELED.value]),
            ProductionPlanItem.quantity > func.coalesce(oo_ordered_subq.c.ordered_qty, 0),
        )
    )).scalar() or 0

    po_ordered_subq = (
        select(
            PurchaseOrderItem.production_plan_item_id.label("pi_id"),
            func.coalesce(func.sum(PurchaseOrderItem.quantity), 0).label("ordered_qty"),
        )
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .where(
            PurchaseOrderItem.production_plan_item_id.is_not(None),
            cast(PurchaseOrder.status, String) != PurchaseStatus.CANCELED.value,
        )
        .group_by(PurchaseOrderItem.production_plan_item_id)
        .subquery()
    )
    unordered_material = (await db.execute(
        select(func.count(ProductionPlanItem.id))
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .outerjoin(po_ordered_subq, ProductionPlanItem.id == po_ordered_subq.c.pi_id)
        .where(
            or_(
                ProductionPlanItem.course_type.ilike("%PURCHASE%"),
                ProductionPlanItem.course_type.like("%구매%"),
            ),
            cast(ProductionPlanItem.status, String).notin_([ProductionStatus.COMPLETED.value, ProductionStatus.CANCELED.value]),
            ProductionPlanItem.quantity > 0,
            cast(ProductionPlan.status, String).notin_([ProductionStatus.COMPLETED.value, ProductionStatus.CANCELED.value]),
            ProductionPlanItem.quantity > func.coalesce(po_ordered_subq.c.ordered_qty, 0),
        )
    )).scalar() or 0

    # MRP 미발주 소요량 부족 품목수 (purchasing.py get_unordered_requirements 동일 로직)
    mrp_po_subq = (
        select(
            PurchaseOrderItem.product_id,
            func.sum(PurchaseOrderItem.quantity - PurchaseOrderItem.received_quantity).label("open_qty"),
        )
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .where(cast(PurchaseOrder.status, String).in_([
            PurchaseStatus.PENDING.value,
            PurchaseStatus.ORDERED.value,
            PurchaseStatus.PARTIAL.value,
        ]))
        .group_by(PurchaseOrderItem.product_id)
        .subquery()
    )
    mrp_stock_subq = (
        select(
            Stock.product_id,
            func.sum(Stock.current_quantity).label("live_stock"),
        )
        .group_by(Stock.product_id)
        .subquery()
    )
    completed_plan_subq = select(ProductionPlan.id).where(
        cast(ProductionPlan.status, String) == ProductionStatus.COMPLETED.value
    )
    mrp_rows = (await db.execute(
        select(
            MaterialRequirement.product_id,
            func.sum(MaterialRequirement.required_quantity).label("total_required"),
            mrp_po_subq.c.open_qty,
            mrp_stock_subq.c.live_stock,
        )
        .outerjoin(mrp_po_subq, MaterialRequirement.product_id == mrp_po_subq.c.product_id)
        .outerjoin(mrp_stock_subq, MaterialRequirement.product_id == mrp_stock_subq.c.product_id)
        .where(
            MaterialRequirement.status == "PENDING",
            or_(
                MaterialRequirement.plan_id.is_(None),
                MaterialRequirement.plan_id.notin_(completed_plan_subq),
            ),
        )
        .group_by(MaterialRequirement.product_id, mrp_po_subq.c.open_qty, mrp_stock_subq.c.live_stock)
    )).all()

    mrp_pids = [r[0] for r in mrp_rows]
    linked_mrp_map: Dict[int, int] = {}
    if mrp_pids:
        linked_rows = (await db.execute(
            select(
                MaterialRequirement.product_id,
                func.sum(PurchaseOrderItem.quantity),
            )
            .join(PurchaseOrderItem, PurchaseOrderItem.material_requirement_id == MaterialRequirement.id)
            .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
            .where(
                MaterialRequirement.product_id.in_(mrp_pids),
                MaterialRequirement.status == "PENDING",
                cast(PurchaseOrder.status, String) != PurchaseStatus.CANCELED.value,
            )
            .group_by(MaterialRequirement.product_id)
        )).all()
        linked_mrp_map = {pid: int(q or 0) for pid, q in linked_rows}

    unordered_mrp = 0
    for pid, total_req, open_qty, live_stock in mrp_rows:
        linked_qty = linked_mrp_map.get(pid, 0)
        covered = max(int(live_stock or 0) + int(open_qty or 0), linked_qty)
        if max(0, int(total_req or 0) - covered) > 0:
            unordered_mrp += 1

    # 소모품 미발주
    cw_ordered_subq = (
        select(
            PurchaseOrderItem.consumable_purchase_wait_id.label("cw_id"),
            func.coalesce(func.sum(PurchaseOrderItem.quantity), 0).label("ordered_qty"),
        )
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .where(
            PurchaseOrderItem.consumable_purchase_wait_id.is_not(None),
            cast(PurchaseOrder.status, String) != PurchaseStatus.CANCELED.value,
        )
        .group_by(PurchaseOrderItem.consumable_purchase_wait_id)
        .subquery()
    )
    unordered_consumable = (await db.execute(
        select(func.count(ConsumablePurchaseWait.id))
        .outerjoin(ApprovalDocument, ConsumablePurchaseWait.approval_id == ApprovalDocument.id)
        .outerjoin(cw_ordered_subq, ConsumablePurchaseWait.id == cw_ordered_subq.c.cw_id)
        .where(
            ConsumablePurchaseWait.status == "PENDING",
            or_(
                ConsumablePurchaseWait.approval_id.is_(None),
                ApprovalDocument.deleted_at.is_(None),
            ),
            ConsumablePurchaseWait.quantity > func.coalesce(cw_ordered_subq.c.ordered_qty, 0),
        )
    )).scalar() or 0

    # 6. 입고대기건수 (자재구매, 소모품구매, 외주발주)
    waiting_po_rows = (await db.execute(
        select(PurchaseOrder.purchase_type, func.count(PurchaseOrder.id))
        .where(cast(PurchaseOrder.status, String).in_([
            PurchaseStatus.PENDING.value,
            PurchaseStatus.ORDERED.value,
            PurchaseStatus.PARTIAL.value,
        ]))
        .group_by(PurchaseOrder.purchase_type)
    )).all()
    rec_wait_material = 0
    rec_wait_consumable = 0
    for p_type, cnt in waiting_po_rows:
        if p_type == "CONSUMABLE":
            rec_wait_consumable += int(cnt or 0)
        else:
            rec_wait_material += int(cnt or 0)

    rec_wait_outsourcing = (await db.execute(
        select(func.count(OutsourcingOrder.id))
        .where(cast(OutsourcingOrder.status, String).in_([
            OutsourcingStatus.PENDING.value,
            OutsourcingStatus.ORDERED.value,
            OutsourcingStatus.PARTIAL.value,
        ]))
    )).scalar() or 0

    # 7. 나의 전자결재 현황
    my_pending_count = (await db.execute(
        select(func.count(ApprovalDocument.id)).where(
            ApprovalDocument.author_id == current_user.id,
            ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
            ApprovalDocument.deleted_at.is_(None),
        )
    )).scalar() or 0

    my_rejected_count = (await db.execute(
        select(func.count(ApprovalDocument.id)).where(
            ApprovalDocument.author_id == current_user.id,
            ApprovalDocument.status == ApprovalStatus.REJECTED,
            ApprovalDocument.deleted_at.is_(None),
        )
    )).scalar() or 0

    waiting_for_me_count = (await db.execute(
        select(func.count(ApprovalDocument.id))
        .join(ApprovalStep)
        .where(
            ApprovalStep.approver_id == current_user.id,
            ApprovalStep.status == "PENDING",
            ApprovalDocument.current_sequence == ApprovalStep.sequence,
            ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
            ApprovalDocument.deleted_at.is_(None),
        )
    )).scalar() or 0

    # 8. 최근 수주 (6건)
    recent_orders_res = (await db.execute(
        select(SalesOrder)
        .options(selectinload(SalesOrder.partner), selectinload(SalesOrder.items))
        .where(SalesOrder.status != OrderStatus.CANCELLED)
        .order_by(SalesOrder.order_date.desc(), SalesOrder.id.desc())
        .limit(6)
    )).scalars().all()
    recent_orders = [
        {
            "id": o.id,
            "order_no": o.order_no,
            "partner_name": o.partner.name if o.partner else "-",
            "total_amount": float(o.total_amount or 0),
            "currency": (o.items[0].currency if o.items else "KRW") or "KRW",
            "status": getattr(o.status, "value", str(o.status)),
            "order_date": o.order_date.isoformat() if o.order_date else None,
        }
        for o in recent_orders_res
    ]

    # 9. 납기 임박 / 지연 (5건)
    urgent_res = (await db.execute(
        select(SalesOrder)
        .options(selectinload(SalesOrder.partner))
        .where(
            SalesOrder.status.notin_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED, OrderStatus.CANCELLED]),
            SalesOrder.delivery_date.is_not(None),
            SalesOrder.delivery_date >= today - timedelta(days=30),
            SalesOrder.delivery_date <= today + timedelta(days=7),
        )
        .order_by(SalesOrder.delivery_date.asc())
        .limit(5)
    )).scalars().all()
    urgent_deliveries = [
        {
            "id": o.id,
            "order_no": o.order_no,
            "partner_name": o.partner.name if o.partner else "-",
            "delivery_date": o.delivery_date.isoformat() if o.delivery_date else None,
            "diff_days": (o.delivery_date - today).days if o.delivery_date else 0,
        }
        for o in urgent_res
    ]

    # 10. 발주 TOP 5 거래처 (당해연도 수주 기준, USD→KRW 환산)
    top_cust_rows = (await db.execute(
        select(
            Partner.name,
            func.coalesce(func.sum(order_amt_krw), 0.0).label("revenue"),
        )
        .select_from(SalesOrder)
        .join(SalesOrderItem, SalesOrder.id == SalesOrderItem.order_id)
        .join(Partner, SalesOrder.partner_id == Partner.id)
        .where(
            SalesOrder.status != OrderStatus.CANCELLED,
            SalesOrder.order_date.is_not(None),
            SalesOrder.order_date >= year_start,
            SalesOrder.order_date <= year_end,
        )
        .group_by(Partner.id, Partner.name)
        .order_by(func.sum(order_amt_krw).desc())
        .limit(5)
    )).all()
    top_customers = [
        {"name": name or "알 수 없음", "revenue": round(float(rev or 0.0), 2)}
        for name, rev in top_cust_rows
    ]

    # 11. 품질 결함 현황 및 최근 결함 5건
    defect_count_rows = (await db.execute(
        select(QualityDefect.status, func.count(QualityDefect.id)).group_by(QualityDefect.status)
    )).all()
    status_label_map = {
        DefectStatus.OCCURRED.value: "발생(미해결)",
        DefectStatus.RESOLVED.value: "해결완료",
    }
    defect_status_counts = []
    unresolved_defects = 0
    for st, cnt in defect_count_rows:
        st_val = getattr(st, "value", str(st))
        cnt_int = int(cnt or 0)
        if st_val != DefectStatus.RESOLVED.value:
            unresolved_defects += cnt_int
        defect_status_counts.append({
            "status": st_val,
            "name": status_label_map.get(st_val, st_val),
            "value": cnt_int,
        })

    recent_defect_rows = (await db.execute(
        select(
            QualityDefect.id,
            QualityDefect.defect_date,
            QualityDefect.defect_reason,
            QualityDefect.status,
            Product.name.label("product_name"),
            ProductionPlanItem.process_name.label("process_name"),
        )
        .select_from(QualityDefect)
        .outerjoin(ProductionPlanItem, QualityDefect.plan_item_id == ProductionPlanItem.id)
        .outerjoin(Product, ProductionPlanItem.product_id == Product.id)
        .order_by(QualityDefect.defect_date.desc(), QualityDefect.id.desc())
        .limit(5)
    )).all()
    recent_defects = [
        {
            "id": r.id,
            "defect_date": r.defect_date.isoformat() if r.defect_date else None,
            "product_name": r.product_name or "-",
            "process_name": r.process_name or "-",
            "defect_reason": r.defect_reason or "-",
            "status": getattr(r.status, "value", str(r.status)),
        }
        for r in recent_defect_rows
    ]

    # 조회 가능 연도 목록 (수주 + 회계자료 + 최근 3개년)
    so_years = (await db.execute(
        select(extract("year", SalesOrder.order_date)).where(SalesOrder.order_date.is_not(None)).distinct()
    )).all()
    acc_years = (await db.execute(
        select(AccountingMonthlyRecord.year).distinct()
    )).all()
    year_set = {now.year, now.year - 1, now.year - 2, target_year}
    for (yv,) in so_years:
        if yv is not None:
            year_set.add(int(yv))
    for (yv,) in acc_years:
        if yv is not None:
            year_set.add(int(yv))

    return {
        "year": target_year,
        "month": target_month,
        "exchange_rate": exchange_rate,
        "available_years": sorted(year_set, reverse=True),
        "major_groups": major_groups,
        "financial": financial,
        "operations": {
            "production_in_progress": int(production_in_progress),
            "delivery_waiting": {
                "total": prod_comp_cnt + partial_deliv_cnt,
                "production_completed": prod_comp_cnt,
                "partially_delivered": partial_deliv_cnt,
            },
            "unordered": {
                "total": int(unordered_outsourcing) + int(unordered_material) + int(unordered_mrp) + int(unordered_consumable),
                "outsourcing": int(unordered_outsourcing),
                "material": int(unordered_material),
                "mrp": int(unordered_mrp),
                "consumable": int(unordered_consumable),
            },
            "receiving_waiting": {
                "total": rec_wait_material + rec_wait_consumable + int(rec_wait_outsourcing),
                "material": rec_wait_material,
                "consumable": rec_wait_consumable,
                "outsourcing": int(rec_wait_outsourcing),
            },
        },
        "my_approval": {
            "my_pending_count": int(my_pending_count),
            "my_rejected_count": int(my_rejected_count),
            "waiting_for_me_count": int(waiting_for_me_count),
        },
        "monthly_trends": monthly_trends,
        "recent_orders": recent_orders,
        "urgent_deliveries": urgent_deliveries,
        "top_customers": top_customers,
        "defect_summary": {
            "unresolved_count": unresolved_defects,
            "status_counts": defect_status_counts,
        },
        "recent_defects": recent_defects,
    }
