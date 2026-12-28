from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import func, extract, and_, or_, String, case
from typing import List, Optional, Dict, Any
from datetime import date

from app.api.deps import get_db
from app.models.sales import SalesOrder, SalesOrderItem, OrderStatus, DeliveryHistory, DeliveryHistoryItem
from app.models.purchasing import PurchaseOrder, PurchaseOrderItem, OutsourcingOrder, OutsourcingOrderItem, PurchaseStatus, OutsourcingStatus
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus
from app.models.quality import QualityDefect, CustomerComplaint, DefectStatus
from app.models.product import Product, ProductGroup
from app.models.basics import Partner, AccountingMonthlyRecord, ACCOUNTING_EXPENSE_FIELDS
from app.core.timezone import now_kst
from app.models.inventory import StockProduction
from app.models.approval import ApprovalDocument, ApprovalStatus, DocumentType

router = APIRouter()

# 매출 귀속 기준일: 세금계산서 발행일이 지정되어 있으면 해당 날짜, 없으면 납품일
EFFECTIVE_SALES_DATE = func.coalesce(DeliveryHistory.tax_invoice_date, DeliveryHistory.delivery_date)


def get_month_filter(model_attr, year: int, month):
    if month:
        return and_(
            extract('year', model_attr) == year,
            extract('month', model_attr) == month
        )
    else:
        return extract('year', model_attr) == year


async def _build_group_to_major_map(db: AsyncSession) -> Dict[int, Optional[int]]:
    rows = (await db.execute(
        select(ProductGroup.id, ProductGroup.type, ProductGroup.parent_id)
    )).all()
    mapping: Dict[int, Optional[int]] = {}
    for gid, gtype, parent_id in rows:
        if gtype == "MAJOR":
            mapping[gid] = gid
        elif parent_id:
            mapping[gid] = parent_id
        else:
            mapping[gid] = None
    return mapping


async def _get_order_primary_major_group_map(
    db: AsyncSession,
    order_ids: set,
    group_to_major: Optional[Dict[int, Optional[int]]] = None,
) -> Dict[int, Optional[int]]:
    """미등록/미분류 품목(할인 등) 귀속을 위해 수주별 주력 대분류(사업부) ID 조회."""
    clean_ids = [int(oid) for oid in order_ids if oid is not None]
    if not clean_ids:
        return {}
    if group_to_major is None:
        group_to_major = await _build_group_to_major_map(db)

    rows = (await db.execute(
        select(
            SalesOrderItem.order_id,
            Product.group_id,
            SalesOrderItem.quantity,
            SalesOrderItem.unit_price,
        )
        .select_from(SalesOrderItem)
        .join(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrderItem.order_id.in_(clean_ids),
            Product.group_id.is_not(None),
        )
    )).all()

    scores_by_order: Dict[int, Dict[int, float]] = {}
    for oid, gid, qty, price in rows:
        mg_id = group_to_major.get(gid)
        if not mg_id:
            continue
        amt = float(qty or 0) * float(price or 0)
        score = amt if amt > 0 else (abs(amt) * 0.001 + 1e-6)
        bucket = scores_by_order.setdefault(int(oid), {})
        bucket[mg_id] = bucket.get(mg_id, 0.0) + score

    return {
        oid: max(bucket.items(), key=lambda kv: kv[1])[0]
        for oid, bucket in scores_by_order.items()
        if bucket
    }


def _resolve_item_display_name(
    prod_name: Optional[str],
    item_prod_name: Optional[str],
    item_note: Optional[str],
    unit_price: Any,
) -> str:
    name = (prod_name or "").strip() or (item_prod_name or "").strip() or (item_note or "").strip()
    if name:
        return name
    try:
        if float(unit_price or 0) < 0:
            return "할인/조정"
    except (TypeError, ValueError):
        pass
    return "미등록 품목"


@router.get("/orders")
async def get_settlement_orders(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """1. 수주내역: 수주목록(확정상태) 기준"""
    query = select(
        Partner.name.label("partner_name"),
        SalesOrder.order_date,
        Product.name.label("product_name"),
        Product.specification,
        SalesOrderItem.quantity,
        SalesOrderItem.unit_price,
        SalesOrderItem.currency,
        (SalesOrderItem.quantity * SalesOrderItem.unit_price).label("total_price"),
        SalesOrder.id.label("_order_id"),
        Product.group_id.label("_group_id"),
        SalesOrderItem.product_name.label("_item_prod_name"),
        SalesOrderItem.note.label("_item_note"),
    ).select_from(SalesOrder)\
     .join(SalesOrderItem, SalesOrder.id == SalesOrderItem.order_id)\
     .join(Partner, SalesOrder.partner_id == Partner.id)\
     .outerjoin(Product, SalesOrderItem.product_id == Product.id)\
     .where(
         SalesOrder.status != OrderStatus.CANCELLED,
         get_month_filter(SalesOrder.order_date, year, month)
     )

    raw_rows = [dict(r._mapping) for r in (await db.execute(query)).all()]

    group_to_major: Dict[int, Optional[int]] = {}
    order_fallback_major: Dict[int, Optional[int]] = {}
    if major_group_id:
        group_to_major = await _build_group_to_major_map(db)
        fallback_ids = {
            row["_order_id"]
            for row in raw_rows
            if row["_order_id"] and not group_to_major.get(row["_group_id"])
        }
        if fallback_ids:
            order_fallback_major = await _get_order_primary_major_group_map(db, fallback_ids, group_to_major)

    results = []
    for row in raw_rows:
        oid = row.pop("_order_id", None)
        gid = row.pop("_group_id", None)
        item_prod_name = row.pop("_item_prod_name", None)
        item_note = row.pop("_item_note", None)
        if major_group_id:
            eff_mg = group_to_major.get(gid) if gid else None
            if eff_mg is None and oid is not None:
                eff_mg = order_fallback_major.get(int(oid))
            if eff_mg != major_group_id:
                continue
        row["product_name"] = _resolve_item_display_name(
            row.get("product_name"), item_prod_name, item_note, row.get("unit_price")
        )
        results.append(row)
    return results

@router.get("/sales")
async def get_settlement_sales(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """2. 매출내역: 납품완료 + 거래명세서가 발행된 부분납품 포함"""

    # ── Query 1 [수정]: DELIVERY_COMPLETED / DELIVERED 수주
    # 반드시 DeliveryHistory 기준으로 집계해야 분할납품 시 각 납품일이 정확히 반영됨
    # 세금계산서 발행일(tax_invoice_date)이 별도 지정된 경우 매출 기준일로 우선 사용
    q1 = select(
        Partner.name.label("partner_name"),
        SalesOrder.order_date,
        DeliveryHistory.delivery_date.label("delivery_date"),
        DeliveryHistory.tax_invoice_date.label("tax_invoice_date"),
        EFFECTIVE_SALES_DATE.label("sales_date"),
        Product.name.label("product_name"),
        Product.specification,
        DeliveryHistoryItem.quantity,
        SalesOrderItem.unit_price,
        SalesOrderItem.currency,
        (DeliveryHistoryItem.quantity * SalesOrderItem.unit_price).label("total_price"),
        DeliveryHistory.order_id.label("_order_id"),
        Product.group_id.label("_group_id"),
        SalesOrderItem.product_name.label("_item_prod_name"),
        SalesOrderItem.note.label("_item_note"),
    ).select_from(DeliveryHistory)\
     .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)\
     .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)\
     .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)\
     .join(Partner, SalesOrder.partner_id == Partner.id)\
     .outerjoin(Product, SalesOrderItem.product_id == Product.id)\
     .where(
         SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
         get_month_filter(EFFECTIVE_SALES_DATE, year, month)
     )

    # ── Query 2: 거래명세서(statement_json)가 발행된 부분납품 수주 ─────────────────
    # PARTIALLY_DELIVERED 상태여도 해당월에 statement_json이 있으면 매출 집계 포함
    # 수량: DeliveryHistoryItem.quantity (실제 납품 수량)
    # 단가: SalesOrderItem.unit_price (수주 단가)
    q2 = select(
        Partner.name.label("partner_name"),
        SalesOrder.order_date,
        DeliveryHistory.delivery_date.label("delivery_date"),
        DeliveryHistory.tax_invoice_date.label("tax_invoice_date"),
        EFFECTIVE_SALES_DATE.label("sales_date"),
        Product.name.label("product_name"),
        Product.specification,
        DeliveryHistoryItem.quantity,
        SalesOrderItem.unit_price,
        SalesOrderItem.currency,
        (DeliveryHistoryItem.quantity * SalesOrderItem.unit_price).label("total_price"),
        DeliveryHistory.statement_json.label("_stmt_json"),
        DeliveryHistory.order_id.label("_order_id"),
        Product.group_id.label("_group_id"),
        SalesOrderItem.product_name.label("_item_prod_name"),
        SalesOrderItem.note.label("_item_note"),
    ).select_from(DeliveryHistory)\
     .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)\
     .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)\
     .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)\
     .join(Partner, SalesOrder.partner_id == Partner.id)\
     .outerjoin(Product, SalesOrderItem.product_id == Product.id)\
     .where(
         SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
         or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True),  # noqa: E712
         get_month_filter(EFFECTIVE_SALES_DATE, year, month)
     )

    res1 = await db.execute(q1)
    res2 = await db.execute(q2)

    combined_rows = [dict(r._mapping) for r in res1]
    for r in res2:
        row_dict = dict(r._mapping)
        stmt_j = row_dict.pop("_stmt_json", None)
        if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
            continue
        combined_rows.append(row_dict)

    group_to_major: Dict[int, Optional[int]] = {}
    order_fallback_major: Dict[int, Optional[int]] = {}
    if major_group_id:
        group_to_major = await _build_group_to_major_map(db)
        fallback_ids = {
            row["_order_id"]
            for row in combined_rows
            if row["_order_id"] and not group_to_major.get(row["_group_id"])
        }
        if fallback_ids:
            order_fallback_major = await _get_order_primary_major_group_map(db, fallback_ids, group_to_major)

    results = []
    for row in combined_rows:
        oid = row.pop("_order_id", None)
        gid = row.pop("_group_id", None)
        item_prod_name = row.pop("_item_prod_name", None)
        item_note = row.pop("_item_note", None)
        if major_group_id:
            eff_mg = group_to_major.get(gid) if gid else None
            if eff_mg is None and oid is not None:
                eff_mg = order_fallback_major.get(int(oid))
            if eff_mg != major_group_id:
                continue
        row["product_name"] = _resolve_item_display_name(
            row.get("product_name"), item_prod_name, item_note, row.get("unit_price")
        )
        results.append(row)

    return results


@router.get("/purchases")
async def get_settlement_purchases(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    dept: Optional[str] = Query(None),  # 특수 필터: "소모품" 전달 시 소모품만 조회
    db: AsyncSession = Depends(get_db)
):
    """3. 매입내역: 구매발주서 + 외주발주서 기준 (실제 입고일 기준)"""
    data = []
    
    # Material/Consumable Purchases - 실제 입고일(actual_delivery_date) 기준
    p_query = select(
        PurchaseOrder.purchase_type.label("category"),
        Partner.name.label("partner_name"),
        PurchaseOrder.order_date,
        PurchaseOrder.actual_delivery_date.label("delivery_date"),
        Product.name.label("product_name"),
        Product.specification,
        PurchaseOrderItem.quantity,
        PurchaseOrderItem.unit_price,
        (PurchaseOrderItem.quantity * PurchaseOrderItem.unit_price).label("total_price"),
        PurchaseOrderItem.currency
    ).select_from(PurchaseOrder)\
     .join(PurchaseOrderItem, PurchaseOrder.id == PurchaseOrderItem.purchase_order_id)\
     .join(Partner, PurchaseOrder.partner_id == Partner.id)\
     .join(Product, PurchaseOrderItem.product_id == Product.id)\
     .where(
         PurchaseOrder.status == PurchaseStatus.COMPLETED,
         PurchaseOrder.actual_delivery_date != None,
         get_month_filter(PurchaseOrder.actual_delivery_date, year, month)
     )
    
    # Outsourcing Purchases - 실제 납품일(actual_delivery_date) 기준
    o_query = select(
        func.cast("OUTSOURCING", String).label("category"),
        Partner.name.label("partner_name"),
        OutsourcingOrder.order_date,
        OutsourcingOrder.actual_delivery_date.label("delivery_date"),
        Product.name.label("product_name"),
        Product.specification,
        OutsourcingOrderItem.quantity,
        OutsourcingOrderItem.unit_price,
        (OutsourcingOrderItem.quantity * OutsourcingOrderItem.unit_price).label("total_price"),
        func.cast("KRW", String).label("currency")
    ).select_from(OutsourcingOrder)\
     .join(OutsourcingOrderItem, OutsourcingOrder.id == OutsourcingOrderItem.outsourcing_order_id)\
     .join(Partner, OutsourcingOrder.partner_id == Partner.id)\
     .outerjoin(Product, OutsourcingOrderItem.product_id == Product.id)\
     .where(
         OutsourcingOrder.status == OutsourcingStatus.COMPLETED,
         OutsourcingOrder.actual_delivery_date != None,
         get_month_filter(OutsourcingOrder.actual_delivery_date, year, month)
     )

    # 소모품 필터: dept='소모품' 이거나 major_group_id 없이 소모품 전용 조회인 경우
    is_consumable_filter = (dept == '소모품')

    if is_consumable_filter:
        # 소모품만 조회: p_query는 purchase_type=CONSUMABLE만, o_query는 제외
        p_query = p_query.where(PurchaseOrder.purchase_type == 'CONSUMABLE')
        res_p = await db.execute(p_query)
        data.extend([dict(r._mapping) for r in res_p])
    else:
        if major_group_id:
            subq = select(ProductGroup.id).where(ProductGroup.parent_id == major_group_id)
            # 소모품(CONSUMABLE) 발주는 product group 대신 별도 분류이므로 제품그룹 필터에서 제외
            p_query = p_query.where(
                PurchaseOrder.purchase_type != 'CONSUMABLE',
                and_(Product.group_id.in_(subq) | (Product.group_id == major_group_id))
            )
            o_query = o_query.where(and_(Product.group_id.in_(subq) | (Product.group_id == major_group_id)))
        else:
            # 전체 조회: 소모품 PurchaseOrder는 product group 무관하게 포함
            pass

        res_p = await db.execute(p_query)
        res_o = await db.execute(o_query)
        data.extend([dict(r._mapping) for r in res_p])
        data.extend([dict(r._mapping) for r in res_o])

    # --- 내부기안 대금지급 건 추가 집계 ---
    import re as _re
    from datetime import date as _date

    # major_group_id가 선택된 경우 해당 그룹의 이름을 조회하여 기안부서 필터로 사용
    dept_filter_name: Optional[str] = None
    if dept and dept != '소모품':
        dept_filter_name = dept
    elif major_group_id:
        grp_res = await db.execute(
            select(ProductGroup.name).where(ProductGroup.id == major_group_id)
        )
        grp_row = grp_res.first()
        if grp_row:
            dept_filter_name = grp_row[0]

    # 소모품 필터가 아닐 때만 대금지급기안 집계
    if not is_consumable_filter:
        payment_query = select(ApprovalDocument).where(
            ApprovalDocument.doc_type == DocumentType.INTERNAL_DRAFT,
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.deleted_at == None
        )
        payment_res = await db.execute(payment_query)
        payment_docs = payment_res.scalars().all()
    else:
        payment_docs = []

    for doc in payment_docs:
        content = doc.content or {}
        if content.get('draft_type') != 'PAYMENT':
            continue

        # [FIX] 사업부 필터: 기안부서(dept)가 선택된 그룹명과 일치하는 건만 포함
        if dept_filter_name:
            doc_dept = (content.get('dept') or '').strip()
            if doc_dept != dept_filter_name:
                continue

        # 기안일자 파싱 (항목별 거래명세서 날짜 없으면 폴백)
        request_date_str = content.get('request_date')
        try:
            fallback_date = _date.fromisoformat(request_date_str) if request_date_str else None
        except Exception:
            fallback_date = None
        if not fallback_date and doc.created_at:
            fallback_date = doc.created_at.date()

        # 거래처명: content.partner_for_title 우선 사용, 없으면 title에서 파싱
        partner_name = content.get('partner_for_title', '').strip()
        if not partner_name:
            import re as _re
            title = doc.title or ''
            m = _re.match(r'^\[(.+?)\]-', title)
            partner_name = m.group(1).strip() if m else title.strip()

        currency = content.get('currency', 'KRW')
        items = content.get('items', [])
        for item in items:
            amount = float(item.get('amount', 0) or 0)
            quantity = float(item.get('quantity', 0) or 0)
            if amount == 0 and quantity == 0:
                continue
            # 항목별 거래명세서 날짜 우선, 없으면 기안일자 폴백
            trade_date_str = item.get('trade_date', '')
            try:
                item_date = _date.fromisoformat(trade_date_str) if trade_date_str else None
            except Exception:
                item_date = None
            effective_date = item_date or fallback_date
            if not effective_date:
                continue
            if effective_date.year != year or (month and effective_date.month != month):
                continue
            data.append({
                'category': 'PAYMENT',
                'partner_name': partner_name,
                'order_date': effective_date,
                'delivery_date': effective_date,
                'product_name': item.get('name', ''),
                'specification': item.get('spec', ''),
                'quantity': quantity,
                'unit_price': float(item.get('unit_price', 0) or 0),
                'total_price': amount,
                'currency': currency,
                'dept': (content.get('dept') or '').strip(),
            })

    return data

@router.get("/production")
async def get_settlement_production(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """4. 생산내역: 생산관리(생산완료) 기준 - 실제 완료일(actual_completion_date) 기준
       - 완료일 없는 경우 updated_at(최근수정일)을 폴백으로 사용
       - 수주생산: SalesOrder → Partner(고객사), SalesOrder.order_date(수주일)
       - 재고생산: StockProduction → Partner(고객사), StockProduction.request_date(요청일)
    """
    # StockProduction 전용 Partner alias
    StockPartner = Partner.__table__.alias("stock_partner")

    # 생산완료일 폴백: actual_completion_date 없으면 updated_at의 날짜 부분 사용
    effective_end_col = func.coalesce(
        ProductionPlan.actual_completion_date,
        func.date(ProductionPlan.updated_at)
    )

    query = select(
        ProductionPlan.id.label("plan_id"),
        Product.id.label("product_id"),
        func.coalesce(Partner.name, StockPartner.c.name).label("partner_name"),
        func.coalesce(SalesOrder.order_date, StockProduction.request_date).label("order_date"),
        effective_end_col.label("end_date"),
        Product.name.label("product_name"),
        Product.specification,
        func.max(ProductionPlanItem.quantity).label("quantity"),
        # 수주합계금액: 수주품목의 수량 × 단가 (재고생산은 NULL)
        func.max(SalesOrderItem.quantity * SalesOrderItem.unit_price).label("order_amount"),
        func.sum(ProductionPlanItem.cost).label("process_cost")
    ).select_from(ProductionPlan)\
     .join(ProductionPlanItem, ProductionPlanItem.plan_id == ProductionPlan.id)\
     .outerjoin(SalesOrder, ProductionPlan.order_id == SalesOrder.id)\
     .outerjoin(Partner, SalesOrder.partner_id == Partner.id)\
     .outerjoin(SalesOrderItem, and_(
         SalesOrderItem.order_id == SalesOrder.id,
         SalesOrderItem.product_id == ProductionPlanItem.product_id
     ))\
     .outerjoin(StockProduction, ProductionPlan.stock_production_id == StockProduction.id)\
     .outerjoin(StockPartner, StockProduction.partner_id == StockPartner.c.id)\
     .join(Product, ProductionPlanItem.product_id == Product.id)\
     .where(
         ProductionPlan.status == ProductionStatus.COMPLETED,
         get_month_filter(effective_end_col, year, month)
     )\
     .group_by(
         ProductionPlan.id,
         Product.id,
         Partner.name,
         StockPartner.c.name,
         SalesOrder.order_date,
         StockProduction.request_date,
         ProductionPlan.actual_completion_date,
         ProductionPlan.updated_at,
         Product.name,
         Product.specification
     )

    if major_group_id:
        subq = select(ProductGroup.id).where(ProductGroup.parent_id == major_group_id)
        query = query.where(and_(Product.group_id.in_(subq) | (Product.group_id == major_group_id)))

    result = await db.execute(query)
    return [dict(r._mapping) for r in result]


@router.get("/production/{plan_id}/processes")
async def get_production_plan_processes(
    plan_id: int,
    product_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """생산계획 공정별 공정비용 상세 조회 (더블클릭 팝업용)
    - product_id 전달 시 해당 품목의 공정만 조회 (다품목 수주 지원)
    - completed_quantity는 DB 컬럼이 아니므로 WorkLogItem.good_quantity 합계로 계산.
    """
    from app.models.production import WorkLogItem

    # 공정별 작업실적 합계 서브쿼리
    completed_subq = (
        select(
            WorkLogItem.plan_item_id,
            func.sum(WorkLogItem.good_quantity).label("completed_qty")
        )
        .group_by(WorkLogItem.plan_item_id)
        .subquery()
    )

    stmt = (
        select(
            ProductionPlanItem.process_name,
            ProductionPlanItem.course_type,
            ProductionPlanItem.status,
            ProductionPlanItem.quantity,
            ProductionPlanItem.cost,
            func.coalesce(completed_subq.c.completed_qty, 0).label("completed_quantity"),
        )
        .outerjoin(completed_subq, completed_subq.c.plan_item_id == ProductionPlanItem.id)
        .where(ProductionPlanItem.plan_id == plan_id)
        .order_by(ProductionPlanItem.sequence)
    )

    # 품목 필터: 다품목 수주에서 해당 품목 공정만 조회
    if product_id is not None:
        stmt = stmt.where(ProductionPlanItem.product_id == product_id)

    result = await db.execute(stmt)

    rows = []
    for r in result:
        row = dict(r._mapping)
        # PURCHASE/OUTSOURCING 완료 공정은 수량 = 완료수량으로 처리
        if row.get("course_type") in ("PURCHASE", "OUTSOURCING") and str(row.get("status")) in ("COMPLETED", "ProductionStatus.COMPLETED"):
            row["completed_quantity"] = row["quantity"]
        rows.append(row)
    return rows

@router.get("/defects")
async def get_settlement_defects(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """5. 불량발생내역: 품질관리 기준"""
    query = select(
        QualityDefect.defect_date,
        ProductionPlanItem.process_name,
        Partner.name.label("partner_name"),
        Product.name.label("product_name"),
        Product.specification,
        QualityDefect.quantity,
        QualityDefect.amount,
        QualityDefect.resolution_date
    ).select_from(QualityDefect)\
     .join(SalesOrder, QualityDefect.order_id == SalesOrder.id)\
     .join(Partner, SalesOrder.partner_id == Partner.id)\
     .join(ProductionPlanItem, QualityDefect.plan_item_id == ProductionPlanItem.id)\
     .join(Product, ProductionPlanItem.product_id == Product.id)\
     .where(
         get_month_filter(QualityDefect.defect_date, year, month)
     )

    if major_group_id:
        subq = select(ProductGroup.id).where(ProductGroup.parent_id == major_group_id)
        query = query.where(and_(Product.group_id.in_(subq) | (Product.group_id == major_group_id)))

    result = await db.execute(query)
    return [dict(r._mapping) for r in result]

@router.get("/complaints")
async def get_settlement_complaints(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db)
):
    """6. 고객불만접수내역"""
    query = select(
        CustomerComplaint.receipt_date,
        Partner.name.label("partner_name"),
        CustomerComplaint.content,
        CustomerComplaint.status,
        CustomerComplaint.action_note
    ).select_from(CustomerComplaint)\
     .join(Partner, CustomerComplaint.partner_id == Partner.id)\
     .where(
         get_month_filter(CustomerComplaint.receipt_date, year, month)
     )

    # Note: Complaints link to Partner, but not necessarily to a Product Group directly 
    # unless we join via SalesOrder linked to the complaint.
    # For now, we'll keep it simple or follow the major_group_id IF present in linked order.
    
    if major_group_id:
        # If complaint has an order, filter by order's items' product group
        pass # Optional: Implementation depends on how strict the filter should be for complaints

    result = await db.execute(query)
    return [dict(r._mapping) for r in result]


# ─────────────────────────────────────────────────────────────────────────────
# 차트 요약: 사업부별 집계 + 거래처 순위
# ─────────────────────────────────────────────────────────────────────────────
@router.get("/chart-summary")
async def get_chart_summary(
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    exchange_rate: float = Query(default=1350.0, description="USD→KRW 환율"),
    db: AsyncSession = Depends(get_db)
):
    """사업부별 수주/매출/매입/생산/불량/고객불만 집계 + 매출처·매입처 Top10 (USD→KRW 환산 포함)"""

    MinorGrp = ProductGroup.__table__.alias("minor_grp")
    MajorGrp = ProductGroup.__table__.alias("major_grp")
    group_expr = func.coalesce(MajorGrp.c.name, MinorGrp.c.name, "미분류")

    def pd(q, col):
        if year:  q = q.where(extract('year',  col) == year)
        if month: q = q.where(extract('month', col) == month)
        return q

    def with_grp(q):
        return (q
            .outerjoin(MinorGrp, Product.group_id == MinorGrp.c.id)
            .outerjoin(MajorGrp, MinorGrp.c.parent_id == MajorGrp.c.id)
        )

    def row2(res):
        return [{"name": r[0] or "미분류", "value": float(r[1] or 0)}
                for r in res.fetchall()]

    # USD→KRW 환산 CASE 표현식 생성 헬퍼
    def krw_expr(amount_expr, currency_col):
        return case(
            (currency_col == 'USD', amount_expr * exchange_rate),
            else_=amount_expr
        )

    # 수주 (USD 환산)
    so_amount = SalesOrderItem.quantity * SalesOrderItem.unit_price
    r_orders = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   func.sum(krw_expr(so_amount, SalesOrderItem.currency)).label("v"))
            .select_from(SalesOrderItem)
            .join(SalesOrder, SalesOrderItem.order_id == SalesOrder.id)
            .join(Product,    SalesOrderItem.product_id == Product.id)
            .where(SalesOrder.status != OrderStatus.CANCELLED)
            .group_by(group_expr)
        ), SalesOrder.order_date
    ))

    # 매출 (USD 환산) — 납품완료/완납 수주 [수정]
    # 분할납품 시 각 납품 건별 납품일(또는 세금계산서 발행일) 및 수량을 정확히 반영하기 위해 DeliveryHistory 기준 집계
    dhi_amount_full = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    r_sales = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   func.sum(krw_expr(dhi_amount_full, SalesOrderItem.currency)).label("v"))
            .select_from(DeliveryHistory)
            .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
            .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
            .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
            .join(Product, SalesOrderItem.product_id == Product.id)
            .where(SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]))
            .group_by(group_expr)
        ), EFFECTIVE_SALES_DATE
    ))

    # 매출 추가 집계 — 부분납품 중 원본 거래명세서 발행건 (행정용 단독 저장 건 제외, 매출내역 탭과 동일 기준)
    dhi_amount = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    r_sales_partial = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   krw_expr(dhi_amount, SalesOrderItem.currency).label("v"),
                   DeliveryHistory.statement_json.label("stmt_json"))
            .select_from(DeliveryHistory)
            .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
            .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
            .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
            .join(Product, SalesOrderItem.product_id == Product.id)
            .where(
                SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
                or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True)  # noqa: E712
            )
        ), EFFECTIVE_SALES_DATE
    ))

    # 두 매출 소스 합산
    sales_map: dict = {}
    for r in r_sales.fetchall():
        key = r[0] or "미분류"
        sales_map[key] = sales_map.get(key, 0.0) + float(r[1] or 0)
    for r in r_sales_partial.fetchall():
        stmt_j = r[2]
        if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
            continue
        key = r[0] or "미분류"
        sales_map[key] = sales_map.get(key, 0.0) + float(r[1] or 0)
    sales_data = [{"name": k, "value": v} for k, v in sorted(sales_map.items(), key=lambda x: -x[1])]

    # 매입 = 구매발주(자재/MRP, 소모품 제외) + 외주발주 (USD 환산)
    po_amount = PurchaseOrderItem.quantity * PurchaseOrderItem.unit_price
    r_pur_buy = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   func.sum(krw_expr(po_amount, PurchaseOrderItem.currency)).label("v"))
            .select_from(PurchaseOrderItem)
            .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
            .join(Product,       PurchaseOrderItem.product_id == Product.id)
            .where(
                PurchaseOrder.status == PurchaseStatus.COMPLETED,
                PurchaseOrder.purchase_type != 'CONSUMABLE'  # 소모품은 별도 버킷으로 분리
            )
            .group_by(group_expr)
        ), PurchaseOrder.actual_delivery_date
    ))
    # 소모품 PurchaseOrder 별도 집계 → "소모품" 버킷
    r_pur_cons = await db.execute(pd(
        select(func.sum(krw_expr(po_amount, PurchaseOrderItem.currency)).label("v"))
        .select_from(PurchaseOrderItem)
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .where(
            PurchaseOrder.status == PurchaseStatus.COMPLETED,
            PurchaseOrder.purchase_type == 'CONSUMABLE'
        ),
        PurchaseOrder.actual_delivery_date
    ))
    cons_po_total = float((r_pur_cons.scalar() or 0))

    oo_amount = OutsourcingOrderItem.unit_price * OutsourcingOrderItem.quantity
    r_pur_out = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   func.sum(oo_amount).label("v"))   # 외주는 currency 컬럼 없음 → KRW 그대로
            .select_from(OutsourcingOrderItem)
            .join(OutsourcingOrder, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
            .outerjoin(Product, OutsourcingOrderItem.product_id == Product.id)
            .where(OutsourcingOrder.status == OutsourcingStatus.COMPLETED)
            .group_by(group_expr)
        ), OutsourcingOrder.actual_delivery_date
    ))
    # 두 소스 합산 (비소모품)
    pur_map: dict = {}
    for r in r_pur_buy.fetchall():
        grp_key = r[0] or "미분류"
        pur_map[grp_key] = pur_map.get(grp_key, 0.0) + float(r[1] or 0)
    for r in r_pur_out.fetchall():
        grp_key = r[0] or "미분류"
        pur_map[grp_key] = pur_map.get(grp_key, 0.0) + float(r[1] or 0)
    # 소모품 발주 합계를 "소모품" 버킷에 추가
    if cons_po_total > 0:
        pur_map["소모품"] = pur_map.get("소모품", 0.0) + cons_po_total

    # 내부기안 대금지급 건 수집 (chart-summary용)
    import re as _re_chart
    from datetime import date as _date_chart
    _pay_q = select(ApprovalDocument).where(
        ApprovalDocument.doc_type == DocumentType.INTERNAL_DRAFT,
        ApprovalDocument.status == ApprovalStatus.COMPLETED,
        ApprovalDocument.deleted_at == None
    )
    _pay_docs = (await db.execute(_pay_q)).scalars().all()
    _payment_rows = []  # (partner_name, amount_krw)
    for _doc in _pay_docs:
        _cnt = _doc.content or {}
        if _cnt.get('draft_type') != 'PAYMENT':
            continue
        _date_str = _cnt.get('request_date')
        try:
            _fallback_date = _date_chart.fromisoformat(_date_str) if _date_str else None
        except Exception:
            _fallback_date = None
        if not _fallback_date and _doc.created_at:
            _fallback_date = _doc.created_at.date()
        _pname = (_cnt.get('partner_for_title') or '').strip()
        if not _pname:
            _m = _re_chart.match(r'^\[(.+?)\]-', _doc.title or '')
            _pname = _m.group(1).strip() if _m else (_doc.title or '미분류')
        _cur = _cnt.get('currency', 'KRW')
        for _item in (_cnt.get('items') or []):
            _amt = float(_item.get('amount', 0) or 0)
            if _amt == 0:
                continue
            # 항목별 거래명세서 날짜 우선, 없으면 기안일자 폴백
            _td_str = _item.get('trade_date', '')
            try:
                _item_date = _date_chart.fromisoformat(_td_str) if _td_str else None
            except Exception:
                _item_date = None
            _eff_date = _item_date or _fallback_date
            if not _eff_date:
                continue
            if year and _eff_date.year != year:
                continue
            if month and _eff_date.month != month:
                continue
            _amt_krw = _amt * exchange_rate if _cur == 'USD' else _amt
            _dept = (_cnt.get('dept') or '').strip() or '기타(대금지급)'
            _payment_rows.append((_dept, _pname or '미분류', _amt_krw))

    # 대금지급 합계를 기안부서(미입력시 "기타") 그룹으로 추가
    for _dept, _pname, _amt_krw in _payment_rows:
        pur_map[_dept] = pur_map.get(_dept, 0.0) + _amt_krw

    # 소모품 구매신청서(CONSUMABLES_PURCHASE) 완료 결재 문서 → "소모품" 버킷
    from datetime import date as _date_cons
    _cons_q = select(ApprovalDocument).where(
        ApprovalDocument.doc_type == DocumentType.CONSUMABLES_PURCHASE,
        ApprovalDocument.status == ApprovalStatus.COMPLETED,
        ApprovalDocument.deleted_at == None
    )
    _cons_docs = (await db.execute(_cons_q)).scalars().all()
    for _cdoc in _cons_docs:
        _ccnt = _cdoc.content or {}
        _c_date_str = _ccnt.get('request_date')
        try:
            _c_fallback = _date_cons.fromisoformat(_c_date_str) if _c_date_str else None
        except Exception:
            _c_fallback = None
        if not _c_fallback and _cdoc.created_at:
            _c_fallback = _cdoc.created_at.date()
        if not _c_fallback:
            continue
        if year and _c_fallback.year != year:
            continue
        if month and _c_fallback.month != month:
            continue
        # ConsumablesPurchaseForm에는 unit_price가 없으므로 금액 집계는 0 (건수 파악용)
        # pur_map의 소모품 버킷에 항목 수만 표시 (금액 없음 → 건수 * 1원 임시 처리 않고 그냥 누적)
        # 실제 발주가 생성되면 cons_po_total에 포함되므로 중복 방지를 위해 여기서는 포함 안 함
        pass  # 소모품 구매신청서는 금액 데이터가 없어 chart 집계에서는 PO 기준으로만 반영

    purchases_data = [{"name": k, "value": v} for k, v in sorted(pur_map.items(), key=lambda x: -x[1])]


    # 생산 (완료일 폴백)
    eff = func.coalesce(
        ProductionPlan.actual_completion_date,
        func.date(ProductionPlan.updated_at)
    )
    prod_q = with_grp(
        select(group_expr.label("g"),
               func.sum(ProductionPlanItem.cost).label("v"))
        .select_from(ProductionPlanItem)
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .join(Product,        ProductionPlanItem.product_id == Product.id)
        .where(ProductionPlan.status == ProductionStatus.COMPLETED)
        .group_by(group_expr)
    )
    if year:  prod_q = prod_q.where(extract('year',  eff) == year)
    if month: prod_q = prod_q.where(extract('month', eff) == month)
    r_prod = await db.execute(prod_q)

    # 불량
    r_defects = await db.execute(pd(
        with_grp(
            select(group_expr.label("g"),
                   func.sum(QualityDefect.amount).label("v"),
                   func.count(QualityDefect.id).label("cnt"))
            .select_from(QualityDefect)
            .join(ProductionPlanItem, QualityDefect.plan_item_id == ProductionPlanItem.id)
            .join(Product, ProductionPlanItem.product_id == Product.id)
            .group_by(group_expr)
        ), QualityDefect.defect_date
    ))

    # 고객불만
    r_complaints = await db.execute(pd(
        select(Partner.name.label("g"),
               func.count(CustomerComplaint.id).label("v"))
        .select_from(CustomerComplaint)
        .join(Partner, CustomerComplaint.partner_id == Partner.id)
        .group_by(Partner.name),
        CustomerComplaint.receipt_date
    ))

    # 매출처 순위 Top10 (USD 환산 — EFFECTIVE_SALES_DATE 기준, 완납 + 거래명세서 발행 부분납품 포함)
    dhi_amount_rank = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    r_sales_rank_full = await db.execute(pd(
        select(Partner.name.label("g"),
               func.sum(krw_expr(dhi_amount_rank, SalesOrderItem.currency)).label("v"))
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .join(Partner, SalesOrder.partner_id == Partner.id)
        .where(SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]))
        .group_by(Partner.name),
        EFFECTIVE_SALES_DATE
    ))
    r_sales_rank_partial = await db.execute(pd(
        select(Partner.name.label("g"),
               krw_expr(dhi_amount_rank, SalesOrderItem.currency).label("v"),
               DeliveryHistory.statement_json.label("stmt_json"))
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .join(Partner, SalesOrder.partner_id == Partner.id)
        .where(
            SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
            or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True)  # noqa: E712
        ),
        EFFECTIVE_SALES_DATE
    ))
    sales_rank_map: dict = {}
    for r in r_sales_rank_full.fetchall():
        key = r[0] or "미분류"
        sales_rank_map[key] = sales_rank_map.get(key, 0.0) + float(r[1] or 0)
    for r in r_sales_rank_partial.fetchall():
        stmt_j = r[2]
        if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
            continue
        key = r[0] or "미분류"
        sales_rank_map[key] = sales_rank_map.get(key, 0.0) + float(r[1] or 0)
    sales_ranking = [{"name": k, "value": v}
                     for k, v in sorted(sales_rank_map.items(), key=lambda x: -x[1])[:10]]

    # 매입처 순위 Top10 = 구매발주 + 외주발주 합산 (USD 환산)
    po_amount_rank = PurchaseOrderItem.quantity * PurchaseOrderItem.unit_price
    pur_sum_b = func.sum(krw_expr(po_amount_rank, PurchaseOrderItem.currency))
    r_pur_rank_buy = await db.execute(pd(
        select(Partner.name.label("g"), pur_sum_b.label("v"))
        .select_from(PurchaseOrderItem)
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .join(Partner,       PurchaseOrder.partner_id == Partner.id)
        .where(PurchaseOrder.status == PurchaseStatus.COMPLETED)
        .group_by(Partner.name)
        .order_by(pur_sum_b.desc()),
        PurchaseOrder.actual_delivery_date
    ))
    pur_sum_o = func.sum(OutsourcingOrderItem.unit_price * OutsourcingOrderItem.quantity)
    r_pur_rank_out = await db.execute(pd(
        select(Partner.name.label("g"), pur_sum_o.label("v"))
        .select_from(OutsourcingOrderItem)
        .join(OutsourcingOrder, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
        .join(Partner,          OutsourcingOrder.partner_id == Partner.id)
        .where(OutsourcingOrder.status == OutsourcingStatus.COMPLETED)
        .group_by(Partner.name)
        .order_by(pur_sum_o.desc()),
        OutsourcingOrder.actual_delivery_date
    ))
    pur_rank_map: dict = {}
    for r in r_pur_rank_buy.fetchall():
        pur_rank_map[r[0] or "미분류"] = pur_rank_map.get(r[0] or "미분류", 0.0) + float(r[1] or 0)
    for r in r_pur_rank_out.fetchall():
        pur_rank_map[r[0] or "미분류"] = pur_rank_map.get(r[0] or "미분류", 0.0) + float(r[1] or 0)
    # 대금지급 건 거래처별 순위 합산 (pur_rank_map은 거래처명 기준)
    for _dept, _pname, _amt_krw in _payment_rows:
        pur_rank_map[_pname] = pur_rank_map.get(_pname, 0.0) + _amt_krw
    purchase_ranking = [{"name": k, "value": v}
                        for k, v in sorted(pur_rank_map.items(), key=lambda x: -x[1])[:10]]


    return {
        "orders":           row2(r_orders),
        "sales":            sales_data,
        "purchases":        purchases_data,
        "production":       row2(r_prod),
        "defects":          [{"name": r[0] or "미분류", "value": float(r[1] or 0), "count": int(r[2] or 0)}
                             for r in r_defects.fetchall()],
        "complaints":       row2(r_complaints),
        "sales_ranking":    sales_ranking,
        "purchase_ranking": purchase_ranking,
        "accounting":       await _aggregate_accounting(db, year, month, None, exchange_rate),
    }


async def _aggregate_accounting(
    db: AsyncSession,
    year: Optional[int],
    month: Optional[int] = None,
    major_group_id: Optional[int] = None,
    exchange_rate: float = 1350.0,
) -> Dict[str, Any]:
    """회계자료 테이블 집계 (사업부별 매출/매입/손익 + 비용항목별 + 월별, 연구소 시스템 매출 자동 차감 분리 포함)"""
    empty_res = {
        "has_data": False,
        "total_sales": 0.0,
        "total_purchase": 0.0,
        "profit": 0.0,
        "cost_rate": 0.0,
        "profit_rate": 0.0,
        "rnd_deducted_total": 0.0,
        "purchase_merged": False,
        "by_division": [],
        "by_expense": [],
        "by_month": [],
    }

    all_pg_rows = (await db.execute(
        select(ProductGroup.id, ProductGroup.name, ProductGroup.type, ProductGroup.parent_id)
        .order_by(ProductGroup.id)
    )).all()
    bearing_major_id: Optional[int] = None
    rnd_major_id: Optional[int] = None
    rnd_name: str = "연구소"
    for gid, gname, gtype, _ in all_pg_rows:
        if gtype == "MAJOR":
            if bearing_major_id is None and "베어링" in (gname or ""):
                bearing_major_id = gid
            if rnd_major_id is None and "연구소" in (gname or ""):
                rnd_major_id = gid
                rnd_name = gname or "연구소"

    stmt = select(AccountingMonthlyRecord)
    if year:
        stmt = stmt.where(AccountingMonthlyRecord.year == year)
    if month:
        stmt = stmt.where(AccountingMonthlyRecord.month == month)

    rows = (await db.execute(stmt.order_by(AccountingMonthlyRecord.year, AccountingMonthlyRecord.month, AccountingMonthlyRecord.id))).scalars().all()
    if not rows:
        return empty_res

    div_map: Dict[str, Dict[str, Any]] = {}
    month_map: Dict[int, Dict[str, float]] = {}
    bearing_ym_sales: Dict[tuple, float] = {}
    bearing_div_key: Optional[str] = None

    for r in rows:
        raw_name = r.division_name or ""
        if "연구소" in raw_name and r.division_key != "custom:연구기타":
            # 연구소는 회계자료 입력에서 제외되므로 레거시 행 무시
            continue

        if r.division_key == "custom:연구기타" or raw_name in ("연구기타", "사업부외(연구기타)"):
            dkey = "custom:연구기타"
            dname = "사업부외(연구기타)"
            dmg_id = None
        else:
            dkey = r.division_key
            dname = raw_name
            dmg_id = r.major_group_id

        if dkey not in div_map:
            div_map[dkey] = {
                "key": dkey,
                "major_group_id": dmg_id,
                "name": dname,
                "sales_amount": 0.0,
                "purchase_total": 0.0,
                "expenses": {k: 0.0 for k, _ in ACCOUNTING_EXPENSE_FIELDS},
                "is_rnd_deducted": False,
                "rnd_deducted_amount": 0.0,
                "purchase_note": None,
            }
        entry = div_map[dkey]
        s_amt = float(r.sales_amount or 0.0)
        entry["sales_amount"] += s_amt

        is_bearing = (bearing_major_id is not None and dmg_id == bearing_major_id) or ("베어링" in dname)
        if is_bearing:
            bearing_div_key = dkey
            ym = (int(r.year), int(r.month))
            bearing_ym_sales[ym] = bearing_ym_sales.get(ym, 0.0) + s_amt

        row_pur = 0.0
        for k, _ in ACCOUNTING_EXPENSE_FIELDS:
            v = float(getattr(r, k, 0.0) or 0.0)
            entry["expenses"][k] += v
            row_pur += v
        entry["purchase_total"] += row_pur

        m_int = int(r.month or 0)
        if 1 <= m_int <= 12:
            if m_int not in month_map:
                month_map[m_int] = {"sales_amount": 0.0, "purchase_total": 0.0}
            month_map[m_int]["sales_amount"] += s_amt
            month_map[m_int]["purchase_total"] += row_pur

    # 베어링 회계 매출에서 시스템 연구소 매출 차감 분리
    rnd_alloc_total = 0.0
    if bearing_div_key and rnd_major_id is not None and any(v > 0 for v in bearing_ym_sales.values()):
        pg_to_major_acc: Dict[int, Optional[int]] = {
            gid: (gid if gtype == "MAJOR" else (parent_id if parent_id else None))
            for gid, _, gtype, parent_id in all_pg_rows
        }
        rnd_grp_ids = [
            gid for gid, _, _, parent_id in all_pg_rows
            if gid == rnd_major_id or parent_id == rnd_major_id
        ]
        rnd_sys_ym: Dict[tuple, float] = {}
        if rnd_grp_ids:
            dhi_amt = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
            krw_val = case(
                (SalesOrderItem.currency == "USD", dhi_amt * exchange_rate),
                else_=dhi_amt,
            )
            q_rnd_full = (
                select(
                    extract("year", EFFECTIVE_SALES_DATE).label("yy"),
                    extract("month", EFFECTIVE_SALES_DATE).label("mm"),
                    DeliveryHistory.order_id.label("oid"),
                    Product.group_id.label("gid"),
                    func.coalesce(func.sum(krw_val), 0.0).label("v"),
                )
                .select_from(DeliveryHistory)
                .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
                .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
                .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
                .outerjoin(Product, SalesOrderItem.product_id == Product.id)
                .where(
                    SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
                    or_(Product.group_id.in_(rnd_grp_ids), Product.group_id.is_(None)),
                    EFFECTIVE_SALES_DATE.is_not(None),
                )
                .group_by(
                    extract("year", EFFECTIVE_SALES_DATE),
                    extract("month", EFFECTIVE_SALES_DATE),
                    DeliveryHistory.order_id,
                    Product.group_id,
                )
            )
            q_rnd_part = (
                select(
                    extract("year", EFFECTIVE_SALES_DATE).label("yy"),
                    extract("month", EFFECTIVE_SALES_DATE).label("mm"),
                    DeliveryHistory.order_id.label("oid"),
                    Product.group_id.label("gid"),
                    krw_val.label("v"),
                    DeliveryHistory.statement_json.label("stmt_json"),
                )
                .select_from(DeliveryHistory)
                .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
                .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
                .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
                .outerjoin(Product, SalesOrderItem.product_id == Product.id)
                .where(
                    SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
                    or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True),  # noqa: E712
                    or_(Product.group_id.in_(rnd_grp_ids), Product.group_id.is_(None)),
                    EFFECTIVE_SALES_DATE.is_not(None),
                )
            )
            if year:
                q_rnd_full = q_rnd_full.where(extract("year", EFFECTIVE_SALES_DATE) == year)
                q_rnd_part = q_rnd_part.where(extract("year", EFFECTIVE_SALES_DATE) == year)
            if month:
                q_rnd_full = q_rnd_full.where(extract("month", EFFECTIVE_SALES_DATE) == month)
                q_rnd_part = q_rnd_part.where(extract("month", EFFECTIVE_SALES_DATE) == month)

            rnd_full_rows = (await db.execute(q_rnd_full)).all()
            rnd_part_rows = (await db.execute(q_rnd_part)).all()

            fallback_oids = {
                int(oid) for _, _, oid, gid, _ in rnd_full_rows
                if oid and not (pg_to_major_acc.get(gid) if gid else None)
            } | {
                int(oid) for _, _, oid, gid, _, _ in rnd_part_rows
                if oid and not (pg_to_major_acc.get(gid) if gid else None)
            }
            rnd_order_fallback = await _get_order_primary_major_group_map(db, fallback_oids, pg_to_major_acc)

            for yy, mm, oid, gid, v in rnd_full_rows:
                eff_mg = pg_to_major_acc.get(gid) if gid else (rnd_order_fallback.get(int(oid)) if oid else None)
                if eff_mg == rnd_major_id and yy and mm:
                    key_ym = (int(yy), int(mm))
                    rnd_sys_ym[key_ym] = rnd_sys_ym.get(key_ym, 0.0) + float(v or 0.0)
            for yy, mm, oid, gid, v, stmt_j in rnd_part_rows:
                if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
                    continue
                eff_mg = pg_to_major_acc.get(gid) if gid else (rnd_order_fallback.get(int(oid)) if oid else None)
                if eff_mg == rnd_major_id and yy and mm:
                    key_ym = (int(yy), int(mm))
                    rnd_sys_ym[key_ym] = rnd_sys_ym.get(key_ym, 0.0) + float(v or 0.0)

        for key_ym, b_amt in bearing_ym_sales.items():
            r_sys = rnd_sys_ym.get(key_ym, 0.0)
            if b_amt > 0 and r_sys > 0:
                alloc = min(r_sys, b_amt)
                div_map[bearing_div_key]["sales_amount"] -= alloc
                rnd_alloc_total += alloc

        if rnd_alloc_total > 0:
            div_map[bearing_div_key]["rnd_deducted_amount"] = round(rnd_alloc_total, 2)
            div_map[bearing_div_key]["purchase_note"] = "연구소 매입 포함"
            rnd_key = f"group:{rnd_major_id}"
            div_map[rnd_key] = {
                "key": rnd_key,
                "major_group_id": rnd_major_id,
                "name": rnd_name,
                "sales_amount": rnd_alloc_total,
                "purchase_total": 0.0,
                "expenses": {k: 0.0 for k, _ in ACCOUNTING_EXPENSE_FIELDS},
                "is_rnd_deducted": True,
                "rnd_deducted_amount": 0.0,
                "purchase_note": "베어링에 통합",
            }

    target_divs = (
        [d for d in div_map.values() if d.get("major_group_id") == major_group_id]
        if major_group_id is not None
        else list(div_map.values())
    )
    if not target_divs:
        return empty_res

    exp_totals: Dict[str, float] = {k: 0.0 for k, _ in ACCOUNTING_EXPENSE_FIELDS}
    for d in target_divs:
        for k, _ in ACCOUNTING_EXPENSE_FIELDS:
            exp_totals[k] += d["expenses"].get(k, 0.0)

    total_sales = sum(d["sales_amount"] for d in target_divs)
    total_purchase = sum(d["purchase_total"] for d in target_divs)
    purchase_merged = len(target_divs) == 1 and bool(target_divs[0].get("is_rnd_deducted"))
    profit = 0.0 if purchase_merged else (total_sales - total_purchase)
    cost_rate = round((total_purchase / total_sales) * 100, 1) if (total_sales > 0 and not purchase_merged) else 0.0
    profit_rate = round((profit / total_sales) * 100, 1) if (total_sales > 0 and not purchase_merged) else 0.0

    by_division = []
    for d in target_divs:
        d_sales = d["sales_amount"]
        d_pur = d["purchase_total"]
        is_rnd = bool(d.get("is_rnd_deducted"))
        d_profit = 0.0 if is_rnd else (d_sales - d_pur)
        by_division.append({
            **d,
            "sales_amount": round(d_sales, 2),
            "purchase_total": round(d_pur, 2),
            "profit": round(d_profit, 2),
            "cost_rate": round((d_pur / d_sales) * 100, 1) if (d_sales > 0 and not is_rnd) else 0.0,
            "profit_rate": round((d_profit / d_sales) * 100, 1) if (d_sales > 0 and not is_rnd) else 0.0,
        })

    by_expense = [
        {
            "key": k,
            "label": lbl,
            "amount": round(exp_totals[k], 2),
            "ratio": round((exp_totals[k] / total_sales) * 100, 1) if total_sales > 0 else 0.0,
        }
        for k, lbl in ACCOUNTING_EXPENSE_FIELDS
        if exp_totals[k] != 0.0
    ]

    by_month = [
        {
            "month": m_int,
            "sales_amount": round(vals["sales_amount"], 2),
            "purchase_total": round(vals["purchase_total"], 2),
            "profit": round(vals["sales_amount"] - vals["purchase_total"], 2),
        }
        for m_int, vals in sorted(month_map.items())
    ]

    return {
        "has_data": True,
        "total_sales": round(total_sales, 2),
        "total_purchase": round(total_purchase, 2),
        "profit": round(profit, 2),
        "cost_rate": cost_rate,
        "profit_rate": profit_rate,
        "rnd_deducted_total": round(rnd_alloc_total, 2),
        "purchase_merged": purchase_merged,
        "by_division": by_division,
        "by_expense": by_expense,
        "by_month": by_month,
    }


def _calc_yoy_pct(curr: float, prev: float) -> Optional[float]:
    if prev is None or prev == 0:
        return None
    return round(((curr - prev) / abs(prev)) * 100.0, 1)


async def _get_system_sales_total_krw(
    db: AsyncSession,
    year: int,
    month: Optional[int] = None,
    major_group_id: Optional[int] = None,
    exchange_rate: float = 1350.0,
) -> float:
    """매출내역 탭과 동일 기준으로 시스템 매출 합계(원화 환산) 계산"""
    item_amount = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    krw_amount = case(
        (SalesOrderItem.currency == "USD", item_amount * exchange_rate),
        else_=item_amount,
    )

    if major_group_id is None:
        q1 = (
            select(func.coalesce(func.sum(krw_amount), 0.0))
            .select_from(DeliveryHistory)
            .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
            .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
            .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
            .outerjoin(Product, SalesOrderItem.product_id == Product.id)
            .where(
                SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
                EFFECTIVE_SALES_DATE.is_not(None),
                get_month_filter(EFFECTIVE_SALES_DATE, year, month),
            )
        )
        q2 = (
            select(krw_amount.label("amt"), DeliveryHistory.statement_json.label("stmt_json"))
            .select_from(DeliveryHistory)
            .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
            .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
            .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
            .outerjoin(Product, SalesOrderItem.product_id == Product.id)
            .where(
                SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
                or_(DeliveryHistory.statement_json.is_not(None), DeliveryHistory.is_export == True),  # noqa: E712
                EFFECTIVE_SALES_DATE.is_not(None),
                get_month_filter(EFFECTIVE_SALES_DATE, year, month),
            )
        )
        total = float((await db.execute(q1)).scalar() or 0.0)
        for amt, stmt_j in (await db.execute(q2)).all():
            if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
                continue
            total += float(amt or 0.0)
        return round(total, 2)

    q1 = (
        select(
            krw_amount.label("amt"),
            DeliveryHistory.order_id.label("oid"),
            Product.group_id.label("gid"),
        )
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
            EFFECTIVE_SALES_DATE.is_not(None),
            get_month_filter(EFFECTIVE_SALES_DATE, year, month),
        )
    )
    q2 = (
        select(
            krw_amount.label("amt"),
            DeliveryHistory.statement_json.label("stmt_json"),
            DeliveryHistory.order_id.label("oid"),
            Product.group_id.label("gid"),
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
            get_month_filter(EFFECTIVE_SALES_DATE, year, month),
        )
    )
    rows1 = (await db.execute(q1)).all()
    rows2 = (await db.execute(q2)).all()
    group_to_major = await _build_group_to_major_map(db)
    fallback_ids = {
        int(oid) for _, oid, gid in rows1 if oid and not (group_to_major.get(gid) if gid else None)
    } | {
        int(oid) for _, _, oid, gid in rows2 if oid and not (group_to_major.get(gid) if gid else None)
    }
    order_fallback_major = await _get_order_primary_major_group_map(db, fallback_ids, group_to_major)

    total = 0.0
    for amt, oid, gid in rows1:
        eff_mg = group_to_major.get(gid) if gid else (order_fallback_major.get(int(oid)) if oid else None)
        if eff_mg == major_group_id:
            total += float(amt or 0.0)
    for amt, stmt_j, oid, gid in rows2:
        if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
            continue
        eff_mg = group_to_major.get(gid) if gid else (order_fallback_major.get(int(oid)) if oid else None)
        if eff_mg == major_group_id:
            total += float(amt or 0.0)
    return round(total, 2)


@router.get("/accounting-summary")
async def get_settlement_accounting_summary(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    major_group_id: Optional[int] = Query(None),
    exchange_rate: float = Query(default=1350.0),
    db: AsyncSession = Depends(get_db),
):
    """결산관리 매출내역 탭용 회계자료 별도 집계 및 전년(회계/시스템) 비교 조회"""
    curr_acc = await _aggregate_accounting(db, year, month, major_group_id, exchange_rate)
    prev_acc = await _aggregate_accounting(db, year - 1, month, major_group_id, exchange_rate)
    prev_sys_sales = await _get_system_sales_total_krw(db, year - 1, month, major_group_id, exchange_rate)

    curr_acc["prev_year_comparison"] = {
        "year": year - 1,
        "accounting_has_data": prev_acc["has_data"],
        "accounting_sales": prev_acc["total_sales"],
        "system_sales": prev_sys_sales,
    }
    return curr_acc


@router.get("/annual-analysis")
async def get_annual_analysis(
    year: int = Query(...),
    past_years: int = Query(default=3, ge=1, le=5),
    exchange_rate: float = Query(default=1350.0),
    db: AsyncSession = Depends(get_db),
):
    """
    연간실적분석:
    - 월별로 회계자료가 입력된 경우 회계자료를 우선 사용하고, 미입력 월은 시스템자료를 사용
    - 당해연도 월별 매출/매입(사업부별) + 전년대비(%)
    - 당해연도 + 과거 N년(기본 3년) 월별 매출 비교 차트 데이터
    """
    import re as _re_aa
    from datetime import date as _date_aa

    target_years = list(range(year - past_years, year + 1))
    prev_year = year - 1

    # 1. 사업부(대그룹) 및 그룹 매핑 로드
    pg_rows = (await db.execute(
        select(ProductGroup.id, ProductGroup.name, ProductGroup.type, ProductGroup.parent_id)
        .order_by(ProductGroup.id)
    )).all()

    major_groups: List[Dict[str, Any]] = []
    group_to_major: Dict[int, Optional[int]] = {}
    name_to_major_key: Dict[str, str] = {}
    div_meta: Dict[str, Dict[str, Any]] = {}
    bearing_key: Optional[str] = None
    rnd_key: Optional[str] = None
    rnd_major_id: Optional[int] = None

    for gid, gname, gtype, parent_id in pg_rows:
        if gtype == "MAJOR":
            dkey = f"group:{gid}"
            is_rnd = "연구소" in (gname or "")
            major_groups.append({"key": dkey, "major_group_id": gid, "name": gname, "is_rnd": is_rnd})
            div_meta[dkey] = {"key": dkey, "name": gname, "is_major": True, "is_rnd": is_rnd, "major_group_id": gid}
            group_to_major[gid] = gid
            if gname:
                name_to_major_key[gname.strip()] = dkey
            if bearing_key is None and "베어링" in (gname or ""):
                bearing_key = dkey
            if rnd_key is None and is_rnd:
                rnd_key = dkey
                rnd_major_id = gid
        elif parent_id:
            group_to_major[gid] = parent_id
        else:
            group_to_major[gid] = None

    def ensure_div_meta(dkey: str, name: str, is_major: bool = False, is_rnd: bool = False, mg_id: Optional[int] = None):
        if dkey not in div_meta:
            div_meta[dkey] = {
                "key": dkey,
                "name": name,
                "is_major": is_major,
                "is_rnd": is_rnd,
                "major_group_id": mg_id,
            }

    # 데이터 버킷: [year][month][div_key] -> amount
    acc_sales: Dict[int, Dict[int, Dict[str, float]]] = {y: {m: {} for m in range(1, 13)} for y in target_years}
    acc_purchase: Dict[int, Dict[int, Dict[str, float]]] = {y: {m: {} for m in range(1, 13)} for y in [prev_year, year]}
    sys_sales: Dict[int, Dict[int, Dict[str, float]]] = {y: {m: {} for m in range(1, 13)} for y in target_years}
    sys_purchase: Dict[int, Dict[int, Dict[str, float]]] = {y: {m: {} for m in range(1, 13)} for y in [prev_year, year]}

    # 2. 회계자료 로드 (target_years 전체)
    acc_rows = (await db.execute(
        select(AccountingMonthlyRecord).where(AccountingMonthlyRecord.year.in_(target_years))
    )).scalars().all()

    for r in acc_rows:
        y_int = int(r.year or 0)
        m_int = int(r.month or 0)
        if y_int not in acc_sales or not (1 <= m_int <= 12):
            continue
        raw_name = (r.division_name or "").strip()
        if "연구소" in raw_name and r.division_key != "custom:연구기타":
            # 연구소는 회계 입력 제외 대상 (베어링에 통합 입력됨)
            continue

        if r.division_key == "custom:연구기타" or raw_name in ("연구기타", "사업부외(연구기타)"):
            dkey = "custom:연구기타"
            dname = "사업부외(연구기타)"
            ensure_div_meta(dkey, dname)
        elif r.major_group_id and f"group:{r.major_group_id}" in div_meta:
            dkey = f"group:{r.major_group_id}"
        elif raw_name in name_to_major_key:
            dkey = name_to_major_key[raw_name]
        else:
            dname = raw_name or "기타"
            dkey = f"custom:{dname}"
            ensure_div_meta(dkey, dname)

        s_amt = float(r.sales_amount or 0.0)
        if s_amt != 0.0:
            acc_sales[y_int][m_int][dkey] = acc_sales[y_int][m_int].get(dkey, 0.0) + s_amt

        if y_int in acc_purchase:
            p_amt = sum(float(getattr(r, k, 0.0) or 0.0) for k, _ in ACCOUNTING_EXPENSE_FIELDS)
            if p_amt != 0.0:
                acc_purchase[y_int][m_int][dkey] = acc_purchase[y_int][m_int].get(dkey, 0.0) + p_amt

    # 3. 시스템 월별 매출 로드 (target_years 전체)
    s_yr_expr = extract("year", EFFECTIVE_SALES_DATE)
    s_mo_expr = extract("month", EFFECTIVE_SALES_DATE)
    dhi_amt = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    s_krw_val = case((SalesOrderItem.currency == "USD", dhi_amt * exchange_rate), else_=dhi_amt)

    q_sys_sales_full = (
        select(
            s_yr_expr.label("yy"),
            s_mo_expr.label("mm"),
            DeliveryHistory.order_id.label("oid"),
            Product.group_id.label("gid"),
            func.coalesce(func.sum(s_krw_val), 0.0).label("v"),
        )
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
            EFFECTIVE_SALES_DATE.is_not(None),
            s_yr_expr.in_(target_years),
        )
        .group_by(s_yr_expr, s_mo_expr, DeliveryHistory.order_id, Product.group_id)
    )

    q_sys_sales_partial = (
        select(
            s_yr_expr.label("yy"),
            s_mo_expr.label("mm"),
            DeliveryHistory.order_id.label("oid"),
            Product.group_id.label("gid"),
            s_krw_val.label("v"),
            DeliveryHistory.statement_json.label("stmt_json"),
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
            s_yr_expr.in_(target_years),
        )
    )

    full_rows = (await db.execute(q_sys_sales_full)).all()
    partial_rows = (await db.execute(q_sys_sales_partial)).all()

    fallback_order_ids = {
        int(oid) for _, _, oid, gid, _ in full_rows
        if oid and not (group_to_major.get(gid) if gid else None)
    } | {
        int(oid) for _, _, oid, gid, _, _ in partial_rows
        if oid and not (group_to_major.get(gid) if gid else None)
    }
    order_fallback_major = await _get_order_primary_major_group_map(db, fallback_order_ids, group_to_major)

    def _gid_to_key(gid: Optional[int], order_id: Optional[int] = None) -> str:
        mg_id = group_to_major.get(gid) if gid else None
        if mg_id is None and order_id is not None:
            mg_id = order_fallback_major.get(int(order_id))
        if mg_id and f"group:{mg_id}" in div_meta:
            return f"group:{mg_id}"
        ensure_div_meta("other:미분류", "미분류")
        return "other:미분류"

    for yy, mm, oid, gid, v in full_rows:
        if not yy or not mm:
            continue
        y_int, m_int = int(yy), int(mm)
        if y_int in sys_sales and 1 <= m_int <= 12:
            dk = _gid_to_key(gid, oid)
            sys_sales[y_int][m_int][dk] = sys_sales[y_int][m_int].get(dk, 0.0) + float(v or 0.0)

    for yy, mm, oid, gid, v, stmt_j in partial_rows:
        if isinstance(stmt_j, dict) and set(stmt_j.keys()) == {"extra_statements"}:
            continue
        if not yy or not mm:
            continue
        y_int, m_int = int(yy), int(mm)
        if y_int in sys_sales and 1 <= m_int <= 12:
            dk = _gid_to_key(gid, oid)
            sys_sales[y_int][m_int][dk] = sys_sales[y_int][m_int].get(dk, 0.0) + float(v or 0.0)

    # 4. 시스템 월별 매입 로드 (prev_year, year 대상: 구매발주 + 외주발주 + 대금지급기안)
    pur_years = [prev_year, year]
    po_yr_expr = extract("year", PurchaseOrder.actual_delivery_date)
    po_mo_expr = extract("month", PurchaseOrder.actual_delivery_date)
    po_amt = PurchaseOrderItem.quantity * PurchaseOrderItem.unit_price
    po_krw = case((PurchaseOrderItem.currency == "USD", po_amt * exchange_rate), else_=po_amt)

    q_po_non_cons = (
        select(
            po_yr_expr.label("yy"),
            po_mo_expr.label("mm"),
            Product.group_id.label("gid"),
            func.coalesce(func.sum(po_krw), 0.0).label("v"),
        )
        .select_from(PurchaseOrderItem)
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .outerjoin(Product, PurchaseOrderItem.product_id == Product.id)
        .where(
            PurchaseOrder.status == PurchaseStatus.COMPLETED,
            PurchaseOrder.purchase_type != "CONSUMABLE",
            PurchaseOrder.actual_delivery_date.is_not(None),
            po_yr_expr.in_(pur_years),
        )
        .group_by(po_yr_expr, po_mo_expr, Product.group_id)
    )
    for yy, mm, gid, v in (await db.execute(q_po_non_cons)).all():
        if not yy or not mm:
            continue
        y_int, m_int = int(yy), int(mm)
        if y_int in sys_purchase and 1 <= m_int <= 12:
            dk = _gid_to_key(gid)
            sys_purchase[y_int][m_int][dk] = sys_purchase[y_int][m_int].get(dk, 0.0) + float(v or 0.0)

    q_po_cons = (
        select(
            po_yr_expr.label("yy"),
            po_mo_expr.label("mm"),
            func.coalesce(func.sum(po_krw), 0.0).label("v"),
        )
        .select_from(PurchaseOrderItem)
        .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .where(
            PurchaseOrder.status == PurchaseStatus.COMPLETED,
            PurchaseOrder.purchase_type == "CONSUMABLE",
            PurchaseOrder.actual_delivery_date.is_not(None),
            po_yr_expr.in_(pur_years),
        )
        .group_by(po_yr_expr, po_mo_expr)
    )
    for yy, mm, v in (await db.execute(q_po_cons)).all():
        if not yy or not mm:
            continue
        y_int, m_int = int(yy), int(mm)
        val = float(v or 0.0)
        if y_int in sys_purchase and 1 <= m_int <= 12 and val > 0:
            ensure_div_meta("custom:소모품", "소모품")
            sys_purchase[y_int][m_int]["custom:소모품"] = sys_purchase[y_int][m_int].get("custom:소모품", 0.0) + val

    oo_yr_expr = extract("year", OutsourcingOrder.actual_delivery_date)
    oo_mo_expr = extract("month", OutsourcingOrder.actual_delivery_date)
    oo_amt = OutsourcingOrderItem.unit_price * OutsourcingOrderItem.quantity
    q_oo = (
        select(
            oo_yr_expr.label("yy"),
            oo_mo_expr.label("mm"),
            Product.group_id.label("gid"),
            func.coalesce(func.sum(oo_amt), 0.0).label("v"),
        )
        .select_from(OutsourcingOrderItem)
        .join(OutsourcingOrder, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
        .outerjoin(Product, OutsourcingOrderItem.product_id == Product.id)
        .where(
            OutsourcingOrder.status == OutsourcingStatus.COMPLETED,
            OutsourcingOrder.actual_delivery_date.is_not(None),
            oo_yr_expr.in_(pur_years),
        )
        .group_by(oo_yr_expr, oo_mo_expr, Product.group_id)
    )
    for yy, mm, gid, v in (await db.execute(q_oo)).all():
        if not yy or not mm:
            continue
        y_int, m_int = int(yy), int(mm)
        if y_int in sys_purchase and 1 <= m_int <= 12:
            dk = _gid_to_key(gid)
            sys_purchase[y_int][m_int][dk] = sys_purchase[y_int][m_int].get(dk, 0.0) + float(v or 0.0)

    pay_docs = (await db.execute(
        select(ApprovalDocument).where(
            ApprovalDocument.doc_type == DocumentType.INTERNAL_DRAFT,
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.deleted_at == None,
        )
    )).scalars().all()
    for doc in pay_docs:
        cnt = doc.content or {}
        if cnt.get("draft_type") != "PAYMENT":
            continue
        req_str = cnt.get("request_date")
        try:
            fallback_dt = _date_aa.fromisoformat(req_str) if req_str else None
        except Exception:
            fallback_dt = None
        if not fallback_dt and doc.created_at:
            fallback_dt = doc.created_at.date()
        cur = cnt.get("currency", "KRW")
        dept_raw = (cnt.get("dept") or "").strip()
        if dept_raw in name_to_major_key:
            dk = name_to_major_key[dept_raw]
        elif dept_raw:
            dk = f"custom:{dept_raw}"
            ensure_div_meta(dk, dept_raw)
        else:
            dk = "custom:기타(대금지급)"
            ensure_div_meta(dk, "기타(대금지급)")

        for item in (cnt.get("items") or []):
            amt = float(item.get("amount", 0) or 0)
            if amt == 0:
                continue
            td_str = item.get("trade_date", "")
            try:
                item_dt = _date_aa.fromisoformat(td_str) if td_str else None
            except Exception:
                item_dt = None
            eff_dt = item_dt or fallback_dt
            if not eff_dt or eff_dt.year not in sys_purchase:
                continue
            amt_krw = amt * exchange_rate if cur == "USD" else amt
            sys_purchase[eff_dt.year][eff_dt.month][dk] = sys_purchase[eff_dt.year][eff_dt.month].get(dk, 0.0) + amt_krw

    # 5. 월별 회계 우선 / 미입력 시 시스템 대체 적용
    eff_sales: Dict[int, Dict[int, Dict[str, float]]] = {y: {} for y in target_years}
    sales_sources: Dict[int, List[str]] = {y: [] for y in target_years}

    for y in target_years:
        for m in range(1, 13):
            acc_m = acc_sales[y][m]
            sys_m = sys_sales[y][m]
            if sum(acc_m.values()) > 0:
                merged = dict(acc_m)
                if bearing_key and rnd_key:
                    b_amt = float(merged.get(bearing_key, 0.0))
                    r_sys = float(sys_m.get(rnd_key, 0.0))
                    if b_amt > 0 and r_sys > 0:
                        alloc = min(r_sys, b_amt)
                        merged[bearing_key] = round(b_amt - alloc, 2)
                        merged[rnd_key] = round(merged.get(rnd_key, 0.0) + alloc, 2)
                eff_sales[y][m] = merged
                sales_sources[y].append("accounting")
            elif sum(sys_m.values()) > 0:
                eff_sales[y][m] = dict(sys_m)
                sales_sources[y].append("system")
            else:
                eff_sales[y][m] = {}
                sales_sources[y].append("none")

    eff_purchase: Dict[int, Dict[int, Dict[str, float]]] = {y: {} for y in pur_years}
    purchase_sources: Dict[int, List[str]] = {y: [] for y in pur_years}
    for y in pur_years:
        for m in range(1, 13):
            acc_m = acc_purchase[y][m]
            sys_m = sys_purchase[y][m]
            if sum(acc_m.values()) > 0:
                eff_purchase[y][m] = dict(acc_m)
                purchase_sources[y].append("accounting")
            elif sum(sys_m.values()) > 0:
                eff_purchase[y][m] = dict(sys_m)
                purchase_sources[y].append("system")
            else:
                eff_purchase[y][m] = {}
                purchase_sources[y].append("none")

    # 표시할 사업부 순서 정리 (대그룹 -> custom:연구기타 -> 기타)
    ordered_keys: List[str] = [mg["key"] for mg in major_groups]
    if "custom:연구기타" in div_meta:
        ordered_keys.append("custom:연구기타")
    for dk in div_meta.keys():
        if dk not in ordered_keys:
            ordered_keys.append(dk)

    # 6. 당해연도 월별 매출실적 / 매입실적 표 구성
    def _build_table(eff_data: Dict[int, Dict[int, Dict[str, float]]], sources_map: Dict[int, List[str]], include_rnd_note: bool = False):
        rows = []
        month_totals = [0.0] * 12
        prev_month_totals = [0.0] * 12

        for dk in ordered_keys:
            meta = div_meta[dk]
            curr_m = [round(eff_data[year][m].get(dk, 0.0), 2) for m in range(1, 13)]
            prev_m = [round(eff_data[prev_year][m].get(dk, 0.0), 2) for m in range(1, 13)]
            curr_sum = round(sum(curr_m), 2)
            prev_sum = round(sum(prev_m), 2)

            if not meta["is_major"] and curr_sum == 0 and prev_sum == 0:
                continue

            for idx in range(12):
                month_totals[idx] += curr_m[idx]
                prev_month_totals[idx] += prev_m[idx]

            row_obj = {
                "key": dk,
                "name": meta["name"],
                "is_rnd": meta["is_rnd"],
                "monthly": curr_m,
                "prev_monthly": prev_m,
                "total": curr_sum,
                "prev_total": prev_sum,
                "yoy_pct": _calc_yoy_pct(curr_sum, prev_sum),
            }
            if include_rnd_note and meta["is_rnd"] and "accounting" in sources_map[year] and curr_sum == 0:
                row_obj["rnd_merged_note"] = True
            rows.append(row_obj)

        month_totals = [round(v, 2) for v in month_totals]
        prev_month_totals = [round(v, 2) for v in prev_month_totals]
        grand_curr = round(sum(month_totals), 2)
        grand_prev = round(sum(prev_month_totals), 2)

        return {
            "month_sources": sources_map[year],
            "prev_month_sources": sources_map[prev_year],
            "rows": rows,
            "totals": {
                "monthly": month_totals,
                "prev_monthly": prev_month_totals,
                "monthly_yoy_pct": [_calc_yoy_pct(month_totals[i], prev_month_totals[i]) for i in range(12)],
                "total": grand_curr,
                "prev_total": grand_prev,
                "yoy_pct": _calc_yoy_pct(grand_curr, grand_prev),
            },
        }

    sales_table = _build_table(eff_sales, sales_sources, include_rnd_note=False)
    purchase_table = _build_table(eff_purchase, purchase_sources, include_rnd_note=True)

    s_tot = sales_table["totals"]["total"]
    s_prev = sales_table["totals"]["prev_total"]
    p_tot = purchase_table["totals"]["total"]
    p_prev = purchase_table["totals"]["prev_total"]
    profit_curr = round(s_tot - p_tot, 2)
    profit_prev = round(s_prev - p_prev, 2)

    # 7. 다개년 월별 매출 막대그래프 데이터 구성
    chart_divisions = [{"key": "ALL", "name": "전체 사업부"}]
    active_chart_keys: List[str] = []
    for dk in ordered_keys:
        meta = div_meta[dk]
        has_any = any(eff_sales[y][m].get(dk, 0.0) > 0 for y in target_years for m in range(1, 13))
        if meta["is_major"] or has_any:
            chart_divisions.append({"key": dk, "name": meta["name"]})
            active_chart_keys.append(dk)

    by_division_chart: Dict[str, List[Dict[str, Any]]] = {}
    annual_totals_chart: Dict[str, Dict[str, float]] = {}

    for div_item in chart_divisions:
        dk = div_item["key"]
        series = []
        yr_totals = {str(y): 0.0 for y in target_years}
        for m in range(1, 13):
            vals = {}
            srcs = {}
            for y in target_years:
                if dk == "ALL":
                    v = round(sum(eff_sales[y][m].values()), 2)
                else:
                    v = round(eff_sales[y][m].get(dk, 0.0), 2)
                vals[str(y)] = v
                srcs[str(y)] = sales_sources[y][m - 1]
                yr_totals[str(y)] += v
            series.append({
                "month": m,
                "label": f"{m}월",
                "values": vals,
                "sources": srcs,
            })
        by_division_chart[dk] = series
        annual_totals_chart[dk] = {k: round(v, 2) for k, v in yr_totals.items()}

    return {
        "year": year,
        "prev_year": prev_year,
        "past_years": past_years,
        "years": target_years,
        "summary": {
            "sales_total": s_tot,
            "prev_sales_total": s_prev,
            "sales_yoy_pct": _calc_yoy_pct(s_tot, s_prev),
            "purchase_total": p_tot,
            "prev_purchase_total": p_prev,
            "purchase_yoy_pct": _calc_yoy_pct(p_tot, p_prev),
            "profit_total": profit_curr,
            "prev_profit_total": profit_prev,
            "profit_diff": round(profit_curr - profit_prev, 2),
            "profit_yoy_pct": _calc_yoy_pct(profit_curr, profit_prev),
        },
        "sales_table": sales_table,
        "purchase_table": purchase_table,
        "chart": {
            "years": target_years,
            "divisions": chart_divisions,
            "by_division": by_division_chart,
            "annual_totals": annual_totals_chart,
        },
    }


# ─────────────────────────────────────────────────────────────────────────────
# 품목별 연간 실적 (Annual Performance by Item)
# ─────────────────────────────────────────────────────────────────────────────

@router.get("/cost-analysis")
async def get_cost_analysis(
    major_group_id: Optional[int] = Query(None),
    exchange_rate: float = Query(default=1350.0),
    db: AsyncSession = Depends(get_db)
):
    """
    원가분석: 생산완료된 수주 품목 중 공정비용이 1개 이상 입력된 품목을 대상으로
    품목별 최근 단가 대비 공정비용 및 원가율 산출 (수출품 통화 USD 및 환율 반영).

    반환 컬럼:
      product_id, product_name, specification,
      currency              : 통화 (KRW / USD)
      latest_unit_price     : 최근 수주 단가 (원통화 기준: USD는 달러, KRW는 원)
      latest_unit_price_krw : 원화 환산 수주단가 (USD인 경우 exchange_rate 적용)
      total_process_cost    : 해당 품목 공정비용 합계 (원화, 1회 생산 기준)
      quantity              : 생산 수량
      cost_per_unit         : 단위당 공정비용 (원화, total_process_cost / quantity)
      cost_per_unit_usd     : 단위당 공정비용 (달러 환산, cost_per_unit / exchange_rate)
      cost_rate             : 원가율 % = cost_per_unit / latest_unit_price_krw × 100
      exchange_rate         : 적용 환율
      latest_completion_date: 가장 최근 생산완료일
      plan_id               : 해당 최근 생산계획 id (공정 드릴다운용)
      partner_name          : 거래처
    """
    # ── 최근 생산완료 건별 공정비용 집계 (품목 + 생산계획 단위) ──────────────
    effective_end_col = func.coalesce(
        ProductionPlan.actual_completion_date,
        func.date(ProductionPlan.updated_at)
    )

    # 품목별 최근 완료일 서브쿼리
    latest_sq = (
        select(
            ProductionPlanItem.product_id,
            func.max(effective_end_col).label("latest_date")
        )
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .where(
            ProductionPlan.status == ProductionStatus.COMPLETED,
            ProductionPlanItem.cost > 0          # 공정비용이 입력된 것만
        )
        .group_by(ProductionPlanItem.product_id)
        .subquery()
    )

    # 최근 생산계획 id 서브쿼리 (품목별 최근 완료일의 plan_id 중 최대값)
    plan_sq = (
        select(
            ProductionPlanItem.product_id,
            func.max(ProductionPlan.id).label("plan_id")
        )
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .join(
            latest_sq,
            and_(
                ProductionPlanItem.product_id == latest_sq.c.product_id,
                effective_end_col == latest_sq.c.latest_date
            )
        )
        .where(
            ProductionPlan.status == ProductionStatus.COMPLETED,
            ProductionPlanItem.cost > 0
        )
        .group_by(ProductionPlanItem.product_id)
        .subquery()
    )

    # 1. 생산계획에 직접 연결된 수주의 해당 품목 단가/통화
    plan_so_sq = (
        select(
            SalesOrderItem.order_id,
            SalesOrderItem.product_id,
            func.max(SalesOrderItem.unit_price).label("unit_price"),
            func.max(SalesOrderItem.currency).label("currency"),
        )
        .group_by(SalesOrderItem.order_id, SalesOrderItem.product_id)
        .subquery()
    )

    # 2. 품목별 가장 최근 수주 단가/통화 (폴백용: 주문일자 최신순)
    so_ranked = (
        select(
            SalesOrderItem.product_id,
            SalesOrderItem.unit_price,
            SalesOrderItem.currency,
            func.row_number().over(
                partition_by=SalesOrderItem.product_id,
                order_by=[
                    func.coalesce(SalesOrder.delivery_date, SalesOrder.order_date).desc(),
                    SalesOrderItem.id.desc()
                ]
            ).label("rn")
        )
        .join(SalesOrder, SalesOrderItem.order_id == SalesOrder.id)
        .where(SalesOrder.status != OrderStatus.CANCELLED)
        .subquery()
    )
    fallback_so_sq = (
        select(
            so_ranked.c.product_id,
            so_ranked.c.unit_price,
            so_ranked.c.currency
        )
        .where(so_ranked.c.rn == 1)
        .subquery()
    )

    unit_price_col = func.coalesce(plan_so_sq.c.unit_price, fallback_so_sq.c.unit_price, 0)
    currency_col = func.coalesce(plan_so_sq.c.currency, fallback_so_sq.c.currency, 'KRW')

    # 메인 집계: 최근 완료 생산계획 기준 품목별 공정비용 합계
    stmt = (
        select(
            Product.id.label("product_id"),
            Product.name.label("product_name"),
            Product.specification.label("specification"),
            unit_price_col.label("latest_unit_price"),
            currency_col.label("currency"),
            func.sum(ProductionPlanItem.cost).label("total_process_cost"),
            func.max(ProductionPlanItem.quantity).label("quantity"),
            latest_sq.c.latest_date.label("latest_completion_date"),
            plan_sq.c.plan_id.label("plan_id"),
            func.coalesce(Partner.name, "").label("partner_name"),
        )
        .select_from(ProductionPlanItem)
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .join(
            latest_sq,
            and_(
                ProductionPlanItem.product_id == latest_sq.c.product_id,
                effective_end_col == latest_sq.c.latest_date
            )
        )
        .join(plan_sq, ProductionPlanItem.product_id == plan_sq.c.product_id)
        .join(Product, ProductionPlanItem.product_id == Product.id)
        .outerjoin(
            plan_so_sq,
            and_(
                ProductionPlan.order_id == plan_so_sq.c.order_id,
                Product.id == plan_so_sq.c.product_id
            )
        )
        .outerjoin(fallback_so_sq, Product.id == fallback_so_sq.c.product_id)
        .outerjoin(SalesOrder, ProductionPlan.order_id == SalesOrder.id)
        .outerjoin(Partner, SalesOrder.partner_id == Partner.id)
        .where(
            ProductionPlan.status == ProductionStatus.COMPLETED,
            ProductionPlanItem.cost > 0,
            ProductionPlan.id == plan_sq.c.plan_id   # 최근 계획만
        )
        .group_by(
            Product.id,
            Product.name,
            Product.specification,
            plan_so_sq.c.unit_price,
            plan_so_sq.c.currency,
            fallback_so_sq.c.unit_price,
            fallback_so_sq.c.currency,
            latest_sq.c.latest_date,
            plan_sq.c.plan_id,
            Partner.name,
        )
        .order_by(latest_sq.c.latest_date.desc(), Product.name)
    )

    if major_group_id:
        sub_grp = select(ProductGroup.id).where(ProductGroup.parent_id == major_group_id)
        stmt = stmt.where(
            (Product.group_id == major_group_id) | Product.group_id.in_(sub_grp)
        )

    result = await db.execute(stmt)
    rows = []
    for r in result:
        row = dict(r._mapping)
        qty = row.get("quantity") or 1
        total_cost = float(row.get("total_process_cost") or 0)
        raw_unit_price = float(row.get("latest_unit_price") or 0)
        currency = str(row.get("currency") or "KRW").strip().upper()

        # 통화 환산 (USD인 경우 기준환율 적용)
        if currency == "USD":
            unit_price_krw = raw_unit_price * exchange_rate
        else:
            unit_price_krw = raw_unit_price

        cost_per_unit = total_cost / qty if qty else 0
        cost_rate = (cost_per_unit / unit_price_krw * 100) if unit_price_krw > 0 else None

        row["currency"] = currency
        row["exchange_rate"] = exchange_rate
        row["latest_unit_price"] = round(raw_unit_price, 2) if currency == "USD" else round(raw_unit_price, 0)
        row["latest_unit_price_krw"] = round(unit_price_krw, 0)
        row["cost_per_unit"] = round(cost_per_unit, 0)
        row["cost_per_unit_usd"] = round(cost_per_unit / exchange_rate, 2) if exchange_rate > 0 else 0
        row["cost_rate"] = round(cost_rate, 1) if cost_rate is not None else None
        rows.append(row)
    return rows


@router.get("/available-years")
async def get_available_years(db: AsyncSession = Depends(get_db)):
    """매출/납품 실적, 수주, 회계자료가 존재하는 모든 연도 조회"""
    from app.models.sales import DeliveryHistory
    sales_years = (await db.execute(
        select(extract('year', EFFECTIVE_SALES_DATE)).distinct()
    )).all()
    order_years = (await db.execute(
        select(extract('year', SalesOrder.order_date)).where(SalesOrder.order_date.is_not(None)).distinct()
    )).all()
    acc_years = (await db.execute(
        select(AccountingMonthlyRecord.year).distinct()
    )).all()

    year_set = {now_kst().year}
    for rows in (sales_years, order_years, acc_years):
        for (yv,) in rows:
            if yv is not None:
                year_set.add(int(yv))
    return sorted(year_set, reverse=True)

@router.get("/annual-performance")
async def get_annual_performance(
    year: int = Query(...),
    major_group_id: Optional[int] = Query(None),
    exchange_rate: float = Query(default=1350.0),
    db: AsyncSession = Depends(get_db)
):
    """품목별 연간 실적: 고객사별 -> 제품별 -> 월별(1~12) 집계 (전년도 시스템 실적 포함)"""
    from app.models.sales import DeliveryHistory, DeliveryHistoryItem, SalesOrderItem, SalesOrder

    prev_year = year - 1
    item_amount = DeliveryHistoryItem.quantity * SalesOrderItem.unit_price
    krw_amount = case(
        (SalesOrderItem.currency == 'USD', item_amount * exchange_rate),
        else_=item_amount
    )

    yr_expr = extract('year', EFFECTIVE_SALES_DATE)
    mo_expr = extract('month', EFFECTIVE_SALES_DATE)

    query = select(
        Partner.name.label("partner_name"),
        Product.id.label("product_id"),
        Product.name.label("product_name"),
        Product.specification.label("specification"),
        yr_expr.label("yr"),
        mo_expr.label("month"),
        func.sum(DeliveryHistoryItem.quantity).label("total_qty"),
        func.sum(krw_amount).label("total_amount")
    ).select_from(DeliveryHistoryItem)\
     .join(DeliveryHistory, DeliveryHistoryItem.delivery_id == DeliveryHistory.id)\
     .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)\
     .join(SalesOrder, SalesOrderItem.order_id == SalesOrder.id)\
     .join(Partner, SalesOrder.partner_id == Partner.id)\
     .join(Product, SalesOrderItem.product_id == Product.id)\
     .where(
         EFFECTIVE_SALES_DATE.is_not(None),
         yr_expr.in_([year, prev_year])
     )\
     .group_by(
         Partner.name,
         Product.id,
         Product.name,
         Product.specification,
         yr_expr,
         mo_expr
     )

    if major_group_id:
        subq = select(ProductGroup.id).where(and_(ProductGroup.parent_id == major_group_id))
        query = query.where(and_(Product.group_id.in_(subq) | (Product.group_id == major_group_id)))

    result = await db.execute(query)
    rows = [dict(r._mapping) for r in result]

    # customers -> products -> monthly_data[12] (당해 + 전년)
    structured = {}
    for r in rows:
        p_name = r["partner_name"]
        pid = r["product_id"]
        yr = int(r["yr"])
        month = int(r["month"])  # 1-12
        if not (1 <= month <= 12):
            continue

        if p_name not in structured:
            structured[p_name] = {"partner_name": p_name, "products": {}}

        if pid not in structured[p_name]["products"]:
            structured[p_name]["products"][pid] = {
                "product_id": pid,
                "product_name": r["product_name"],
                "specification": r["specification"],
                "monthly_qty": [0] * 12,
                "monthly_amount": [0] * 12,
                "annual_qty": 0,
                "annual_amount": 0,
                "prev_monthly_qty": [0] * 12,
                "prev_monthly_amount": [0] * 12,
                "prev_annual_qty": 0,
                "prev_annual_amount": 0,
            }

        target = structured[p_name]["products"][pid]
        idx = month - 1
        qty = r["total_qty"] or 0
        amt = r["total_amount"] or 0

        if yr == year:
            target["monthly_qty"][idx] += qty
            target["monthly_amount"][idx] += amt
            target["annual_qty"] += qty
            target["annual_amount"] += amt
        elif yr == prev_year:
            target["prev_monthly_qty"][idx] += qty
            target["prev_monthly_amount"][idx] += amt
            target["prev_annual_qty"] += qty
            target["prev_annual_amount"] += amt

    # Convert maps to sorted lists
    final_list = []
    overall_total_qty = 0
    overall_total_amount = 0
    prev_overall_total_qty = 0
    prev_overall_total_amount = 0

    for p_name in sorted(structured.keys()):
        cust_data = structured[p_name]
        cust_products = []
        cust_total_qty = 0
        cust_total_amount = 0
        prev_cust_total_qty = 0
        prev_cust_total_amount = 0

        for pid in sorted(cust_data["products"].keys()):
            prod = cust_data["products"][pid]
            cust_products.append(prod)
            cust_total_qty += prod["annual_qty"]
            cust_total_amount += prod["annual_amount"]
            prev_cust_total_qty += prod["prev_annual_qty"]
            prev_cust_total_amount += prod["prev_annual_amount"]

        cust_data["products"] = cust_products
        cust_data["customer_total_qty"] = cust_total_qty
        cust_data["customer_total_amount"] = cust_total_amount
        cust_data["prev_customer_total_qty"] = prev_cust_total_qty
        cust_data["prev_customer_total_amount"] = prev_cust_total_amount

        overall_total_qty += cust_total_qty
        overall_total_amount += cust_total_amount
        prev_overall_total_qty += prev_cust_total_qty
        prev_overall_total_amount += prev_cust_total_amount
        final_list.append(cust_data)

    return {
        "prev_year": prev_year,
        "overall_total_qty": overall_total_qty,
        "overall_total_amount": overall_total_amount,
        "prev_overall_total_qty": prev_overall_total_qty,
        "prev_overall_total_amount": prev_overall_total_amount,
        "data": final_list
    }
