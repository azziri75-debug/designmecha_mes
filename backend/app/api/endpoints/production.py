from typing import Any, List, Optional, Union
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy import select, cast, String, text, func, and_, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload, noload
from sqlalchemy.exc import MultipleResultsFound

from app.api import deps
from app.core.timezone import now_kst
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus, WorkLog, WorkLogItem
from app.models.sales import SalesOrder, SalesOrderItem, OrderStatus
from app.models.product import Product, ProductProcess, Process, BOM, ProductGroup
from app.models.purchasing import (
    PurchaseOrderItem, OutsourcingOrderItem, PurchaseOrder, OutsourcingOrder, 
    PurchaseStatus, OutsourcingStatus, MaterialRequirement
)
from app.models.basics import Partner, Staff, Equipment
from app.models.inventory import StockProduction, StockProductionOrder, Stock, StockProductionStatus, TransactionType

from app.api.utils.inventory import handle_stock_movement, handle_backflush
from app.api.utils.status_cascade import on_production_item_completed
from app.schemas import production as schemas
from datetime import datetime, date
import uuid
import json
import os
import urllib.parse
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, Border, Side, PatternFill
from openpyxl.utils import get_column_letter

# SSE 브로드캐스터 임포트 (실시간 업데이트용)
try:
    from app.main import sse_broadcaster
except ImportError:
    sse_broadcaster = None

router = APIRouter()


async def sync_plan_item_status(db: AsyncSession, plan_item_id: int):
    """
    Update ProductionPlanItem status based on WorkLogItem quantities.
    """
    result = await db.execute(
        select(WorkLogItem)
        .where(WorkLogItem.plan_item_id == plan_item_id)
    )
    items = result.scalars().all()
    
    total_good = sum(item.good_quantity for item in items)
    
    plan_item = await db.get(ProductionPlanItem, plan_item_id)
    if not plan_item:
        return

    old_status = plan_item.status
    new_status = old_status

    # [FIX] If no logs remain, status should revert to PLANNED (unless manually changed elsewhere, but usually PLANNED is the base)
    if not items or total_good == 0:
        if plan_item.status in [ProductionStatus.IN_PROGRESS, ProductionStatus.COMPLETED]:
            new_status = ProductionStatus.PLANNED
    elif total_good >= plan_item.quantity:
        new_status = ProductionStatus.COMPLETED
    elif total_good > 0:
        new_status = ProductionStatus.IN_PROGRESS

    plan_item.status = new_status
    db.add(plan_item)
    
    # [NEW] 상태 전이(State Transition) 기반 재고 동기화
    from app.api.utils.status_cascade import revert_production_item_completed, on_production_item_completed
    
    if old_status == ProductionStatus.COMPLETED and new_status != ProductionStatus.COMPLETED:
        # 생산 완료 -> 진행/대기: 재고 및 상태 롤백
        await revert_production_item_completed(db, plan_item, reference=f"Status Sync (PI#{plan_item_id})")
    elif old_status != ProductionStatus.COMPLETED and new_status == ProductionStatus.COMPLETED:
        # 진행/대기 -> 생산 완료: 재고 입고 및 소진
        await on_production_item_completed(db, plan_item, reference=f"WorkLog (PI#{plan_item_id})")

    await db.flush()
    
    # --- Auto-Complete Check for Parent Plan ---
    await check_and_complete_production_plan(db, plan_item.plan_id)

async def check_and_complete_production_plan(db: AsyncSession, plan_id: int):
    """
    모든 공정이 완료되었는지 확인하고, 그렇다면 생산 계획을 완료 처리합니다.
    [FIX] update_production_plan_status를 직접 호출하면 MissingGreenlet이 발생할 수 있으므로
    직접 상태를 변경하고 완료 효과 함수만 호출합니다.
    """
    from app.core.timezone import now_kst
    result = await db.execute(
        select(ProductionPlan).options(
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order).selectinload(PurchaseOrder.items),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order).selectinload(OutsourcingOrder.items),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
            selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
            selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
        ).where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    if not plan or not plan.items:
        return

    all_completed = all(item.status == ProductionStatus.COMPLETED for item in plan.items)
    if all_completed and plan.status != ProductionStatus.COMPLETED:
        plan.status = ProductionStatus.COMPLETED
        plan.actual_completion_date = now_kst().date()
        db.add(plan)
        await db.flush()
        await db.commit()  # 완료 상태 먼저 확정
        try:
            await _handle_production_completion_effects(db, plan)
            await db.commit()
        except Exception as e:
            print(f'[check_and_complete_production_plan] completion effects failed (non-fatal): {e}')
            try: await db.rollback()
            except: pass

async def process_stock_deduction(db: AsyncSession, plan_id: int):
    """
    [DISABLED] 생산계획 확정 시 재고를 차감하는 함수.
    재고 소진(stock_use_quantity)은 납품(delivery) 시점에 처리되어야 하므로
    이 함수는 더 이상 아무런 동작을 수행하지 않습니다.
    stock_deducted 플래그는 기록 용도로만 유지합니다.
    """
    # [NOTE] 과거에는 여기서 stock_use_quantity를 OUT 처리했으나,
    # 재고 소진은 납품 완료 시점에 발생해야 하므로 이 로직은 비활성화됩니다.
    # 납품 완료 시 delivery 엔드포인트에서 자동 처리됩니다.
    return

async def _handle_production_completion_effects(db: AsyncSession, plan: ProductionPlan):
    """
    생산 계획 완료 시 발생하는 부수 효과(수주 동기화, 재고 입고, 백플러시 등)를 처리합니다.
    """
    from app.api.utils.inventory import handle_stock_movement, handle_backflush
    from app.models.inventory import TransactionType
    from app.models.purchasing import PurchaseOrder, PurchaseStatus, OutsourcingOrder, OutsourcingStatus
    from app.models.sales import OrderStatus

    # 1. 하위 구매/외주 품목도 자동으로 '완료' 처리 (만약 미완료 상태라면)
    affected_po_ids = set()
    affected_oo_ids = set()
    for item in plan.items:
        # 1. Update Purchase Items
        for po_item in item.purchase_items:
            if po_item.quantity > po_item.received_quantity:
                po_item.received_quantity = po_item.quantity
                db.add(po_item)
            affected_po_ids.add(po_item.purchase_order_id)
            
        # 2. Update Outsourcing Items
        for oo_item in item.outsourcing_items:
            if oo_item.status != OutsourcingStatus.COMPLETED:
                oo_item.status = OutsourcingStatus.COMPLETED
                db.add(oo_item)
            affected_oo_ids.add(oo_item.outsourcing_order_id)
    
    await db.flush()
    
    # 2. Check and Complete Purchase Orders
    for po_id in affected_po_ids:
        po_query = select(PurchaseOrder).options(selectinload(PurchaseOrder.items)).where(PurchaseOrder.id == po_id)
        po_result = await db.execute(po_query)
        po = po_result.scalars().first()
        if po:
            all_received = all(i.received_quantity >= i.quantity for i in po.items)
            if all_received:
                po.status = PurchaseStatus.COMPLETED
                po.delivery_date = now_kst().date()
                db.add(po)

    # 3. Check and Complete Outsourcing Orders
    for oo_id in affected_oo_ids:
        oo_query = select(OutsourcingOrder).options(selectinload(OutsourcingOrder.items)).where(OutsourcingOrder.id == oo_id)
        oo_result = await db.execute(oo_query)
        oo = oo_result.scalars().first()
        if oo:
            all_completed = all(i.status == OutsourcingStatus.COMPLETED for i in oo.items)
            if all_completed:
                oo.status = OutsourcingStatus.COMPLETED
                oo.delivery_date = now_kst().date()
                db.add(oo)

    # 4. 품목별 마지막 공정 확인 후 미처리된 완제품 입고/백플러시만 처리 (중복 입고 원천 차단)
    # on_production_item_completed에서 이미 처리된 품목(stock_deducted=True)은 건너뜁니다.
    last_items_by_product = {}
    for item in plan.items:
        pid = item.product_id
        if pid not in last_items_by_product or (item.sequence or 0) > (last_items_by_product[pid].sequence or 0):
            last_items_by_product[pid] = item

    ref_code = (
        plan.order.order_no if plan.order else (
            plan.stock_production.production_no if plan.stock_production else f"Plan#{plan.id}"
        )
    )

    for pid, last_item in last_items_by_product.items():
        prod_qty = max(0, last_item.quantity or 0)
        if prod_qty > 0 and not last_item.stock_deducted:
            last_item.stock_deducted = True
            db.add(last_item)

            await handle_stock_movement(
                db=db, product_id=pid, quantity=prod_qty,
                transaction_type=TransactionType.IN, reference=ref_code
            )
            await handle_backflush(
                db=db, parent_product_id=pid, produced_quantity=prod_qty, reference=ref_code
            )

            stock_query = select(Stock).where(Stock.product_id == pid)
            s_res = await db.execute(stock_query)
            stock = s_res.scalars().first()
            if stock:
                stock.in_production_quantity = max(0, (stock.in_production_quantity or 0) - prod_qty)
                db.add(stock)

    # 5. 상위 수주 및 재고생산(단건 + 묶음 주문) 상태 동기화
    if plan.stock_production:
        plan.stock_production.status = StockProductionStatus.COMPLETED
        db.add(plan.stock_production)

    if plan.stock_production_order_id:
        sp_stmt = select(StockProduction).where(StockProduction.order_id == plan.stock_production_order_id)
        for sp_item in (await db.execute(sp_stmt)).scalars().all():
            if sp_item.status != StockProductionStatus.COMPLETED:
                sp_item.status = StockProductionStatus.COMPLETED
                db.add(sp_item)

    if plan.order:
        if plan.order.status not in [OrderStatus.DELIVERY_COMPLETED, OrderStatus.PARTIALLY_DELIVERED, "DELIVERED"]:
            plan.order.status = OrderStatus.PRODUCTION_COMPLETED
            db.add(plan.order)
    
    await db.flush()

async def sync_plan_item_cost(db: AsyncSession, plan_item: ProductionPlanItem):
    """
    If INTERNAL, fetch standard cost from ProductProcess and sync plan_item.cost.
    Uses case-insensitive and trimmed matching for process names for robustness.
    """
    if plan_item.course_type == "INTERNAL" and plan_item.product_id and plan_item.process_name:
        # Find corresponding ProductProcess
        stmt = (
            select(ProductProcess.cost)
            .join(Process, ProductProcess.process_id == Process.id)
            .where(
                ProductProcess.product_id == plan_item.product_id,
                func.lower(func.trim(Process.name)) == func.lower(func.trim(plan_item.process_name))
            )
        )
        result = await db.execute(stmt)
        std_unit_cost = result.scalars().first()
        if std_unit_cost is not None:
            plan_item.cost = std_unit_cost * (plan_item.quantity or 1)
            plan_item.unit_price = std_unit_cost  # 단위 단가도 동기화
            db.add(plan_item)
            await db.flush()


@router.post("/plans/backfill-completion-dates")
async def backfill_completion_dates(
    db: AsyncSession = Depends(deps.get_db),
):
    """
    [관리자용] COMPLETED 상태이지만 actual_completion_date가 없는 생산 계획의 
    완료일을 updated_at(최종수정일) 기준으로 일괄 채워줍니다.
    """
    result = await db.execute(
        select(ProductionPlan).where(
            ProductionPlan.status == ProductionStatus.COMPLETED,
            ProductionPlan.actual_completion_date == None
        )
    )
    plans = result.scalars().all()
    updated_count = 0
    for plan in plans:
        # updated_at을 날짜로 변환하거나 없으면 오늘 날짜 사용
        if plan.updated_at:
            plan.actual_completion_date = plan.updated_at.date()
        else:
            plan.actual_completion_date = now_kst().date()
        db.add(plan)
        updated_count += 1
    
    await db.commit()
    return {"updated": updated_count, "message": f"{updated_count}건의 생산 완료일이 업데이트되었습니다."}

@router.get("/plans/planned-ids")
async def read_planned_ids(
    db: AsyncSession = Depends(deps.get_db),
):
    """
    Fast, lightweight endpoint to fetch all active planned order_ids and stock_production_ids.
    Used for filtering out planned items from waiting lists without downloading full plan objects.
    """
    stmt = (
        select(
            ProductionPlan.order_id,
            ProductionPlan.stock_production_id,
            ProductionPlan.stock_production_order_id,
            StockProduction.order_id.label("sp_order_id")
        )
        .outerjoin(StockProduction, ProductionPlan.stock_production_id == StockProduction.id)
        .where(cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value)
    )
    result = await db.execute(stmt)
    rows = result.all()

    orders = set()
    stocks = set()

    for order_id, sp_id, spo_id, sp_order_id in rows:
        if order_id is not None:
            orders.add(order_id)
        if sp_id is not None:
            stocks.add(sp_id)
        if spo_id is not None:
            stocks.add(spo_id)
        if sp_order_id is not None:
            stocks.add(sp_order_id)

    return {
        "orders": list(orders),
        "stocks": list(stocks)
    }

def _serialize_partner_lite(partner: Optional[Partner]) -> Optional[dict]:
    if not partner:
        return None
    return {
        "id": partner.id,
        "name": partner.name,
        "partner_type": partner.partner_type if isinstance(partner.partner_type, list) else ["CUSTOMER"],
        "registration_number": partner.registration_number,
        "representative": partner.representative,
        "address": partner.address,
        "phone": partner.phone,
        "fax": partner.fax,
        "email": partner.email,
        "attachment_file": partner.attachment_file,
        "description": partner.description,
        "contacts": [],
    }


def _serialize_product_lite(product: Optional[Product]) -> Optional[dict]:
    if not product:
        return None
    return {
        "id": product.id,
        "group_id": product.group_id,
        "partner_id": product.partner_id,
        "name": product.name,
        "specification": product.specification,
        "material": product.material,
        "unit": product.unit or "EA",
        "drawing_file": product.drawing_file,
        "note": product.note,
        "item_type": product.item_type,
        "recent_price": product.recent_price or 0.0,
        "price_currency": product.price_currency or "KRW",
        "standard_processes": [],
        "bom_items": [],
        "price_history": [],
        "current_inventory": 0,
        "latest_price": 0.0,
        "partner_name": None,
    }


def _serialize_staff_lite(staff: Optional[Staff]) -> Optional[dict]:
    if not staff:
        return None
    return {
        "id": staff.id,
        "name": staff.name,
        "role": staff.role,
        "main_duty": staff.main_duty,
        "phone": staff.phone,
        "is_active": staff.is_active if staff.is_active is not None else True,
        "user_type": staff.user_type or "USER",
        "login_id": staff.login_id,
        "department": staff.department,
        "email": staff.email,
        "join_date": staff.join_date,
        "menu_permissions": staff.menu_permissions if staff.menu_permissions is not None else [],
        "stamp_image": staff.stamp_image,
        "is_sysadmin": staff.is_sysadmin or False,
        "can_access_external": staff.can_access_external or False,
        "can_view_others": staff.can_view_others or False,
        "staff_no": staff.staff_no,
        "is_accounting": staff.is_accounting or False,
        "department_id": staff.department_id,
        "extension": staff.extension,
    }


def _serialize_order_lite(order: Optional[SalesOrder]) -> Optional[dict]:
    if not order:
        return None
    return {
        "id": order.id,
        "order_no": order.order_no,
        "partner_id": order.partner_id,
        "order_date": order.order_date,
        "delivery_date": order.delivery_date,
        "actual_delivery_date": order.actual_delivery_date,
        "delivery_method": order.delivery_method,
        "transaction_date": order.transaction_date,
        "total_amount": order.total_amount if order.total_amount is not None else 0.0,
        "note": order.note,
        "status": order.status,
        "attachment_file": order.attachment_file,
        "created_at": order.created_at,
        "partner": _serialize_partner_lite(order.partner),
    }


def _serialize_stock_prod_lite(sp: Optional[StockProduction]) -> Optional[dict]:
    if not sp:
        return None
    return {
        "id": sp.id,
        "order_id": sp.order_id,
        "production_no": sp.production_no,
        "batch_no": sp.batch_no,
        "product_id": sp.product_id,
        "partner_id": sp.partner_id,
        "quantity": sp.quantity,
        "request_date": sp.request_date,
        "target_date": sp.target_date,
        "status": sp.status,
        "note": sp.note,
        "created_at": sp.created_at,
        "product": _serialize_product_lite(sp.product),
        "partner": _serialize_partner_lite(sp.partner),
    }


def _serialize_spo_lite(spo: Optional[StockProductionOrder]) -> Optional[dict]:
    if not spo:
        return None
    return {
        "id": spo.id,
        "order_no": spo.order_no,
        "partner_id": spo.partner_id,
        "request_date": spo.request_date,
        "note": spo.note,
        "created_at": spo.created_at,
        "partner": _serialize_partner_lite(spo.partner),
    }


def _serialize_plan_simple_lite(plan: Optional[ProductionPlan]) -> Optional[dict]:
    if not plan:
        return None
    return {
        "id": plan.id,
        "order_id": plan.order_id,
        "stock_production_id": plan.stock_production_id,
        "stock_production_order_id": plan.stock_production_order_id,
        "plan_date": plan.plan_date,
        "status": plan.status,
        "actual_completion_date": plan.actual_completion_date,
        "attachment_file": plan.attachment_file,
        "sheet_metadata": plan.sheet_metadata,
        "created_at": plan.created_at,
        "updated_at": plan.updated_at,
        "order": _serialize_order_lite(plan.order),
        "stock_production": _serialize_stock_prod_lite(plan.stock_production),
        "stock_production_order": _serialize_spo_lite(plan.stock_production_order),
    }


def _serialize_plan_item_lite(
    item: ProductionPlanItem,
    completed_qty: int = 0,
    include_plan: bool = False,
) -> dict:
    return {
        "id": item.id,
        "plan_id": item.plan_id,
        "product_id": item.product_id,
        "process_name": item.process_name,
        "sequence": item.sequence,
        "course_type": item.course_type or "INTERNAL",
        "quantity": item.quantity if item.quantity is not None else 1,
        "gross_quantity": item.gross_quantity or 0,
        "stock_use_quantity": item.stock_use_quantity or 0,
        "stock_deducted": bool(item.stock_deducted),
        "partner_name": item.partner_name,
        "work_center": item.work_center,
        "estimated_time": item.estimated_time,
        "start_date": item.start_date,
        "end_date": item.end_date,
        "worker_id": item.worker_id,
        "equipment_id": item.equipment_id,
        "note": item.note,
        "status": item.status,
        "cost": item.cost or 0.0,
        "unit_price": item.unit_price or 0.0,
        "attachment_file": item.attachment_file,
        "product": _serialize_product_lite(item.product),
        "plan": _serialize_plan_simple_lite(item.plan) if include_plan else None,
        "equipment": None,
        "worker": None,
        "purchase_items": [],
        "outsourcing_items": [],
        "work_log_items": [],
        "completed_quantity": completed_qty,
    }


def _serialize_equipment_lite(eq: Optional[Equipment]) -> Optional[dict]:
    if not eq:
        return None
    return {
        "id": eq.id,
        "name": eq.name,
        "code": eq.code,
        "spec": eq.spec,
        "process_id": eq.process_id,
        "status": eq.status or "IDLE",
        "purchase_date": eq.purchase_date,
        "location": eq.location,
        "is_active": eq.is_active if eq.is_active is not None else True,
    }


def _serialize_purchase_item_simple(pi: PurchaseOrderItem) -> dict:
    po = pi.purchase_order
    return {
        "id": pi.id,
        "purchase_order_id": pi.purchase_order_id,
        "quantity": pi.quantity,
        "received_quantity": pi.received_quantity or 0,
        "status": getattr(pi, "status", None),
        "purchase_order": {
            "id": po.id,
            "order_no": po.order_no,
            "status": po.status,
        } if po else None,
    }


def _serialize_outsourcing_item_simple(oi: OutsourcingOrderItem) -> dict:
    oo = oi.outsourcing_order
    st = oi.status.value if hasattr(oi.status, "value") else oi.status
    return {
        "id": oi.id,
        "outsourcing_order_id": oi.outsourcing_order_id,
        "quantity": oi.quantity,
        "received_quantity": oi.received_quantity or 0,
        "status": st,
        "outsourcing_order": {
            "id": oo.id,
            "order_no": oo.order_no,
            "status": oo.status,
        } if oo else None,
    }


def _serialize_work_log_item_simple(wl: WorkLogItem) -> dict:
    return {
        "id": wl.id,
        "work_log_id": wl.work_log_id,
        "plan_item_id": wl.plan_item_id,
        "worker_id": wl.worker_id,
        "start_time": wl.start_time,
        "end_time": wl.end_time,
        "good_quantity": wl.good_quantity or 0,
        "bad_quantity": wl.bad_quantity or 0,
        "unit_price": wl.unit_price or 0.0,
        "note": wl.note,
        "attachment_file": wl.attachment_file,
        "work_log": {
            "id": wl.work_log.id,
            "work_date": wl.work_log.work_date,
            "attachment_file": wl.work_log.attachment_file,
        } if wl.work_log else None,
        "worker": _serialize_staff_lite(wl.worker),
    }


def _serialize_plan_item_full(item: ProductionPlanItem) -> dict:
    d = _serialize_plan_item_lite(
        item,
        completed_qty=calculate_completed_quantity(item),
        include_plan=False,
    )
    d["equipment"] = _serialize_equipment_lite(item.equipment)
    d["worker"] = _serialize_staff_lite(item.worker)
    d["purchase_items"] = [_serialize_purchase_item_simple(pi) for pi in (item.purchase_items or [])]
    d["outsourcing_items"] = [_serialize_outsourcing_item_simple(oi) for oi in (item.outsourcing_items or [])]
    d["work_log_items"] = [_serialize_work_log_item_simple(wl) for wl in (item.work_log_items or [])]
    return d


def _serialize_plan_full(plan: ProductionPlan) -> dict:
    return {
        **_serialize_plan_simple_lite(plan),
        "items": [_serialize_plan_item_full(it) for it in (plan.items or [])],
    }


@router.get("/plans", response_model=List[schemas.ProductionPlan])

async def read_production_plans(
    skip: int = 0,
    limit: int = 5000,
    worker_id: Optional[int] = None,
    status: Optional[str] = None,
    status_group: Optional[str] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    partner_id: Optional[int] = None,
    product_name: Optional[str] = None,
    customer_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    order_id: Optional[int] = None,
    lite: bool = False,
    exclude_canceled: bool = False,
    exclude_delivered: bool = False,
    db: AsyncSession = Depends(deps.get_db),
):
    """
    Retrieve production plans with advanced filtering.
    """
    if not lite:
        from app.api.endpoints.purchasing import _auto_heal_pending_plan_items
        await _auto_heal_pending_plan_items(db)

    stmt = select(ProductionPlan).outerjoin(SalesOrder).outerjoin(StockProduction).outerjoin(StockProductionOrder)
    
    if worker_id:
        subquery = select(ProductionPlanItem.plan_id).where(ProductionPlanItem.worker_id == worker_id)
        stmt = stmt.where(ProductionPlan.id.in_(subquery))
    
    if status:
        stmt = stmt.where(ProductionPlan.status == status)
    elif status_group == "IN_PROGRESS":
        stmt = stmt.where(
            cast(ProductionPlan.status, String).notin_([
                ProductionStatus.COMPLETED.value,
                ProductionStatus.CANCELED.value,
            ]),
            or_(
                ProductionPlan.order_id.is_(None),
                cast(SalesOrder.status, String).notin_([
                    OrderStatus.DELIVERY_COMPLETED.value,
                    OrderStatus.DELIVERED.value,
                    "DELIVERY_COMPLETED",
                    "DELIVERED",
                ]),
            ),
        )
    elif status_group == "COMPLETED":
        stmt = stmt.where(cast(ProductionPlan.status, String) == ProductionStatus.COMPLETED.value)
        if exclude_delivered:
            stmt = stmt.where(
                or_(
                    ProductionPlan.order_id.is_(None),
                    cast(SalesOrder.status, String).notin_([
                        OrderStatus.DELIVERY_COMPLETED.value,
                        OrderStatus.DELIVERED.value,
                        "DELIVERY_COMPLETED",
                        "DELIVERED",
                    ]),
                )
            )
    elif status_group == "DELIVERED":
        stmt = stmt.where(
            cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value,
            cast(SalesOrder.status, String).in_([
                OrderStatus.DELIVERY_COMPLETED.value,
                OrderStatus.DELIVERED.value,
                "DELIVERY_COMPLETED",
                "DELIVERED",
            ]),
        )

    if exclude_canceled:
        stmt = stmt.where(cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value)

    is_completed_filter = (status == ProductionStatus.COMPLETED.value) or (status_group in ("COMPLETED", "DELIVERED"))
    date_col = (
        func.coalesce(ProductionPlan.actual_completion_date, ProductionPlan.plan_date)
        if is_completed_filter
        else ProductionPlan.plan_date
    )
    if start_date:
        stmt = stmt.where(date_col >= start_date)
    if end_date:
        stmt = stmt.where(date_col <= end_date)
    if partner_id:
        stmt = stmt.where(or_(
            SalesOrder.partner_id == partner_id,
            StockProduction.partner_id == partner_id,
            StockProductionOrder.partner_id == partner_id
        ))

    if customer_id:
        stmt = stmt.where(SalesOrder.partner_id == customer_id)
    if product_name:
        item_subq = select(ProductionPlanItem.plan_id).join(Product).where(
            or_(Product.name.ilike(f"%{product_name}%"), Product.specification.ilike(f"%{product_name}%"))
        )
        so_item_subq = select(SalesOrderItem.order_id).join(Product).where(
            or_(Product.name.ilike(f"%{product_name}%"), Product.specification.ilike(f"%{product_name}%"))
        )
        partner_subq = select(Partner.id).where(Partner.name.ilike(f"%{product_name}%"))
        stmt = stmt.where(or_(
            ProductionPlan.id.in_(item_subq),
            ProductionPlan.order_id.in_(so_item_subq),
            SalesOrder.order_no.ilike(f"%{product_name}%"),
            SalesOrder.partner_id.in_(partner_subq),
            StockProduction.production_no.ilike(f"%{product_name}%"),
            StockProductionOrder.order_no.ilike(f"%{product_name}%"),
        ))
    if major_group_id:
        subquery = select(ProductionPlanItem.plan_id).join(Product).join(ProductGroup, Product.group_id == ProductGroup.id)\
                   .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
        stmt = stmt.where(ProductionPlan.id.in_(subquery))
    if order_id:
        stmt = stmt.where(ProductionPlan.order_id == order_id)

    if lite:
        load_options = [
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
            selectinload(ProductionPlan.order).options(
                selectinload(SalesOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production).options(
                selectinload(StockProduction.product).options(
                    noload(Product.standard_processes),
                    noload(Product.bom_items),
                    noload(Product.price_history),
                ),
                selectinload(StockProduction.partner).options(noload(Partner.contacts)),
            ),
            selectinload(ProductionPlan.stock_production_order).options(
                selectinload(StockProductionOrder.partner).options(noload(Partner.contacts))
            ),
        ]
    else:
        load_options = [
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history)
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlan.order).options(
                selectinload(SalesOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production).options(
                selectinload(StockProduction.product).options(
                    noload(Product.standard_processes),
                    noload(Product.bom_items),
                    noload(Product.price_history)
                ),
                selectinload(StockProduction.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production_order).options(
                selectinload(StockProductionOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.work_log_items).options(
                selectinload(WorkLogItem.work_log),
                selectinload(WorkLogItem.worker)
            )
        ]

    result = await db.execute(
        stmt
        .options(*load_options)
        .order_by(SalesOrder.order_no.desc().nullslast(), ProductionPlan.id.desc())
        .offset(skip)
        .limit(limit)
    )
    plans = result.scalars().all()
    
    if lite:
        all_item_ids = [item.id for plan in plans for item in plan.items]
        wl_qty_map = {}
        if all_item_ids:
            wl_stmt = (
                select(WorkLogItem.plan_item_id, func.coalesce(func.sum(WorkLogItem.good_quantity), 0))
                .where(WorkLogItem.plan_item_id.in_(all_item_ids))
                .group_by(WorkLogItem.plan_item_id)
            )
            wl_qty_map = dict((await db.execute(wl_stmt)).all())
        serialized_plans = []
        for plan in plans:
            serialized_items = []
            for item in (plan.items or []):
                if item.status == ProductionStatus.COMPLETED:
                    c_qty = item.quantity or 0
                elif item.course_type == "INTERNAL":
                    c_qty = int(wl_qty_map.get(item.id, 0) or 0)
                else:
                    c_qty = 0
                serialized_items.append(_serialize_plan_item_lite(item, completed_qty=c_qty, include_plan=False))
            serialized_plans.append({
                **_serialize_plan_simple_lite(plan),
                "items": serialized_items,
            })
        return serialized_plans
    else:
        return [_serialize_plan_full(plan) for plan in plans]


@router.get("/plans/{plan_id}", response_model=schemas.ProductionPlan)
async def read_production_plan(
    plan_id: int,
    db: AsyncSession = Depends(deps.get_db),
):
    """단일 생산계획 상세 조회 (모바일 공정선택/실적입력용)"""
    result = await db.execute(
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history)
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlan.order).options(
                selectinload(SalesOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production).options(
                selectinload(StockProduction.product).options(
                    noload(Product.standard_processes),
                    noload(Product.bom_items),
                    noload(Product.price_history)
                ),
                selectinload(StockProduction.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production_order).options(
                selectinload(StockProductionOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.work_log_items).options(
                selectinload(WorkLogItem.work_log),
                selectinload(WorkLogItem.worker)
            )
        )
        .where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    if not plan:
        raise HTTPException(status_code=404, detail="Production plan not found")
    return _serialize_plan_full(plan)

@router.post("/plans", response_model=schemas.ProductionPlan)
async def create_production_plan(
    plan_in: schemas.ProductionPlanCreate,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Create a production plan from a Sales Order or Stock Production.
    Auto-generates plan items based on Product Processes.
    """
    try:
        # 1. Check if Order or StockProduction exists
        if plan_in.order_id:
            result = await db.execute(select(SalesOrder).where(SalesOrder.id == plan_in.order_id))
            order = result.scalars().first()
            if not order:
                raise HTTPException(status_code=404, detail="Sales Order not found")
                
            # Check if ACTIVE Plan already exists for this order
            result = await db.execute(select(ProductionPlan).where(
                ProductionPlan.order_id == plan_in.order_id,
                cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value
            ).limit(1))
            if result.scalars().first():
                # Return existing active plan instead of error (Idempotency)
                result = await db.execute(
                    select(ProductionPlan)
                    .options(
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                            selectinload(Product.bom_items).selectinload(BOM.child_product)
                        ),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.plan).selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order)
                    )
                    .where(ProductionPlan.order_id == plan_in.order_id, cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value)
                    .limit(1)
                )
                return result.scalars().first()
        elif plan_in.stock_production_order_id:
            result = await db.execute(select(StockProductionOrder).where(StockProductionOrder.id == plan_in.stock_production_order_id))
            spo = result.scalars().first()
            if not spo:
                raise HTTPException(status_code=404, detail="Stock Production Order not found")

            # Check if ACTIVE Plan already exists for this stock production order
            result = await db.execute(select(ProductionPlan).where(
                ProductionPlan.stock_production_order_id == plan_in.stock_production_order_id,
                cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value
            ).limit(1))
            if result.scalars().first():
                result = await db.execute(
                    select(ProductionPlan)
                    .options(
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                            selectinload(Product.bom_items).selectinload(BOM.child_product)
                        ),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order)
                    )
                    .where(ProductionPlan.stock_production_order_id == plan_in.stock_production_order_id, cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value)
                    .limit(1)
                )
                return result.scalars().first()
        elif plan_in.stock_production_id:
            result = await db.execute(select(StockProduction).where(StockProduction.id == plan_in.stock_production_id))
            sp = result.scalars().first()
            if not sp:
                raise HTTPException(status_code=404, detail="Stock Production request not found")
            
            # Check if ACTIVE Plan already exists for this stock production
            result = await db.execute(select(ProductionPlan).where(
                ProductionPlan.stock_production_id == plan_in.stock_production_id,
                cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value
            ).limit(1))
            if result.scalars().first():
                # Return existing active plan instead of error (Idempotency)
                result = await db.execute(
                    select(ProductionPlan)
                    .options(
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                            selectinload(Product.bom_items).selectinload(BOM.child_product)
                        ),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.plan).selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                        selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order)
                    )
                    .where(ProductionPlan.stock_production_id == plan_in.stock_production_id, cast(ProductionPlan.status, String) != ProductionStatus.CANCELED.value)
                    .limit(1)
                )
                return result.scalars().first()
        else:
            raise HTTPException(status_code=400, detail="Either order_id or stock_production_id is required")

        # 3. Create Plan Header
        # Ensure stock_production_id is set if stock_production_order_id is provided
        target_stock_prod_id = plan_in.stock_production_id
        if not target_stock_prod_id and plan_in.stock_production_order_id:
            sub_res = await db.execute(select(StockProduction.id).where(StockProduction.order_id == plan_in.stock_production_order_id).limit(1))
            target_stock_prod_id = sub_res.scalars().first()

        plan = ProductionPlan(
            order_id=plan_in.order_id,
            stock_production_id=target_stock_prod_id,
            stock_production_order_id=plan_in.stock_production_order_id,
            plan_date=plan_in.plan_date,
            status=ProductionStatus.IN_PROGRESS
        )
        db.add(plan)
        await db.flush()

        # 재고생산(StockProduction)에 대한 생산계획 수립 시 상태를 IN_PROGRESS로 전환
        if target_stock_prod_id:
            sp_obj = await db.get(StockProduction, target_stock_prod_id)
            if sp_obj and sp_obj.status == StockProductionStatus.PENDING:
                sp_obj.status = StockProductionStatus.IN_PROGRESS
                db.add(sp_obj)
        if plan_in.stock_production_order_id:
            sp_stmt = select(StockProduction).where(StockProduction.order_id == plan_in.stock_production_order_id)
            for sp_item in (await db.execute(sp_stmt)).scalars().all():
                if sp_item.status == StockProductionStatus.PENDING:
                    sp_item.status = StockProductionStatus.IN_PROGRESS
                    db.add(sp_item)

        
        # 4. Generate Items
        if plan_in.items:
            plan_items_created = []  # plan.items ORM 접근 대신 직접 추적
            for item_in in plan_in.items:
                plan_item = ProductionPlanItem(
                    plan_id=plan.id,
                    product_id=item_in.product_id,
                    process_name=item_in.process_name,
                    sequence=item_in.sequence,
                    course_type=item_in.course_type,
                    partner_name=item_in.partner_name,
                    work_center=item_in.work_center,
                    estimated_time=item_in.estimated_time,
                    start_date=item_in.start_date,
                    end_date=item_in.end_date,
                    worker_id=item_in.worker_id,
                    equipment_id=item_in.equipment_id,
                    note=item_in.note,
                    status=item_in.status,
                    attachment_file=item_in.attachment_file,
                    quantity=item_in.quantity,
                    gross_quantity=item_in.gross_quantity or item_in.quantity,
                    stock_use_quantity=item_in.stock_use_quantity or 0,
                    cost=item_in.cost,
                    unit_price=item_in.unit_price or 0
                )
                db.add(plan_item)
                plan_items_created.append(plan_item)
                await sync_plan_item_cost(db, plan_item)
            
            await db.flush()
            
            # [FIX] plan.items ORM 접근 없이 직접 수집한 리스트 사용
            is_fully_stock_satisfied = all((item.quantity or 0) == 0 for item in plan_items_created) if plan_items_created else False
            if is_fully_stock_satisfied:
                plan.status = ProductionStatus.COMPLETED
                plan.actual_completion_date = now_kst().date()
                for itm in plan_items_created:  # ORM relationship 아닌 직접 수집한 리스트 사용
                    itm.status = ProductionStatus.COMPLETED
            elif plan.status == ProductionStatus.IN_PROGRESS: 
                plan.status = ProductionStatus.CONFIRMED

            await db.commit()

            # 5. Trigger side effects based on status
            if plan.status == ProductionStatus.COMPLETED:
                await process_stock_deduction(db, plan_id=plan.id)
                # Re-fetch with needed relationships for effects
                res = await db.execute(select(ProductionPlan).options(
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order).selectinload(PurchaseOrder.items),
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order).selectinload(OutsourcingOrder.items),
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
                    selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                    selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                ).where(ProductionPlan.id == plan.id))
                refetched_plan = res.scalars().first()
                try:
                    await _handle_production_completion_effects(db, refetched_plan)
                    await db.commit()
                except Exception as e:
                    print(f'[create_production_plan] completion effects failed (non-fatal): {e}')
                    try: await db.rollback()
                    except: pass
            elif plan.status == ProductionStatus.CONFIRMED:
                await process_stock_deduction(db, plan_id=plan.id)
                try:
                    from app.api.utils.mrp import calculate_and_record_mrp
                    await calculate_and_record_mrp(db, plan_id=plan.id)
                except Exception as e:
                    print(f'[create_production_plan] MRP calculation failed (non-fatal): {e}')
                    try: await db.rollback()
                    except: pass
        else:
            # Default logic for Sales Order (already exists) or Stock Production
            # If stock production, it's usually just one product.
            if plan_in.stock_production_order_id:
                # Fetch StockProductionOrder with all items
                res = await db.execute(
                    select(StockProductionOrder)
                    .options(selectinload(StockProductionOrder.items))
                    .where(StockProductionOrder.id == plan_in.stock_production_order_id)
                )
                spo = res.scalars().first()
                if spo:
                    import json
                    seq_counter = 1
                    for sp in spo.items:
                        stmt = (
                            select(ProductProcess, Process.name, Process.course_type, Product.drawing_file, Product.item_type)
                            .join(Process, ProductProcess.process_id == Process.id)
                            .join(Product, ProductProcess.product_id == Product.id)
                            .where(ProductProcess.product_id == sp.product_id)
                            .order_by(ProductProcess.sequence)
                        )
                        result = await db.execute(stmt)
                        processes = result.all()

                        if not processes:
                            # 표준 공정이 없는 경우 기본 공정 생성 (자재/외주 자동 판별)
                            prod_obj = await db.get(Product, sp.product_id)
                            c_type = "PURCHASE" if (prod_obj and prod_obj.item_type in ["RAW_MATERIAL", "PART"]) else "INTERNAL"
                            plan_item = ProductionPlanItem(
                                plan_id=plan.id,
                                product_id=sp.product_id,
                                process_name="기본 생산 공정",
                                sequence=seq_counter,
                                course_type=c_type,
                                quantity=sp.quantity,
                                status=ProductionStatus.PLANNED,
                                cost=0
                            )
                            db.add(plan_item)
                            seq_counter += 1
                            continue

                        for proc, proc_name, proc_course_type, prod_drawing, prod_item_type in processes:
                            final_attachments = []
                            if prod_drawing:
                                try:
                                    parsed = json.loads(prod_drawing) if isinstance(prod_drawing, str) else prod_drawing
                                    if isinstance(parsed, list): final_attachments.extend(parsed)
                                    else: final_attachments.append(parsed)
                                except: final_attachments.append(prod_drawing)
                            
                            if proc.attachment_file:
                                try:
                                    parsed = json.loads(proc.attachment_file) if isinstance(proc.attachment_file, str) else proc.attachment_file
                                    if isinstance(parsed, list): final_attachments.extend(parsed)
                                    else: final_attachments.append(parsed)
                                except: final_attachments.append(proc.attachment_file)
                            
                            unique_attachments = []
                            seen_urls = set()
                            for att in final_attachments:
                                if isinstance(att, dict) and att.get('url'):
                                    if att['url'] not in seen_urls:
                                        unique_attachments.append(att)
                                        seen_urls.add(att['url'])
                                elif isinstance(att, str):
                                    if att not in seen_urls:
                                        unique_attachments.append(att)
                                        seen_urls.add(att)

                            final_attachment_json = json.dumps(unique_attachments, ensure_ascii=False) if unique_attachments else None
                            final_course_type = proc.course_type or proc_course_type or ("PURCHASE" if prod_item_type in ["RAW_MATERIAL", "PART"] else "INTERNAL")

                            plan_item = ProductionPlanItem(
                                plan_id=plan.id,
                                product_id=sp.product_id,
                                process_name=proc_name,
                                sequence=seq_counter,
                                course_type=final_course_type,
                                partner_name=proc.partner_name,
                                work_center=proc.equipment_name,
                                estimated_time=proc.estimated_time,
                                attachment_file=final_attachment_json,
                                quantity=sp.quantity,
                                status=ProductionStatus.PLANNED,
                                cost=(getattr(proc, 'cost', 0) or 0) * sp.quantity
                            )
                            db.add(plan_item)
                            seq_counter += 1

            elif plan_in.stock_production_id:
                # Fetch StockProduction to get product_id and quantity
                res = await db.execute(select(StockProduction).where(StockProduction.id == plan_in.stock_production_id))
                sp = res.scalars().first()
                
                # Fetch processes and Product
                stmt = (
                    select(ProductProcess, Process.name, Process.course_type, Product.drawing_file, Product.item_type)
                    .join(Process, ProductProcess.process_id == Process.id)
                    .join(Product, ProductProcess.product_id == Product.id)
                    .where(ProductProcess.product_id == sp.product_id)
                    .order_by(ProductProcess.sequence)
                )
                result = await db.execute(stmt)
                processes = result.all()
                
                import json
                if not processes:
                    prod_obj = await db.get(Product, sp.product_id)
                    c_type = "PURCHASE" if (prod_obj and prod_obj.item_type in ["RAW_MATERIAL", "PART"]) else "INTERNAL"
                    plan_item = ProductionPlanItem(
                        plan_id=plan.id,
                        product_id=sp.product_id,
                        process_name="기본 생산 공정",
                        sequence=1,
                        course_type=c_type,
                        quantity=sp.quantity,
                        status=ProductionStatus.PLANNED,
                        cost=0
                    )
                    db.add(plan_item)
                else:
                    for proc, proc_name, proc_course_type, prod_drawing, prod_item_type in processes:
                        # Merge attachments: process attachment + product drawing
                        final_attachments = []
                        
                        # Add product drawing files
                        if prod_drawing:
                            try:
                                parsed = json.loads(prod_drawing) if isinstance(prod_drawing, str) else prod_drawing
                                if isinstance(parsed, list): final_attachments.extend(parsed)
                                else: final_attachments.append(parsed)
                            except: final_attachments.append(prod_drawing)
                        
                        # Add process attachment files
                        if proc.attachment_file:
                            try:
                                parsed = json.loads(proc.attachment_file) if isinstance(proc.attachment_file, str) else proc.attachment_file
                                if isinstance(parsed, list): final_attachments.extend(parsed)
                                else: final_attachments.append(parsed)
                            except: final_attachments.append(proc.attachment_file)
                        
                        # Deduplicate and format
                        unique_attachments = []
                        seen_urls = set()
                        for att in final_attachments:
                            if isinstance(att, dict) and att.get('url'):
                                if att['url'] not in seen_urls:
                                    unique_attachments.append(att)
                                    seen_urls.add(att['url'])
                            elif isinstance(att, str):
                                if att not in seen_urls:
                                    unique_attachments.append(att)
                                    seen_urls.add(att)

                        final_attachment_json = json.dumps(unique_attachments, ensure_ascii=False) if unique_attachments else None

                        final_course_type = proc.course_type or proc_course_type or ("PURCHASE" if prod_item_type in ["RAW_MATERIAL", "PART"] else "INTERNAL")
                        plan_item = ProductionPlanItem(
                            plan_id=plan.id,
                            product_id=sp.product_id,
                            process_name=proc_name,
                            sequence=proc.sequence,
                            course_type=final_course_type,
                            partner_name=proc.partner_name,
                            work_center=proc.equipment_name,
                            estimated_time=proc.estimated_time,
                            attachment_file=final_attachment_json,
                            quantity=sp.quantity,
                            status=ProductionStatus.PLANNED,
                            cost=(getattr(proc, 'cost', 0) or 0) * sp.quantity,
                            unit_price=getattr(proc, 'cost', 0) or 0
                        )
                        db.add(plan_item)

            else:
                # Sales Order logic
                if plan_in.items:
                    # User provided custom items from frontend modal, USE THEM
                    for item_in in plan_in.items:
                        plan_item = ProductionPlanItem(
                            plan_id=plan.id,
                            product_id=item_in.product_id,
                            process_name=item_in.process_name,
                            sequence=item_in.sequence,
                            course_type=item_in.course_type,
                            partner_name=item_in.partner_name,
                            worker_id=item_in.worker_id,
                            equipment_id=item_in.equipment_id,
                            estimated_time=item_in.estimated_time,
                            start_date=item_in.start_date,
                            end_date=item_in.end_date,
                            cost=item_in.cost,
                            unit_price=item_in.unit_price or 0,
                            quantity=item_in.quantity,
                            gross_quantity=item_in.gross_quantity,
                            stock_use_quantity=item_in.stock_use_quantity,
                            note=item_in.note,
                            status=ProductionStatus.PLANNED
                        )
                        db.add(plan_item)
                else:
                    # Fallback to standard processes if no items provided
                    result = await db.execute(select(SalesOrderItem).where(SalesOrderItem.order_id == plan_in.order_id))
                    order_items = result.scalars().all()
                    for item in order_items:
                        stmt = (
                            select(ProductProcess, Process.name, Process.course_type, Product.drawing_file)
                            .join(Process, ProductProcess.process_id == Process.id)
                            .join(Product, ProductProcess.product_id == Product.id)
                            .where(ProductProcess.product_id == item.product_id)
                            .order_by(ProductProcess.sequence)
                        )
                        result = await db.execute(stmt)
                        processes = result.all()
                        
                        if not processes:
                            # Handle items with no standard processes
                            plan_item = ProductionPlanItem(
                                plan_id=plan.id,
                                product_id=item.product_id,
                                process_name="기본 공정",
                                sequence=1,
                                course_type="INTERNAL",
                                quantity=item.quantity,
                                status=ProductionStatus.PLANNED,
                                cost=0
                            )
                            db.add(plan_item)
                            continue

                        import json
                        for proc, proc_name, proc_course_type, prod_drawing in processes:
                            # Merge attachments
                            final_attachments = []
                            if prod_drawing:
                                try:
                                    parsed = json.loads(prod_drawing) if isinstance(prod_drawing, str) else prod_drawing
                                    if isinstance(parsed, list): final_attachments.extend(parsed)
                                    else: final_attachments.append(parsed)
                                except: final_attachments.append(prod_drawing)
                            
                            if proc.attachment_file:
                                try:
                                    parsed = json.loads(proc.attachment_file) if isinstance(proc.attachment_file, str) else proc.attachment_file
                                    if isinstance(parsed, list): final_attachments.extend(parsed)
                                    else: final_attachments.append(parsed)
                                except: final_attachments.append(proc.attachment_file)
                            
                            unique_attachments = []
                            seen_urls = set()
                            for att in final_attachments:
                                if isinstance(att, dict) and att.get('url'):
                                    if att['url'] not in seen_urls:
                                        unique_attachments.append(att)
                                        seen_urls.add(att['url'])
                                elif isinstance(att, str):
                                    if att not in seen_urls:
                                        unique_attachments.append(att)
                                        seen_urls.add(att)

                            final_attachment_json = json.dumps(unique_attachments, ensure_ascii=False) if unique_attachments else None

                            final_course_type = proc.course_type or proc_course_type or "INTERNAL"
                            plan_item = ProductionPlanItem(
                                plan_id=plan.id,
                                product_id=item.product_id,
                                process_name=proc_name,
                                sequence=proc.sequence,
                                course_type=final_course_type,
                                partner_name=proc.partner_name,
                                work_center=proc.equipment_name,
                                estimated_time=proc.estimated_time,
                                attachment_file=final_attachment_json,
                                quantity=item.quantity,
                                status=ProductionStatus.PLANNED,
                                cost=(getattr(proc, 'cost', 0) or 0) * item.quantity,
                                unit_price=getattr(proc, 'cost', 0) or 0
                            )
                            db.add(plan_item)


        await db.commit()
        await db.refresh(plan)
        
        # Reload logic (Update options to include stock_production and stock_production_order)
        result = await db.execute(
            select(ProductionPlan)
            .options(
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                    selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                    selectinload(Product.bom_items).selectinload(BOM.child_product)
                ),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.stock_production).options(
                    selectinload(StockProduction.product),
                    selectinload(StockProduction.partner),
                    selectinload(StockProduction.order).selectinload(StockProductionOrder.partner)
                ),
                selectinload(ProductionPlan.stock_production_order).options(
                    selectinload(StockProductionOrder.partner)
                ),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.plan).options(
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                    selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                    selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
                ),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.work_log_items).options(
                    selectinload(WorkLogItem.work_log).selectinload(WorkLog.worker),
                    selectinload(WorkLogItem.worker)
                )
            )
            .where(ProductionPlan.id == plan.id)
        )

        plan = result.scalars().first()
        for item in plan.items:
            item.completed_quantity = calculate_completed_quantity(item)
        return plan
    except MultipleResultsFound:
        raise HTTPException(status_code=400, detail="데이터 중복 오류: 동일 품목에 대해 여러 개의 수주 또는 마스터 데이터가 발견되었습니다. 관리자에게 문의하세요.")

def calculate_completed_quantity(item: ProductionPlanItem) -> int:
    """
    Calculate completed quantity based on course type and status.
    For Purchase/Outsourcing, COMPLETED status means 100% progress;
    when partially received, sum received_quantity from linked PO/OO items.
    Otherwise, sum from work logs.
    """
    from sqlalchemy.orm import attributes
    state = attributes.instance_state(item)

    if item.course_type == "PURCHASE":
        if item.status == ProductionStatus.COMPLETED:
            return item.quantity
        if "purchase_items" not in state.unloaded:
            try:
                rec = sum(
                    int(pi.received_quantity or 0)
                    for pi in (item.purchase_items or [])
                    if not (pi.purchase_order and pi.purchase_order.status == PurchaseStatus.CANCELED)
                )
                return min(item.quantity or 0, rec)
            except Exception:
                return 0
        return 0

    if item.course_type == "OUTSOURCING":
        if item.status == ProductionStatus.COMPLETED:
            return item.quantity
        if "outsourcing_items" not in state.unloaded:
            try:
                rec = sum(
                    int(oi.received_quantity or 0)
                    for oi in (item.outsourcing_items or [])
                    if not (oi.outsourcing_order and oi.outsourcing_order.status == OutsourcingStatus.CANCELED)
                )
                return min(item.quantity or 0, rec)
            except Exception:
                return 0
        return 0

    if "work_log_items" in state.unloaded:
        return 0

    try:
        return sum(wl.good_quantity for wl in item.work_log_items)
    except Exception:
        return 0

@router.put("/plans/{plan_id}", response_model=schemas.ProductionPlan)
async def update_production_plan(
    plan_id: int,
    plan_in: schemas.ProductionPlanUpdate,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Update a production plan. Preserves existing items to maintain links to orders.
    """
    # 1. Fetch Plan with items
    result = await db.execute(
        select(ProductionPlan)
        .options(selectinload(ProductionPlan.items))
        .where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    
    if not plan:
        raise HTTPException(status_code=404, detail="Production Plan not found")

    # 2. Update Header & Items
    update_data = plan_in.model_dump(exclude_unset=True)
    
    # [보강] 이미 COMPLETED인 경우 모든 하위 공정이 완료 상태일 때만 상태 역행 방지 (미완료 공정이 있으면 진행중 전환 허용)
    incoming_items_list = plan_in.items if plan_in.items is not None else plan.items
    all_items_completed = bool(incoming_items_list) and all(
        getattr(i, "status", None) == ProductionStatus.COMPLETED or str(getattr(i, "status", "")) == "COMPLETED"
        for i in incoming_items_list
    )
    if plan.status == ProductionStatus.COMPLETED and update_data.get("status") == ProductionStatus.CONFIRMED:
        if all_items_completed:
            update_data["status"] = ProductionStatus.COMPLETED
            print(f"Update: Prevented status reversion from COMPLETED to CONFIRMED for Plan #{plan_id}")
        else:
            update_data["status"] = ProductionStatus.IN_PROGRESS
            plan.actual_completion_date = None

    items_data = update_data.pop("items", None)
    
    for field, value in update_data.items():
        setattr(plan, field, value)

    # --- [NEW] 만약 생산 계획 헤더가 COMPLETED로 변경되었다면 하위 모든 공정도 완료 처리 및 날짜 기록 ---
    if update_data.get("status") == ProductionStatus.COMPLETED:
        plan.actual_completion_date = now_kst().date()
        for item in plan.items:
            if item.status != ProductionStatus.COMPLETED:
                # from app.api.endpoints.production import on_production_item_completed # Same file
                await on_production_item_completed(db, item, reference=f"Manual Plan Completion (Plan #{plan_id})")

    # --- [NEW] 공정 상세 항목(items) 업데이트 로직 ---
    if plan_in.items is not None:
        current_items_map = {item.id: item for item in plan.items}
        
        # 1. 삭제 및 업데이트 처리
        # incoming_ids = {item_in.id for item_in in plan_in.items if item_in.id} # Pydantic objects use dot
        incoming_ids = {item_in.id for item_in in plan_in.items if item_in.id}
        for item_id, item in list(current_items_map.items()):
            if item_id not in incoming_ids:
                await db.delete(item)
        
        # 2. 업데이트 및 추가 처리
        for item_in in plan_in.items:
            if item_in.id and item_in.id in current_items_map:
                # 기존 항목 업데이트
                existing_item = current_items_map[item_in.id]
                item_update_dict = item_in.model_dump(exclude_unset=True, exclude={"id"})
                for k, v in item_update_dict.items():
                    setattr(existing_item, k, v)
                await sync_plan_item_cost(db, existing_item)
            else:
                # 신규 항목 추가
                new_item = ProductionPlanItem(
                    plan_id=plan_id,
                    **item_in.model_dump(exclude={"id"})
                )
                db.add(new_item)
                await sync_plan_item_cost(db, new_item)

    await db.flush()
    await db.commit()
    
    # --- Trigger Side Effects ---
    # [FIX] Check for Auto-Completion if items were updated
    if plan_in.items:
        all_qty_zero = all((i.quantity or 0) == 0 for i in plan_in.items)
        if all_qty_zero:
            plan.status = ProductionStatus.COMPLETED
            if not plan.actual_completion_date:  # [FIX] 완료일 미설정 시 오늘 날짜
                plan.actual_completion_date = now_kst().date()


    if plan.status == ProductionStatus.COMPLETED:
        await process_stock_deduction(db, plan_id=plan.id)
        # Re-fetch with needed relationships for effects
        res = await db.execute(select(ProductionPlan).options(
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order).selectinload(PurchaseOrder.items),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order).selectinload(OutsourcingOrder.items),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
            selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
            selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
        ).where(ProductionPlan.id == plan.id))
        refetched_plan = res.scalars().first()
        await _handle_production_completion_effects(db, refetched_plan)
        await db.commit()
    elif plan.status == ProductionStatus.CONFIRMED:

        await process_stock_deduction(db, plan_id=plan.id)
        from app.api.utils.mrp import calculate_and_record_mrp
        await calculate_and_record_mrp(db, plan_id=plan.id)
    elif plan.status == ProductionStatus.IN_PROGRESS and plan_in.items:
        # [FIX] IN_PROGRESS 상태에서 items(stock_use_quantity/quantity) 변경 시 MRP 재계산
        # 재고소진량 입력 후 BOM 부품 소요량이 순생산량 기준으로 재반영되도록 함
        qty_fields = {'stock_use_quantity', 'quantity', 'gross_quantity'}
        has_qty_change = any(
            qty_fields & set(i.model_fields_set)
            for i in plan_in.items
        )
        if has_qty_change:
            from app.api.utils.mrp import calculate_and_record_mrp
            await calculate_and_record_mrp(db, plan_id=plan.id)
            print(f"[update_plan] MRP recalculated for IN_PROGRESS plan {plan_id} due to item qty change.")
    
    # 4. Re-fetch with full options for response
    result = await db.execute(
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                selectinload(Product.bom_items).selectinload(BOM.child_product)
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
            selectinload(ProductionPlan.stock_production).options(
                selectinload(StockProduction.product),
                selectinload(StockProduction.partner)
            ),
            selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.plan).options(
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.work_log_items).options(
                selectinload(WorkLogItem.work_log).selectinload(WorkLog.worker),
                selectinload(WorkLogItem.worker)
            )
        )
        .where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    for item in plan.items:
        item.completed_quantity = calculate_completed_quantity(item)
    return plan

@router.post("/plans/{plan_id}/export_excel", response_model=schemas.ProductionPlan)
async def export_production_plan_excel(
    plan_id: int,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Generate an Excel file for the Production Plan and attach it.
    """
    # 1. Fetch Plan with all relations
    result = await db.execute(
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner)
        )
        .where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    
    if not plan:
        raise HTTPException(status_code=404, detail="Production Plan not found")

    # 2. Parse Metadata
    metadata = {}
    if plan.sheet_metadata:
        try:
            metadata = json.loads(plan.sheet_metadata) if isinstance(plan.sheet_metadata, str) else plan.sheet_metadata
        except:
            pass
            
    order = plan.order

    # 3. Create Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "생산관리시트"

    # Define Styles
    header_font = Font(name='Malgun Gothic', size=14, bold=True)
    bold_font = Font(name='Malgun Gothic', size=10, bold=True)
    normal_font = Font(name='Malgun Gothic', size=10)
    
    center_align = Alignment(horizontal='center', vertical='center', wrap_text=True)
    left_align = Alignment(horizontal='left', vertical='center', wrap_text=True)
    
    thin_border = Border(
        left=Side(style='thin'),
        right=Side(style='thin'),
        top=Side(style='thin'),
        bottom=Side(style='thin')
    )
    gray_fill = PatternFill(start_color="F3F4F6", end_color="F3F4F6", fill_type="solid")

    def style_range(ws, cell_range, border=thin_border, font=normal_font, alignment=center_align, fill=None):
        for row in ws[cell_range]:
            for cell in row:
                cell.border = border
                cell.font = font
                cell.alignment = alignment
                if fill:
                    cell.fill = fill

    col_widths = {'A': 10, 'B': 10, 'C': 15, 'D': 25, 'E': 15, 'F': 12, 'G': 12, 'H': 10, 'I': 10, 'J': 10}
    for col, width in col_widths.items():
        ws.column_dimensions[col].width = width

    ws.merge_cells('A1:J2')
    title_cell = ws['A1']
    title_cell.value = "생산관리시트"
    title_cell.font = header_font
    title_cell.alignment = center_align

    ws.merge_cells('B4:E4')
    ws.merge_cells('G4:J4')
    ws['A4'] = "고객"
    ws['B4'] = order.partner.name if order and order.partner else "-"
    ws['F4'] = "수주일"
    ws['G4'] = str(order.order_date) if order and order.order_date else "-"
    
    ws.merge_cells('B5:E5')
    ws.merge_cells('G5:J5')
    ws['A5'] = "품명"
    unique_products = []
    seen = set()
    for item in plan.items:
        if item.product and item.product.id not in seen:
            seen.add(item.product.id)
            unique_products.append({"product": item.product, "quantity": item.quantity, "note": item.note})
            
    summary_prod_name = "-"
    if unique_products:
        summary_prod_name = unique_products[0]["product"].name
        if len(unique_products) > 1:
            summary_prod_name += f" 외 {len(unique_products) - 1}건"
            
    ws['B5'] = summary_prod_name
    ws['F5'] = "요구납기일"
    ws['G5'] = str(order.delivery_date) if order and order.delivery_date else "-"

    ws.merge_cells('B6:E6')
    ws.merge_cells('G6:J6')
    ws['A6'] = "수주금액"
    ws['B6'] = metadata.get('order_amount', str(order.total_amount) if order else "-")
    ws['F6'] = "수주담당자"
    ws['G6'] = metadata.get('manager', "-")

    style_range(ws, 'A4:A6', font=bold_font, fill=gray_fill)
    style_range(ws, 'F4:F6', font=bold_font, fill=gray_fill)
    style_range(ws, 'A4:J6')

    start_row = 8
    ws.merge_cells(f'A{start_row}:C{start_row}')
    ws.merge_cells(f'D{start_row}:F{start_row}')
    ws.merge_cells(f'G{start_row}:H{start_row}')
    ws.merge_cells(f'I{start_row}:J{start_row}')
    
    ws[f'A{start_row}'] = "품명"
    ws[f'D{start_row}'] = "규격"
    ws[f'G{start_row}'] = "재질"
    ws[f'I{start_row}'] = "수량"
    style_range(ws, f'A{start_row}:J{start_row}', font=bold_font, fill=gray_fill)

    curr_row = start_row + 1
    for prod_info in unique_products:
        ws.merge_cells(f'A{curr_row}:C{curr_row}')
        ws.merge_cells(f'D{curr_row}:F{curr_row}')
        ws.merge_cells(f'G{curr_row}:H{curr_row}')
        ws.merge_cells(f'I{curr_row}:J{curr_row}')
        
        ws[f'A{curr_row}'] = prod_info["product"].name
        ws[f'D{curr_row}'] = prod_info["product"].specification or "-"
        ws[f'G{curr_row}'] = prod_info["product"].material or "-"
        ws[f'I{curr_row}'] = prod_info["quantity"]
        
        style_range(ws, f'A{curr_row}:J{curr_row}', alignment=center_align)
        ws[f'A{curr_row}'].alignment = left_align
        curr_row += 1

    while curr_row < start_row + 4:
        ws.merge_cells(f'A{curr_row}:C{curr_row}')
        ws.merge_cells(f'D{curr_row}:F{curr_row}')
        ws.merge_cells(f'G{curr_row}:H{curr_row}')
        ws.merge_cells(f'I{curr_row}:J{curr_row}')
        style_range(ws, f'A{curr_row}:J{curr_row}')
        curr_row += 1

    memo_row = curr_row + 1
    ws.merge_cells(f'A{memo_row}:A{memo_row+1}')
    ws.merge_cells(f'B{memo_row}:J{memo_row+1}')
    ws[f'A{memo_row}'] = "Memo"
    ws[f'B{memo_row}'] = metadata.get('memo', "")
    style_range(ws, f'A{memo_row}:A{memo_row+1}', font=bold_font, fill=gray_fill)
    style_range(ws, f'B{memo_row}:J{memo_row+1}', alignment=left_align)

    proc_start_row = memo_row + 3
    headers = ["구분", "순번", "공정", "공정내용", "업체", "품명", "규격", "수량", "시작", "종료"]
    for i, h in enumerate(headers):
        cell = ws.cell(row=proc_start_row, column=i+1, value=h)
        cell.font = bold_font
        cell.fill = gray_fill
        cell.border = thin_border
        cell.alignment = center_align

    proc_row = proc_start_row + 1
    def get_type_label(ctype):
        if not ctype: return "-"
        if "INTERNAL" in ctype or "자가" in ctype: return "자가"
        if "OUTSOURCING" in ctype or "외주" in ctype: return "외주"
        if "PURCHASE" in ctype or "구매" in ctype: return "구매"
        return ctype
        
    for idx, item in enumerate(plan.items):
        ws.cell(row=proc_row, column=1, value=get_type_label(item.course_type))
        ws.cell(row=proc_row, column=2, value=item.sequence or (idx + 1))
        ws.cell(row=proc_row, column=3, value=item.process_name or "-")
        
        note_cell = ws.cell(row=proc_row, column=4, value=item.note or "-")
        note_cell.alignment = left_align
        
        partner_cell = ws.cell(row=proc_row, column=5, value=item.partner_name or "-")
        partner_cell.alignment = left_align
        
        ws.cell(row=proc_row, column=6, value="-")
        ws.cell(row=proc_row, column=7, value="-")
        ws.cell(row=proc_row, column=8, value=item.quantity)
        ws.cell(row=proc_row, column=9, value=str(item.start_date) if item.start_date else "-")
        ws.cell(row=proc_row, column=10, value=str(item.end_date) if item.end_date else "-")
        
        style_range(ws, f'A{proc_row}:J{proc_row}')
        proc_row += 1

    upload_dir = "uploads/production"
    os.makedirs(upload_dir, exist_ok=True)
    
    filename = f"ProductionSheet_{plan.id}_{now_kst().strftime('%Y%m%d_%H%M%S')}.xlsx"
    file_path = os.path.join(upload_dir, filename)
    wb.save(file_path)

    file_url = f"/uploads/production/{urllib.parse.quote(filename)}"
    new_attachment = {
        "url": file_url,
        "name": filename
    }

    current_attachments = []
    if plan.attachment_file:
        try:
           current_attachments = json.loads(plan.attachment_file) if isinstance(plan.attachment_file, str) else plan.attachment_file
           if not isinstance(current_attachments, list):
               current_attachments = [current_attachments]
        except:
            pass

    current_attachments.append(new_attachment)
    plan.attachment_file = current_attachments

    from sqlalchemy.orm.attributes import flag_modified
    flag_modified(plan, "attachment_file")

    db.add(plan)
    await db.commit()
    
    result = await db.execute(
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.items).options(
                selectinload(ProductionPlanItem.product).selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                selectinload(ProductionPlanItem.equipment),
                selectinload(ProductionPlanItem.worker),
                selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                selectinload(ProductionPlanItem.work_log_items).options(
                    selectinload(WorkLogItem.work_log).selectinload(WorkLog.worker),
                    selectinload(WorkLogItem.worker)
                )
            ),
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner)
        )
        .where(ProductionPlan.id == plan.id)
    )
    return result.scalars().first()


@router.delete("/plans/{plan_id}", status_code=200)
async def delete_production_plan(
    plan_id: int,
    db: AsyncSession = Depends(deps.get_db),
):
    """
    Delete a production plan and related data (MRP, linked Purchase/Outsourcing Items).
    Blocks if any linked material is already COMPLETED.
    """
    # 1. Fetch Plan with all relevant info for safeguard check
    result = await db.execute(
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.order).selectinload(SalesOrder.items),
            selectinload(ProductionPlan.stock_production)
        )
        .where(ProductionPlan.id == plan_id)
    )
    plan = result.scalars().first()
    
    if not plan:
        raise HTTPException(status_code=404, detail="Production Plan not found")

    from sqlalchemy import func
    from sqlalchemy.orm import joinedload
    from app.models.quality import QualityDefect
    from app.models.production import WorkOrder, ProductionStatus
    from app.models.inventory import Stock, TransactionType
    from app.api.utils.inventory import handle_stock_movement, handle_backflush

    # 🚨 [신규 안전장치] 납품 이력이 있는 수주에 연결된 계획은 삭제 불가
    # 납품이 이미 진행된 건의 생산계획이 삭제되면 수주/납품 내역과 데이터 불일치 발생
    if plan.order_id:
        from app.models.sales import DeliveryHistory
        delivery_check = await db.execute(
            select(func.count(DeliveryHistory.id))
            .where(DeliveryHistory.order_id == plan.order_id)
        )
        if delivery_check.scalar() > 0:
            raise HTTPException(
                status_code=400,
                detail="납품 이력이 존재하는 수주의 생산계획은 삭제할 수 없습니다. 납품 내역을 먼저 취소해 주세요."
            )

    # 1-1. 재고 롤백 처리 (삭제 전 실행)
    pi_result = await db.execute(
        select(ProductionPlanItem).where(ProductionPlanItem.plan_id == plan_id)
    )
    plan_items_for_rollback = pi_result.scalars().all()
    
    if plan_items_for_rollback:
        # 품목별 마지막 공정(max sequence) 아이템 추출
        last_items_by_prod = {}
        for pi in plan_items_for_rollback:
            pid = pi.product_id
            if pid not in last_items_by_prod or (pi.sequence or 0) > (last_items_by_prod[pid].sequence or 0):
                last_items_by_prod[pid] = pi

        ref_no = (
            plan.order.order_no if plan.order else (
                plan.stock_production.production_no if plan.stock_production else f"PLAN-{plan.id}"
            )
        )
        for pid, last_item in last_items_by_prod.items():
            # stock_deducted 플래그가 True이거나, 레거시 데이터로서 계획 전체가 COMPLETED인 경우 롤백 수행
            should_rollback = bool(last_item.stock_deducted) or (
                plan.status == ProductionStatus.COMPLETED and last_item.status == ProductionStatus.COMPLETED
            )
            net_qty = last_item.quantity or 0
            if should_rollback and net_qty > 0:
                await handle_stock_movement(db, pid, -net_qty, TransactionType.OUT, f"Delete Rollback ({ref_no})")
                await handle_backflush(db, pid, -net_qty, f"Delete Rollback ({ref_no})")
                last_item.stock_deducted = False
                print(f"[Delete Rollback] {ref_no} product={pid}: net_qty={net_qty} rolled back.")
            else:
                print(f"[Delete Rollback] {ref_no} product={pid}: net_qty={net_qty}, should_rollback={should_rollback}, skipping.")


    elif plan.status in [ProductionStatus.IN_PROGRESS, ProductionStatus.CONFIRMED]:
        # 생산 중 수량 차감
        if plan.stock_production:
            sp = plan.stock_production
            stock = (await db.execute(select(Stock).where(Stock.product_id == sp.product_id))).scalars().first()
            if stock: stock.in_production_quantity = max(0, stock.in_production_quantity - sp.quantity)
        elif plan.order:
            for item in plan.order.items:
                stock = (await db.execute(select(Stock).where(Stock.product_id == item.product_id))).scalars().first()
                if stock: stock.in_production_quantity = max(0, stock.in_production_quantity - item.quantity)

    # 2. Collect all linked records to check status and handle deletion
    # MRPs linked to the plan
    mrp_stmt = select(MaterialRequirement).where(MaterialRequirement.plan_id == plan_id)
    mrp_res = await db.execute(mrp_stmt)
    mrps = mrp_res.scalars().all()
    mrp_ids = [m.id for m in mrps]
    
    # Plan Items
    pi_stmt = select(ProductionPlanItem).where(ProductionPlanItem.plan_id == plan_id)
    pi_res = await db.execute(pi_stmt)
    plan_items = pi_res.scalars().all()
    plan_item_ids = [pi.id for pi in plan_items]

    all_po_items = []
    all_oo_items = []

    # Gather Purchase Items via MRP
    if mrp_ids:
        po_via_mrp = await db.execute(
            select(PurchaseOrderItem).options(joinedload(PurchaseOrderItem.purchase_order))
            .where(PurchaseOrderItem.material_requirement_id.in_(mrp_ids))
        )
        all_po_items.extend(po_via_mrp.scalars().all())

    # Gather Purchase/Outsourcing Items via Plan Items
    if plan_item_ids:
        po_via_pi = await db.execute(
            select(PurchaseOrderItem).options(joinedload(PurchaseOrderItem.purchase_order))
            .where(PurchaseOrderItem.production_plan_item_id.in_(plan_item_ids))
        )
        all_po_items.extend(po_via_pi.scalars().all())
        
        oo_via_pi = await db.execute(
            select(OutsourcingOrderItem).options(joinedload(OutsourcingOrderItem.outsourcing_order))
            .where(OutsourcingOrderItem.production_plan_item_id.in_(plan_item_ids))
        )
        all_oo_items.extend(oo_via_pi.scalars().all())

    # 🚨 ERP Safeguard: Check for COMPLETED status
    for p_item in all_po_items:
        if p_item.purchase_order and p_item.purchase_order.status == PurchaseStatus.COMPLETED:
            raise HTTPException(
                status_code=400, 
                detail="이미 입고 완료된 자재가 있어 생산계획을 삭제할 수 없습니다. 입고를 먼저 취소해 주세요."
            )
    
    for o_item in all_oo_items:
        if o_item.outsourcing_order and o_item.outsourcing_order.status == OutsourcingStatus.COMPLETED:
            raise HTTPException(
                status_code=400, 
                detail="이미 입고 완료된 외주 건이 있어 생산계획을 삭제할 수 없습니다. 입고를 먼저 취소해 주세요."
            )

    # 3. Cascading Deletion
    affected_po_ids = set(p.purchase_order_id for p in all_po_items if p.purchase_order_id)
    affected_oo_ids = set(o.outsourcing_order_id for o in all_oo_items if o.outsourcing_order_id)

    # Delete Purchase/Outsourcing Items
    # Note: Use a set of unique item IDs to avoid double-deletion if linked to BOTH plan and MRP
    unique_po_ids = set()
    for p_item in all_po_items:
        if p_item.id not in unique_po_ids:
            await db.delete(p_item)
            unique_po_ids.add(p_item.id)
            
    unique_oo_ids = set()
    for o_item in all_oo_items:
        if o_item.id not in unique_oo_ids:
            await db.delete(o_item)
            unique_oo_ids.add(o_item.id)
    
    await db.flush()

    # Delete empty Order headers (headers with no items left)
    for po_id in affected_po_ids:
        rem_res = await db.execute(select(func.count(PurchaseOrderItem.id)).where(PurchaseOrderItem.purchase_order_id == po_id))
        if rem_res.scalar() == 0:
            po = await db.get(PurchaseOrder, po_id)
            if po: await db.delete(po)

    for oo_id in affected_oo_ids:
        rem_res = await db.execute(select(func.count(OutsourcingOrderItem.id)).where(OutsourcingOrderItem.outsourcing_order_id == oo_id))
        if rem_res.scalar() == 0:
            oo = await db.get(OutsourcingOrder, oo_id)
            if oo: await db.delete(oo)

    # Delete MRPs
    for m in mrps:
        await db.delete(m)

    # 4. Cleanup other plan-linked entities
    # Delete Quality Defects
    qd_stmt = select(QualityDefect).where(QualityDefect.plan_id == plan_id)
    qd_res = await db.execute(qd_stmt)
    for qd in qd_res.scalars().all():
        await db.delete(qd)
        
    # Delete Work Orders
    if plan_item_ids:
        wo_stmt = select(WorkOrder).where(WorkOrder.plan_item_id.in_(plan_item_ids))
        wo_res = await db.execute(wo_stmt)
        for wo in wo_res.scalars().all():
            await db.delete(wo)

    # Update linked sales order status (rollback to CONFIRMED) or stock production status (rollback to PENDING)
    # 보호: 이미 납품완료된 수주는 되돌리지 않음
    if plan.order:
        if plan.order.status not in [
            OrderStatus.DELIVERY_COMPLETED,
            OrderStatus.PARTIALLY_DELIVERED,
        ]:
            plan.order.status = OrderStatus.CONFIRMED
            db.add(plan.order)
    if plan.stock_production:
        plan.stock_production.status = StockProductionStatus.PENDING
        db.add(plan.stock_production)
    if plan.stock_production_order_id:
        sp_stmt = select(StockProduction).where(StockProduction.order_id == plan.stock_production_order_id)
        for sp_item in (await db.execute(sp_stmt)).scalars().all():
            sp_item.status = StockProductionStatus.PENDING
            db.add(sp_item)

    # Finally, delete the plan itself
    await db.delete(plan)
    await db.commit()
    
    return {"message": "Production Plan and all related data (MRP, unreceived orders) deleted successfully"}


@router.patch("/plans/{plan_id}/status", response_model=schemas.ProductionPlan)
async def update_production_plan_status(
    plan_id: int,
    status: ProductionStatus,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Update production plan status.
    If COMPLETED, update SalesOrder status to PRODUCTION_COMPLETED.
    """
    try:
        # Eager load items and linked orders
        result = await db.execute(
            select(ProductionPlan)
            .options(
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).options(
                    selectinload(PurchaseOrderItem.purchase_order).selectinload(PurchaseOrder.items)
                ),
                selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).options(
                    selectinload(OutsourcingOrderItem.outsourcing_order).selectinload(OutsourcingOrder.items)
                ),
                selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product)
            )
            .where(ProductionPlan.id == plan_id)
        )
        plan = result.scalars().first()
        
        if not plan:
            raise HTTPException(status_code=404, detail="Production Plan not found")
            
        old_status = plan.status
        plan.status = status
        
        # 0. CONFIRMED Trigger: Calculate MRP directly inline
        if status == ProductionStatus.CONFIRMED and old_status != ProductionStatus.CONFIRMED:
            print(f"MRP Generation Started for Plan {plan_id}")
            # [FIX] Deduct stock use quantity from inventory
            await process_stock_deduction(db, plan_id=plan_id)
            
            from app.api.utils.mrp import calculate_and_record_mrp
            await calculate_and_record_mrp(db, plan_id=plan_id)
            print(f"MRP Generation Completed for Plan {plan_id}")
        
        # Auto-Complete Logic
        if status == ProductionStatus.COMPLETED:
            affected_po_ids = set()
            affected_oo_ids = set()
            
            for item in plan.items:
                # 0. Update Child Item status to COMPLETED if not already
                if item.status != ProductionStatus.COMPLETED:
                    item.status = ProductionStatus.COMPLETED
                    db.add(item)

                # 1. Update Purchase Items
                for po_item in item.purchase_items:
                    # Set received quantity to full
                    if po_item.quantity > po_item.received_quantity:
                        po_item.received_quantity = po_item.quantity
                        db.add(po_item)
                    affected_po_ids.add(po_item.purchase_order_id)
                    
                # 2. Update Outsourcing Items
                for oo_item in item.outsourcing_items:
                    if oo_item.status != OutsourcingStatus.COMPLETED:
                        oo_item.status = OutsourcingStatus.COMPLETED
                        db.add(oo_item)
                    affected_oo_ids.add(oo_item.outsourcing_order_id)
            
            await db.flush()
            
            # 3. Check and Complete Purchase Orders
            for po_id in affected_po_ids:
                po_query = select(PurchaseOrder).options(selectinload(PurchaseOrder.items)).where(PurchaseOrder.id == po_id)
                po_result = await db.execute(po_query)
                po = po_result.scalars().first()
                
                if po:
                    # Check if all items are fully received
                    all_received = all(i.received_quantity >= i.quantity for i in po.items)
                    if all_received:
                        po.status = PurchaseStatus.COMPLETED
                        po.delivery_date = now_kst().date() # Set actual delivery date?
                        db.add(po)

            # 4. Check and Complete Outsourcing Orders
            for oo_id in affected_oo_ids:
                oo_query = select(OutsourcingOrder).options(selectinload(OutsourcingOrder.items)).where(OutsourcingOrder.id == oo_id)
                oo_result = await db.execute(oo_query)
                oo = oo_result.scalars().first()
                
                if oo:
                    # Check if all items are completed
                    all_completed = all(i.status == OutsourcingStatus.COMPLETED for i in oo.items)
                    if all_completed:
                        oo.status = OutsourcingStatus.COMPLETED
                        oo.delivery_date = now_kst().date()
                        db.add(oo)

            await process_stock_deduction(db, plan_id=plan_id)
            # Re-fetch plan with all relationships needed for completion effects
            _refetch_res = await db.execute(
                select(ProductionPlan).options(
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order).selectinload(PurchaseOrder.items),
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order).selectinload(OutsourcingOrder.items),
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
                    selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                    selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                ).where(ProductionPlan.id == plan_id)
            )
            _plan_for_effects = _refetch_res.scalars().first()
            await _handle_production_completion_effects(db, _plan_for_effects)
                
        # Rollback Logic (COMPLETED -> NOT COMPLETED)
        elif old_status == ProductionStatus.COMPLETED and status != ProductionStatus.COMPLETED:
            # 1. 품목별 마지막 공정의 stock_deducted 기준으로 정확히 실생산량(net_qty)만 롤백
            last_items_by_product = {}
            for item in plan.items:
                pid = item.product_id
                if pid not in last_items_by_product or (item.sequence or 0) > (last_items_by_product[pid].sequence or 0):
                    last_items_by_product[pid] = item

            ref_code = (
                plan.order.order_no if plan.order else (
                    plan.stock_production.production_no if plan.stock_production else f"Plan#{plan.id}"
                )
            )

            for pid, last_item in last_items_by_product.items():
                prod_qty = max(0, last_item.quantity or 0)
                if prod_qty > 0 and last_item.stock_deducted:
                    last_item.stock_deducted = False
                    db.add(last_item)

                    # 1-1. 완제품 입고 취소 (차감)
                    await handle_stock_movement(
                        db=db,
                        product_id=pid,
                        quantity=-prod_qty,
                        transaction_type=TransactionType.OUT,
                        reference=f"Rollback ({ref_code})"
                    )
                    # 1-2. 하위 부품 Backflush 취소 (원복)
                    await handle_backflush(
                        db=db,
                        parent_product_id=pid,
                        produced_quantity=-prod_qty,
                        reference=f"Rollback ({ref_code})"
                    )
                    # 1-3. 생산 중 수량 복원
                    if status in [ProductionStatus.IN_PROGRESS, ProductionStatus.CONFIRMED]:
                        stock_query = select(Stock).where(Stock.product_id == pid)
                        s_res = await db.execute(stock_query)
                        stock = s_res.scalars().first()
                        if stock:
                            stock.in_production_quantity = (stock.in_production_quantity or 0) + prod_qty
                            db.add(stock)

            if plan.stock_production:
                sp = plan.stock_production
                if status in [ProductionStatus.IN_PROGRESS, ProductionStatus.CONFIRMED]:
                    sp.status = StockProductionStatus.IN_PROGRESS
                elif status == ProductionStatus.CANCELED:
                    sp.status = StockProductionStatus.CANCELLED
                db.add(sp)

            if plan.stock_production_order_id:
                sp_stmt = select(StockProduction).where(StockProduction.order_id == plan.stock_production_order_id)
                for sp_item in (await db.execute(sp_stmt)).scalars().all():
                    if status in [ProductionStatus.IN_PROGRESS, ProductionStatus.CONFIRMED]:
                        sp_item.status = StockProductionStatus.IN_PROGRESS
                    elif status == ProductionStatus.CANCELED:
                        sp_item.status = StockProductionStatus.CANCELLED
                    db.add(sp_item)

            if plan.order:
                # 보호: 이미 납품완료된 수주는 되돌리지 않음
                if plan.order.status not in [
                    OrderStatus.DELIVERY_COMPLETED,
                    OrderStatus.PARTIALLY_DELIVERED,
                ]:
                    plan.order.status = OrderStatus.CONFIRMED
                    db.add(plan.order)

            # 2. Rollback Linked Orders (Back to PENDING)
            affected_po_ids = set()
            affected_oo_ids = set()
            for item in plan.items:
                for po_item in item.purchase_items:
                    po_item.received_quantity = 0
                    db.add(po_item)
                    affected_po_ids.add(po_item.purchase_order_id)
                
                for oo_item in item.outsourcing_items:
                    oo_item.status = OutsourcingStatus.PENDING
                    db.add(oo_item)
                    affected_oo_ids.add(oo_item.outsourcing_order_id)
            
            await db.flush()

            # Update PurchaseOrder statuses
            for po_id in affected_po_ids:
                po = await db.get(PurchaseOrder, po_id)
                if po:
                    po.status = PurchaseStatus.PENDING
                    db.add(po)
            
            # Update OutsourcingOrder statuses
            for oo_id in affected_oo_ids:
                oo = await db.get(OutsourcingOrder, oo_id)
                if oo:
                    oo.status = OutsourcingStatus.PENDING
                    db.add(oo)

        elif status == ProductionStatus.IN_PROGRESS:
            if plan.order:
                # 보호: 이미 납품완료된 수주는 되돌리지 않음
                if plan.order.status not in [
                    OrderStatus.DELIVERY_COMPLETED,
                    OrderStatus.PARTIALLY_DELIVERED,
                ]:
                    plan.order.status = OrderStatus.CONFIRMED
                    db.add(plan.order)
            if plan.stock_production:
                plan.stock_production.status = StockProductionStatus.IN_PROGRESS
                db.add(plan.stock_production)
            if plan.stock_production_order_id:
                sp_stmt = select(StockProduction).where(StockProduction.order_id == plan.stock_production_order_id)
                for sp_item in (await db.execute(sp_stmt)).scalars().all():
                    if sp_item.status != StockProductionStatus.COMPLETED:
                        sp_item.status = StockProductionStatus.IN_PROGRESS
                        db.add(sp_item)
            
        await db.commit()
        
        # Re-fetch with full options for response
        result = await db.execute(
            select(ProductionPlan)
            .options(
                selectinload(ProductionPlan.items).options(
                    selectinload(ProductionPlanItem.product).selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                    selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                    selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                    selectinload(ProductionPlanItem.plan).options(
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).options(
                            selectinload(StockProduction.product),
                            selectinload(StockProduction.partner),
                        ),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
                    ),
                    selectinload(ProductionPlanItem.work_log_items),  # Fix: MissingGreenlet
                    selectinload(ProductionPlanItem.equipment),
                    selectinload(ProductionPlanItem.worker),
                ),
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
                selectinload(ProductionPlan.stock_production).selectinload(StockProduction.product),
                selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
                selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
            )
            .where(ProductionPlan.id == plan_id)
        )
        return result.scalars().first()
    except MultipleResultsFound:
        raise HTTPException(status_code=400, detail="데이터 중복 오류: 동일 품목에 대해 여러 개의 재고 레코드가 발견되었습니다. 관리자에게 문의하세요.")

@router.patch("/plan-items/{item_id}", response_model=schemas.ProductionPlanItem)
async def update_production_plan_item(
    item_id: int,
    item_in: schemas.ProductionPlanItemUpdate,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Update a single production plan item (status, attachment, etc).
    """
    result = await db.execute(
        select(ProductionPlanItem)
        .options(
            selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order)
        )
        .where(ProductionPlanItem.id == item_id)
    )
    item = result.scalars().first()
    if not item:
        raise HTTPException(status_code=404, detail="Plan Item not found")

    old_status = item.status
    update_data = item_in.model_dump(exclude_unset=True)
    
    # [FIX] 재고소진량 변경 감지: 적용 전 plan_id와 재계산 필요 여부 기록
    should_recalculate_mrp = (
        "stock_use_quantity" in update_data or "quantity" in update_data
    )
    plan_id_for_mrp = item.plan_id
    
    for field, value in update_data.items():
        setattr(item, field, value)

    # Sync cost for external items if they have linked PO/OO
    if item.course_type in ["PURCHASE", "OUTSOURCING"]:
        total_linked_cost = 0.0
        # Load linked items if not already loaded (though they might be lazy loaded)
        for pi in item.purchase_items:
            total_linked_cost += (pi.quantity * pi.unit_price)
        for oi in item.outsourcing_items:
            total_linked_cost += (oi.quantity * oi.unit_price)
        
        if total_linked_cost > 0:
            item.cost = total_linked_cost

    await db.commit()
    await db.refresh(item)
    
    # [FIX] 재고소진량이 변경된 경우: MRP 재계산으로 부품 소요량을 순생산량 기준으로 갱신
    if should_recalculate_mrp and plan_id_for_mrp:
        try:
            from app.api.utils.mrp import calculate_and_record_mrp
            await calculate_and_record_mrp(db, plan_id=plan_id_for_mrp)
            print(f"[update_plan_item] MRP recalculated for plan {plan_id_for_mrp} due to stock_use_quantity/quantity change.")
        except Exception as e:
            import logging
            logging.getLogger(__name__).warning(f"[update_plan_item] MRP recalculation failed: {e}")
    
    # --- Status Transition Side Effects (Complete / Revert) ---
    if "status" in update_data:
        if old_status == ProductionStatus.COMPLETED and item.status != ProductionStatus.COMPLETED:
            from app.api.utils.status_cascade import revert_production_item_completed
            await revert_production_item_completed(db, item, reference=f"Manual Revert (PI#{item.id})")
            await db.commit()
        elif old_status != ProductionStatus.COMPLETED and item.status == ProductionStatus.COMPLETED:
            await on_production_item_completed(db, item, reference=f"Manual Complete (PI#{item.id})")
            await check_and_complete_production_plan(db, item.plan_id)
            await db.commit()
    
    # Reload for full schema
    result = await db.execute(
        select(ProductionPlanItem)
        .options(
            selectinload(ProductionPlanItem.product).selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(ProductionPlanItem.plan).options(
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.stock_production).options(
                    selectinload(StockProduction.product).options(
                        selectinload(Product.standard_processes).selectinload(ProductProcess.process)
                    ),
                    selectinload(StockProduction.partner)
                ),
                selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
            ),
            selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlanItem.work_log_items)
        )
        .where(ProductionPlanItem.id == item_id)
    )
    item = result.scalars().first()
    item.completed_quantity = calculate_completed_quantity(item)
    return item

# --- Work Log Endpoints ---

def _serialize_staff_simple(staff_obj) -> Optional[dict]:
    if not staff_obj:
        return None
    return {
        "id": staff_obj.id,
        "name": staff_obj.name,
        "role": staff_obj.role,
        "main_duty": staff_obj.main_duty,
        "phone": staff_obj.phone,
        "is_active": staff_obj.is_active if staff_obj.is_active is not None else True,
        "user_type": staff_obj.user_type or "USER",
        "login_id": staff_obj.login_id,
        "department": staff_obj.department,
        "email": staff_obj.email,
        "join_date": staff_obj.join_date,
        "menu_permissions": staff_obj.menu_permissions if staff_obj.menu_permissions is not None else [],
        "stamp_image": None,
        "is_sysadmin": staff_obj.is_sysadmin or False,
        "can_access_external": staff_obj.can_access_external or False,
        "can_view_others": staff_obj.can_view_others or False,
        "staff_no": staff_obj.staff_no,
        "is_accounting": staff_obj.is_accounting or False,
        "department_id": staff_obj.department_id,
        "extension": staff_obj.extension,
    }


def _serialize_partner_simple(partner_obj) -> Optional[dict]:
    if not partner_obj:
        return None
    return {
        "id": partner_obj.id,
        "name": partner_obj.name,
        "partner_type": partner_obj.partner_type if partner_obj.partner_type is not None else ["CUSTOMER"],
        "fax": partner_obj.fax,
    }


def _serialize_partner_lite(partner_obj) -> Optional[dict]:
    if not partner_obj:
        return None
    return {
        "id": partner_obj.id,
        "name": partner_obj.name,
        "partner_type": partner_obj.partner_type if partner_obj.partner_type is not None else ["CUSTOMER"],
        "registration_number": partner_obj.registration_number,
        "representative": partner_obj.representative,
        "address": partner_obj.address,
        "phone": partner_obj.phone,
        "fax": partner_obj.fax,
        "email": partner_obj.email,
        "attachment_file": partner_obj.attachment_file,
        "description": partner_obj.description,
        "contacts": [],
    }


def _serialize_product_lite(product_obj) -> Optional[dict]:
    if not product_obj:
        return None
    return {
        "id": product_obj.id,
        "group_id": product_obj.group_id,
        "partner_id": product_obj.partner_id,
        "name": product_obj.name,
        "specification": product_obj.specification,
        "material": product_obj.material,
        "unit": product_obj.unit or "EA",
        "drawing_file": product_obj.drawing_file,
        "note": product_obj.note,
        "item_type": product_obj.item_type,
        "recent_price": product_obj.recent_price if product_obj.recent_price is not None else 0.0,
        "price_currency": product_obj.price_currency or "KRW",
        "standard_processes": [],
        "bom_items": [],
        "price_history": [],
    }


def _serialize_product_simple(product_obj) -> Optional[dict]:
    if not product_obj:
        return None
    return {
        "id": product_obj.id,
        "group_id": product_obj.group_id,
        "partner_id": product_obj.partner_id,
        "name": product_obj.name,
        "specification": product_obj.specification,
        "material": product_obj.material,
        "unit": product_obj.unit or "EA",
        "drawing_file": product_obj.drawing_file,
        "note": product_obj.note,
        "item_type": product_obj.item_type,
        "recent_price": product_obj.recent_price if product_obj.recent_price is not None else 0.0,
        "price_currency": product_obj.price_currency or "KRW",
    }


def _serialize_work_log_detail(log: WorkLog) -> dict:
    serialized_items = []
    for item in (log.items or []):
        pi = item.plan_item
        plan_item_dict = None
        if pi is not None:
            plan = pi.plan
            plan_dict = None
            if plan is not None:
                order_dict = None
                if plan.order is not None:
                    order_dict = {
                        "id": plan.order.id,
                        "order_no": plan.order.order_no,
                        "partner_id": plan.order.partner_id,
                        "order_date": plan.order.order_date,
                        "delivery_date": plan.order.delivery_date,
                        "actual_delivery_date": plan.order.actual_delivery_date,
                        "delivery_method": plan.order.delivery_method,
                        "transaction_date": plan.order.transaction_date,
                        "total_amount": plan.order.total_amount,
                        "note": plan.order.note,
                        "status": plan.order.status,
                        "attachment_file": plan.order.attachment_file,
                        "created_at": plan.order.created_at,
                        "partner": _serialize_partner_simple(plan.order.partner),
                    }
                sp_dict = None
                if plan.stock_production is not None:
                    sp = plan.stock_production
                    sp_dict = {
                        "id": sp.id,
                        "order_id": sp.order_id,
                        "production_no": sp.production_no,
                        "batch_no": sp.batch_no,
                        "product_id": sp.product_id,
                        "partner_id": sp.partner_id,
                        "quantity": sp.quantity,
                        "request_date": sp.request_date,
                        "target_date": sp.target_date,
                        "status": sp.status,
                        "note": sp.note,
                        "created_at": sp.created_at,
                        "product": _serialize_product_simple(sp.product),
                        "partner": _serialize_partner_lite(sp.partner),
                    }
                spo_dict = None
                if plan.stock_production_order is not None:
                    spo = plan.stock_production_order
                    spo_dict = {
                        "id": spo.id,
                        "order_no": spo.order_no,
                        "partner_id": spo.partner_id,
                        "request_date": spo.request_date,
                        "note": spo.note,
                        "created_at": spo.created_at,
                        "partner": _serialize_partner_lite(spo.partner),
                    }
                plan_dict = {
                    "id": plan.id,
                    "plan_date": plan.plan_date,
                    "status": plan.status,
                    "actual_completion_date": plan.actual_completion_date,
                    "attachment_file": plan.attachment_file,
                    "sheet_metadata": plan.sheet_metadata,
                    "order_id": plan.order_id,
                    "stock_production_id": plan.stock_production_id,
                    "stock_production_order_id": plan.stock_production_order_id,
                    "created_at": plan.created_at,
                    "updated_at": plan.updated_at,
                    "order": order_dict,
                    "stock_production": sp_dict,
                    "stock_production_order": spo_dict,
                }
            eq_dict = None
            if pi.equipment is not None:
                eq = pi.equipment
                eq_dict = {
                    "id": eq.id,
                    "name": eq.name,
                    "code": eq.code,
                    "spec": eq.spec,
                    "status": eq.status,
                    "purchase_date": eq.purchase_date,
                    "location": eq.location,
                    "is_active": eq.is_active if eq.is_active is not None else True,
                }
            plan_item_dict = {
                "id": pi.id,
                "plan_id": pi.plan_id,
                "product_id": pi.product_id,
                "process_name": pi.process_name,
                "sequence": pi.sequence,
                "course_type": pi.course_type or "INTERNAL",
                "quantity": pi.quantity if pi.quantity is not None else 1,
                "gross_quantity": pi.gross_quantity if pi.gross_quantity is not None else 0,
                "stock_use_quantity": pi.stock_use_quantity if pi.stock_use_quantity is not None else 0,
                "stock_deducted": bool(pi.stock_deducted),
                "partner_name": pi.partner_name,
                "work_center": pi.work_center,
                "estimated_time": pi.estimated_time,
                "start_date": pi.start_date,
                "end_date": pi.end_date,
                "worker_id": pi.worker_id,
                "equipment_id": pi.equipment_id,
                "note": pi.note,
                "status": pi.status,
                "cost": pi.cost if pi.cost is not None else 0.0,
                "unit_price": pi.unit_price if pi.unit_price is not None else 0.0,
                "attachment_file": pi.attachment_file,
                "product": _serialize_product_lite(pi.product),
                "plan": plan_dict,
                "equipment": eq_dict,
                "worker": _serialize_staff_simple(pi.worker),
                "purchase_items": [],
                "outsourcing_items": [],
                "completed_quantity": getattr(pi, "completed_quantity", 0) or 0,
            }
        wl_ref = {
            "id": log.id,
            "work_date": log.work_date,
            "attachment_file": log.attachment_file,
        }
        serialized_items.append({
            "id": item.id,
            "work_log_id": item.work_log_id,
            "plan_item_id": item.plan_item_id,
            "worker_id": item.worker_id,
            "start_time": item.start_time,
            "end_time": item.end_time,
            "good_quantity": item.good_quantity if item.good_quantity is not None else 0,
            "bad_quantity": item.bad_quantity if item.bad_quantity is not None else 0,
            "unit_price": item.unit_price if item.unit_price is not None else 0.0,
            "note": item.note,
            "attachment_file": item.attachment_file,
            "work_log": wl_ref,
            "worker": _serialize_staff_simple(item.worker),
            "plan_item": plan_item_dict,
        })
    return {
        "id": log.id,
        "work_date": log.work_date,
        "worker_id": log.worker_id,
        "note": log.note,
        "attachment_file": log.attachment_file,
        "created_at": log.created_at,
        "updated_at": log.updated_at,
        "worker": _serialize_staff_simple(log.worker),
        "items": serialized_items,
        "item_count": len(serialized_items),
    }


@router.get("/work-logs", response_model=List[schemas.WorkLog])
async def read_work_logs(
    skip: int = 0,
    limit: int = 1000,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    worker_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    lite: bool = False,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """
    Retrieve work logs.
    """
    stmt = select(WorkLog)
    
    # 일반 사용자의 경우 본인이 작성자(worker_id)인 일지만 조회 가능
    if current_user.user_type != "ADMIN":
        stmt = stmt.where(WorkLog.worker_id == current_user.id)
    elif worker_id:
        stmt = stmt.where(WorkLog.worker_id == worker_id)

    if start_date:
        stmt = stmt.where(WorkLog.work_date >= start_date)
    if end_date:
        stmt = stmt.where(WorkLog.work_date <= end_date)
        
    if major_group_id:
        subquery = select(WorkLogItem.work_log_id).join(ProductionPlanItem).join(Product).join(ProductGroup, Product.group_id == ProductGroup.id)\
                     .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
        stmt = stmt.where(WorkLog.id.in_(subquery))

    if lite:
        result = await db.execute(
            stmt
            .options(
                selectinload(WorkLog.worker),
                noload(WorkLog.items),
            )
            .order_by(WorkLog.work_date.desc(), WorkLog.id.desc())
            .offset(skip).limit(limit)
        )
        logs = result.scalars().all()
        if not logs:
            return []
        log_ids = [l.id for l in logs]
        count_rows = (await db.execute(
            select(WorkLogItem.work_log_id, func.count(WorkLogItem.id))
            .where(WorkLogItem.work_log_id.in_(log_ids))
            .group_by(WorkLogItem.work_log_id)
        )).all()
        item_count_map = {lid: int(cnt or 0) for lid, cnt in count_rows}
        return [
            {
                "id": l.id,
                "work_date": l.work_date,
                "worker_id": l.worker_id,
                "note": l.note,
                "attachment_file": l.attachment_file,
                "created_at": l.created_at,
                "updated_at": l.updated_at,
                "worker": _serialize_staff_simple(l.worker),
                "items": [],
                "item_count": item_count_map.get(l.id, 0),
            }
            for l in logs
        ]

    result = await db.execute(
        stmt
        .options(
            selectinload(WorkLog.worker),
            selectinload(WorkLog.items).options(
                selectinload(WorkLogItem.worker),
                selectinload(WorkLogItem.work_log),
                selectinload(WorkLogItem.plan_item).options(
                    selectinload(ProductionPlanItem.product).options(
                        selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                        selectinload(Product.bom_items).selectinload(BOM.child_product),
                    ),
                    selectinload(ProductionPlanItem.equipment),
                    selectinload(ProductionPlanItem.worker),
                    selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                    selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                    selectinload(ProductionPlanItem.work_log_items),  # 잔량 계산용
                    selectinload(ProductionPlanItem.plan).options(
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).options(
                            selectinload(StockProduction.product),
                            selectinload(StockProduction.partner)
                        ),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
                    )
                )
            )
        )
        .order_by(WorkLog.work_date.desc(), WorkLog.id.desc())
        .offset(skip).limit(limit)
    )
    return result.scalars().all()


@router.get("/work-logs/{log_id}", response_model=schemas.WorkLog)
async def read_work_log_detail(
    log_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """
    Retrieve single work log with its items (lightweight detail load).
    """
    stmt = select(WorkLog).where(WorkLog.id == log_id)
    if current_user.user_type != "ADMIN":
        stmt = stmt.where(WorkLog.worker_id == current_user.id)

    result = await db.execute(
        stmt.options(
            selectinload(WorkLog.worker),
            selectinload(WorkLog.items).options(
                selectinload(WorkLogItem.worker),
                selectinload(WorkLogItem.plan_item).options(
                    selectinload(ProductionPlanItem.product).options(
                        noload(Product.standard_processes),
                        noload(Product.bom_items),
                        noload(Product.price_history),
                    ),
                    selectinload(ProductionPlanItem.equipment),
                    selectinload(ProductionPlanItem.worker),
                    noload(ProductionPlanItem.purchase_items),
                    noload(ProductionPlanItem.outsourcing_items),
                    selectinload(ProductionPlanItem.plan).options(
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner).options(noload(Partner.contacts)),
                        selectinload(ProductionPlan.stock_production).options(
                            selectinload(StockProduction.product).options(
                                noload(Product.standard_processes),
                                noload(Product.bom_items),
                                noload(Product.price_history),
                            ),
                            selectinload(StockProduction.partner).options(noload(Partner.contacts)),
                        ),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner).options(noload(Partner.contacts)),
                    ),
                ),
            ),
        )
    )
    log = result.scalars().first()
    if not log:
        raise HTTPException(status_code=404, detail="작업일지를 찾을 수 없습니다.")
    return _serialize_work_log_detail(log)

@router.post("/work-logs", response_model=schemas.WorkLog)
async def create_work_log(
    log_in: schemas.WorkLogCreate,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Create a new work log.
    """
    import json
    from fastapi import HTTPException
    
    # Check for existing log on the same date for the same worker
    stmt = select(WorkLog).where(
        WorkLog.work_date == log_in.work_date,
        WorkLog.worker_id == log_in.worker_id
    )
    result = await db.execute(stmt)
    existing_log = result.scalars().first()

    if existing_log and log_in.mode == "CREATE":
        raise HTTPException(status_code=409, detail="해당 날짜에 이미 등록된 작업일지가 있습니다.")

    if existing_log and log_in.mode == "REPLACE":
        await db.delete(existing_log)
        await db.flush()
        existing_log = None

    if existing_log and log_in.mode == "MERGE":
        log = existing_log
        if log_in.note:
            log.note = (log.note or "") + "\n" + log_in.note
        # Handle attachments (merge lists)
        if log_in.attachment_file:
            current_files = []
            if log.attachment_file:
                if isinstance(log.attachment_file, str):
                    current_files = json.loads(log.attachment_file)
                else:
                    current_files = log.attachment_file
            
            new_files = log_in.attachment_file
            if isinstance(new_files, str):
                new_files = json.loads(new_files)
                
            combined = current_files + new_files
            log.attachment_file = json.dumps(combined, ensure_ascii=False)
    else:
        attachment_file = log_in.attachment_file
        if attachment_file and isinstance(attachment_file, (list, dict)):
            attachment_file = json.dumps(attachment_file, ensure_ascii=False)

        log = WorkLog(
            work_date=log_in.work_date,
            worker_id=log_in.worker_id,
            note=log_in.note,
            attachment_file=attachment_file
        )
        db.add(log)
        await db.flush()

    for item_in in log_in.items:
        # 내부작업은 plan_item_id=None → plan_item 조회 및 status sync 스킵
        plan_item = None
        if item_in.plan_item_id is not None:
            plan_item = await db.get(ProductionPlanItem, item_in.plan_item_id)
        u_price = item_in.unit_price
        if not u_price and plan_item:
            u_price = (plan_item.cost or 0) / (plan_item.quantity or 1)

        log_item = WorkLogItem(
            work_log_id=log.id,
            plan_item_id=item_in.plan_item_id,
            worker_id=item_in.worker_id,
            start_time=item_in.start_time,
            end_time=item_in.end_time,
            good_quantity=item_in.good_quantity,
            bad_quantity=item_in.bad_quantity,
            unit_price=u_price,
            note=item_in.note,
            attachment_file=item_in.attachment_file
        )
        db.add(log_item)
        await db.flush()
        if item_in.plan_item_id is not None:
            await sync_plan_item_status(db, item_in.plan_item_id)
        
        # [NOTE] Stock movement is handled by sync_plan_item_status → on_production_item_completed
        # when the last process reaches completion. Do NOT add per-item stock movement here
        # as it would multiply by process count.

    await db.commit()
    await db.refresh(log)

    result = await db.execute(
        select(WorkLog)
        .options(
            selectinload(WorkLog.worker),
            selectinload(WorkLog.items).options(
                selectinload(WorkLogItem.worker),
                selectinload(WorkLogItem.work_log),
                selectinload(WorkLogItem.plan_item).options(
                    selectinload(ProductionPlanItem.product).options(
                        selectinload(Product.partner),
                        selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                        selectinload(Product.bom_items).selectinload(BOM.child_product),
                    ),
                    selectinload(ProductionPlanItem.equipment),
                    selectinload(ProductionPlanItem.worker),
                    selectinload(ProductionPlanItem.purchase_items),
                    selectinload(ProductionPlanItem.outsourcing_items),
                    selectinload(ProductionPlanItem.plan).options(
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).options(
                            selectinload(StockProduction.product),
                            selectinload(StockProduction.partner),
                        ),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
                    ),
                )
            )
        )
        .where(WorkLog.id == log.id)
    )
    work_log_result = result.unique().scalars().first()

    # SSE 브로드캐스트: 작업일지 등록 완료 후 리터시 전송
    if sse_broadcaster:
        import json as _json
        await sse_broadcaster.broadcast(
            "production_updated",
            _json.dumps({"type": "work_log_created", "log_id": log.id})
        )

    return work_log_result

@router.put("/work-logs/{log_id}", response_model=schemas.WorkLog)
async def update_work_log(
    log_id: int,
    log_in: schemas.WorkLogUpdate,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Update a work log.
    """
    result = await db.execute(
        select(WorkLog).options(selectinload(WorkLog.items)).where(WorkLog.id == log_id)
    )
    log = result.scalars().first()
    if not log:
        raise HTTPException(status_code=404, detail="Work Log not found")

    if log_in.work_date is not None:
        log.work_date = log_in.work_date
    if log_in.worker_id is not None:
        log.worker_id = log_in.worker_id
    if log_in.note is not None:
        log.note = log_in.note
    if log_in.attachment_file is not None:
        import json
        if isinstance(log_in.attachment_file, (list, dict)):
            log.attachment_file = json.dumps(log_in.attachment_file, ensure_ascii=False)
        else:
            log.attachment_file = log_in.attachment_file

    # --- [NEW] Item Synchronization Logic ---
    if log_in.items is not None:
        current_items_map = {item.id: item for item in log.items}
        incoming_items = log_in.items
        
        # 1. Track affected plan_items for status sync
        affected_plan_item_ids = {item.plan_item_id for item in log.items}
        for item_in in incoming_items:
            affected_plan_item_ids.add(item_in.plan_item_id)

        # 2. Synchronize Items
        # Clear and Re-create for simplicity and consistency with Frontend's "full list" approach
        for item in log.items:
            await db.delete(item)
        
        await db.flush() # Ensure deletions are processed
        
        for item_in in incoming_items:
            new_item = WorkLogItem(
                work_log_id=log.id,
                plan_item_id=item_in.plan_item_id,
                worker_id=item_in.worker_id,
                start_time=item_in.start_time,
                end_time=item_in.end_time,
                good_quantity=item_in.good_quantity,
                bad_quantity=item_in.bad_quantity,
                unit_price=item_in.unit_price,
                note=item_in.note,
                attachment_file=item_in.attachment_file
            )
            db.add(new_item)
        
        await db.flush()

        # 3. Post-Sync: Update Plan Item Statuses
        for p_id in affected_plan_item_ids:
            if p_id:
                await sync_plan_item_status(db, p_id)
    await db.commit()

    result = await db.execute(
        select(WorkLog)
        .options(
            selectinload(WorkLog.worker),
            selectinload(WorkLog.items).options(
                selectinload(WorkLogItem.worker),
                selectinload(WorkLogItem.work_log),
                selectinload(WorkLogItem.plan_item).options(
                    selectinload(ProductionPlanItem.product).options(
                        selectinload(Product.partner),
                        selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                        selectinload(Product.bom_items).selectinload(BOM.child_product),
                    ),
                    selectinload(ProductionPlanItem.equipment),
                    selectinload(ProductionPlanItem.worker),
                    selectinload(ProductionPlanItem.purchase_items),
                    selectinload(ProductionPlanItem.outsourcing_items),
                    selectinload(ProductionPlanItem.plan).options(
                        selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                        selectinload(ProductionPlan.stock_production).options(
                            selectinload(StockProduction.product),
                            selectinload(StockProduction.partner),
                        ),
                        selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
                    ),
                )
            )
        )
        .where(WorkLog.id == log.id)
    )
    return result.unique().scalars().first()

@router.delete("/work-logs/{log_id}")
async def delete_work_log(
    log_id: int,
    db: AsyncSession = Depends(deps.get_db),
) -> Any:
    """
    Delete a work log.
    """
    result = await db.execute(select(WorkLog).where(WorkLog.id == log_id))
    log = result.scalars().first()
    if not log:
        raise HTTPException(status_code=404, detail="Work Log not found")

    # Store item IDs to sync status after deletion
    plan_item_ids = [item.plan_item_id for item in log.items if item.plan_item_id]

    # --- Stock Reversal Hook Removed ---
    # 재고는 개별 실적 수량이 아닌 sync_plan_item_status에서의 상태 변경(COMPLETED -> IN_PROGRESS)에 의해
    # revert_production_item_completed() 가 일괄 처리하도록 변경됨. (데이터 정합성 보장)

    await db.delete(log)
    await db.commit()
    
    # Sync status for all affected items
    for pid in plan_item_ids:
        await sync_plan_item_status(db, pid)
    await db.commit()

    return {"message": "Work Log deleted successfully"}

# --- Performance Management Endpoints ---

@router.get("/performance/workers")
async def get_worker_performance(
    start_date: Union[date, None] = None,
    end_date: Union[date, None] = None,
    worker_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """
    Get aggregated performance by worker with optional date and worker filtering.
    """
    from sqlalchemy import func, distinct, case, outerjoin

    # Cost with fallback: if WorkLogItem.unit_price > 0 사용, 생산실적은 계획 비용 fallback
    # 내부작업(plan_item_id=NULL)은 unit_price × good_quantity
    calc_unit_price = case(
        (WorkLogItem.unit_price > 0, WorkLogItem.unit_price),
        (ProductionPlanItem.quantity > 0, ProductionPlanItem.cost / ProductionPlanItem.quantity),
        else_=0
    )

    stmt = (
        select(
            Staff.id.label("worker_id"),
            Staff.name.label("worker_name"),
            func.sum(WorkLogItem.good_quantity * calc_unit_price).label("total_cost"),
            func.count(distinct(WorkLog.work_date)).label("log_days")
        )
        .join(WorkLogItem, Staff.id == WorkLogItem.worker_id)
        .join(WorkLog, WorkLogItem.work_log_id == WorkLog.id)
        .outerjoin(ProductionPlanItem, WorkLogItem.plan_item_id == ProductionPlanItem.id)  # 내부작업 포함
        .group_by(Staff.id, Staff.name)
    )

    if start_date:
        stmt = stmt.where(WorkLog.work_date >= start_date)
    if end_date:
        stmt = stmt.where(WorkLog.work_date <= end_date)
    if worker_id:
        stmt = stmt.where(Staff.id == worker_id)

    if major_group_id:
        from app.models.product import ProductGroup
        from sqlalchemy import or_
        stmt = stmt.join(ProductGroup, Product.group_id == ProductGroup.id)\
                   .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))

    # 일반 사용자의 경우 본인 데이터만 조회
    if current_user.user_type != "ADMIN":
        stmt = stmt.where(Staff.id == current_user.id)

    result = await db.execute(stmt)
    return [dict(row._mapping) for row in result.all()]

@router.get("/performance/details", response_model=List[schemas.WorkLogItem])
async def get_performance_details(
    worker_id: Optional[int] = None,
    start_date: Union[date, None] = None,
    end_date: Union[date, None] = None,
    lite: bool = False,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """
    Get detailed work log items with optional worker and date filtering.
    """
    if lite:
        plan_item_load = selectinload(WorkLogItem.plan_item).options(
            selectinload(ProductionPlanItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
            selectinload(ProductionPlanItem.plan).options(
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner).options(noload(Partner.contacts)),
                selectinload(ProductionPlan.stock_production).options(
                    selectinload(StockProduction.product).options(
                        noload(Product.standard_processes),
                        noload(Product.bom_items),
                        noload(Product.price_history),
                    ),
                    selectinload(StockProduction.partner).options(noload(Partner.contacts)),
                ),
                selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner).options(noload(Partner.contacts))
            ),
        )
    else:
        plan_item_load = selectinload(WorkLogItem.plan_item).options(
            selectinload(ProductionPlanItem.product).options(
                selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                selectinload(Product.bom_items).selectinload(BOM.child_product),
            ),
            selectinload(ProductionPlanItem.equipment),
            selectinload(ProductionPlanItem.worker),
            selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
            selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
            selectinload(ProductionPlanItem.plan).options(
                selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                selectinload(ProductionPlan.stock_production).options(
                    selectinload(StockProduction.product),
                    selectinload(StockProduction.partner),
                ),
                selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
            )
        )

    stmt = (
        select(WorkLogItem)
        .join(WorkLog, WorkLogItem.work_log_id == WorkLog.id)
        .options(
            selectinload(WorkLogItem.work_log),
            selectinload(WorkLogItem.worker),
            plan_item_load,
        )
    )
    
    if worker_id:
        stmt = stmt.where(WorkLogItem.worker_id == worker_id)
    if start_date:
        stmt = stmt.where(WorkLog.work_date >= start_date)
    if end_date:
        stmt = stmt.where(WorkLog.work_date <= end_date)
        
    # 일반 사용자의 경우 본인 데이터만 조회
    if current_user.user_type != "ADMIN":
        stmt = stmt.where(WorkLogItem.worker_id == current_user.id)
        
    result = await db.execute(stmt.order_by(WorkLog.work_date.desc(), WorkLogItem.id.desc()))
    rows = result.scalars().all()
    if lite:
        return [
            {
                "id": wl.id,
                "work_log_id": wl.work_log_id,
                "plan_item_id": wl.plan_item_id,
                "worker_id": wl.worker_id,
                "start_time": wl.start_time,
                "end_time": wl.end_time,
                "good_quantity": wl.good_quantity or 0,
                "bad_quantity": wl.bad_quantity or 0,
                "unit_price": wl.unit_price or 0.0,
                "note": wl.note,
                "attachment_file": wl.attachment_file,
                "work_log": {
                    "id": wl.work_log.id,
                    "work_date": wl.work_log.work_date,
                    "attachment_file": wl.work_log.attachment_file,
                } if wl.work_log else None,
                "worker": _serialize_staff_lite(wl.worker),
                "plan_item": _serialize_plan_item_lite(wl.plan_item, completed_qty=0, include_plan=True) if wl.plan_item else None,
            }
            for wl in rows
        ]
    return rows

@router.get("/performance/workers/{worker_id}/details", response_model=List[schemas.WorkLogItem])
async def get_worker_performance_details(
    worker_id: int,
    start_date: Union[date, None] = None,
    end_date: Union[date, None] = None,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """
    Get detailed work log items for a specific worker with optional date filtering.
    ADMIN: any worker_id / USER: only own data
    """
    # 일반 사용자는 본인 데이터만 조회 가능
    if current_user.user_type != "ADMIN" and worker_id != current_user.id:
        raise HTTPException(status_code=403, detail="타인의 실적을 조회할 권한이 없습니다.")

    stmt = (
        select(WorkLogItem)
        .join(WorkLog, WorkLogItem.work_log_id == WorkLog.id)
        .options(
            selectinload(WorkLogItem.work_log),
            selectinload(WorkLogItem.worker),
            selectinload(WorkLogItem.plan_item).options(
                selectinload(ProductionPlanItem.product).options(
                    selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                    selectinload(Product.bom_items).selectinload(BOM.child_product),
                ),
                selectinload(ProductionPlanItem.equipment),
                selectinload(ProductionPlanItem.worker),
                selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                selectinload(ProductionPlanItem.plan).options(
                    selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
                    selectinload(ProductionPlan.stock_production).options(
                        selectinload(StockProduction.product),
                        selectinload(StockProduction.partner),
                    ),
                    selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner)
                )
            )
        )
        .where(WorkLogItem.worker_id == worker_id)
    )
    
    if start_date:
        stmt = stmt.where(WorkLog.work_date >= start_date)
    if end_date:
        stmt = stmt.where(WorkLog.work_date <= end_date)
        
    result = await db.execute(stmt.order_by(WorkLog.work_date.desc(), WorkLogItem.id.desc()))
    rows = result.scalars().all()
    if lite:
        return [
            {
                "id": wl.id,
                "work_log_id": wl.work_log_id,
                "plan_item_id": wl.plan_item_id,
                "worker_id": wl.worker_id,
                "start_time": wl.start_time,
                "end_time": wl.end_time,
                "good_quantity": wl.good_quantity or 0,
                "bad_quantity": wl.bad_quantity or 0,
                "unit_price": wl.unit_price or 0.0,
                "note": wl.note,
                "attachment_file": wl.attachment_file,
                "work_log": {
                    "id": wl.work_log.id,
                    "work_date": wl.work_log.work_date,
                    "attachment_file": wl.work_log.attachment_file,
                } if wl.work_log else None,
                "worker": _serialize_staff_lite(wl.worker),
                "plan_item": _serialize_plan_item_lite(wl.plan_item, completed_qty=0, include_plan=True) if wl.plan_item else None,
            }
            for wl in rows
        ]
    return rows

@router.patch("/work-log-items/{item_id}")
async def update_work_log_item(
    item_id: int,
    item_in: schemas.WorkLogItemPatch,  # 모든 필드 선택적 - plan_item_id 불필요
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """
    Update a single work log item (price, quantity, worker, etc).
    """
    result = await db.execute(
        select(WorkLogItem)
        .options(selectinload(WorkLogItem.work_log))
        .where(WorkLogItem.id == item_id)
    )
    item = result.scalars().first()
    if not item:
        raise HTTPException(status_code=404, detail="Work Log Item not found")

    if current_user.user_type != "ADMIN" and item.worker_id != current_user.id:
        raise HTTPException(status_code=403, detail="수정 권한이 없습니다.")

    update_data = item_in.model_dump(exclude_unset=True)

    # Identify if quantity or price changed to sync plan item status/cost
    qty_changed = (
        ("good_quantity" in update_data and update_data["good_quantity"] != item.good_quantity)
        or ("bad_quantity" in update_data and update_data["bad_quantity"] != item.bad_quantity)
    )

    old_good_qty = item.good_quantity

    for field, value in update_data.items():
        setattr(item, field, value)

    await db.commit()
    await db.refresh(item)

    # plan_item_id가 있는 생산실적만 재고/상태 연동 (sync_plan_item_status에서 완료/롤백 전이 시 재고 처리 일원화)
    if qty_changed and item.plan_item_id is not None:
        await sync_plan_item_status(db, item.plan_item_id)
        await db.commit()

    # 단순 성공 응답 반환 (response_model 직렬화 오류 방지)
    return {
        "ok": True,
        "id": item.id,
        "good_quantity": item.good_quantity,
        "bad_quantity": item.bad_quantity,
        "unit_price": item.unit_price,
        "note": item.note,
    }


# ─── 내부작업 실적 빠른 등록 ────────────────────────────────────────────────

class InternalWorkLogCreate(BaseModel):
    work_date: date
    content: str
    good_quantity: int = 1          # 수량 (기본값 1)
    worker_id: Optional[int] = None  # None이면 현재 로그인 사용자


@router.post("/internal-work-log-items")
async def create_internal_work_log_item(
    data: InternalWorkLogCreate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """
    내부작업 실적 등록 (생산계획 없이 날짜+내용+수량 입력).
    해당 날짜의 WorkLog가 없으면 자동 생성하고, plan_item_id=None WorkLogItem을 추가한다.
    ADMIN은 worker_id를 직접 지정할 수 있다.
    """
    content = (data.content or "").strip()
    if not content:
        raise HTTPException(status_code=400, detail="작업내용을 입력해주세요.")

    worker_id = data.worker_id if (data.worker_id and current_user.user_type == "ADMIN") else current_user.id

    staff_check = (await db.execute(select(Staff.id).where(Staff.id == worker_id))).scalar_one_or_none()
    if staff_check is None:
        raise HTTPException(
            status_code=400,
            detail="유효한 작업자 계정이 아닙니다. 실제 작업자를 선택한 후 다시 등록해주세요.",
        )

    # 해당 날짜 + 작업자의 WorkLog 조회 또는 생성
    result = await db.execute(
        select(WorkLog)
        .where(WorkLog.work_date == data.work_date)
        .where(WorkLog.worker_id == worker_id)
    )
    work_log = result.scalars().first()

    if not work_log:
        work_log = WorkLog(work_date=data.work_date, worker_id=worker_id)
        db.add(work_log)
        await db.flush()  # ID 확보

    # WorkLogItem 생성 (plan_item_id=None, 내부작업)
    item = WorkLogItem(
        work_log_id=work_log.id,
        plan_item_id=None,
        worker_id=worker_id,
        good_quantity=max(1, data.good_quantity),
        bad_quantity=0,
        unit_price=0.0,
        note=content,
    )
    db.add(item)
    await db.commit()
    await db.refresh(item)

    return {"ok": True, "id": item.id, "work_log_id": work_log.id}


@router.delete("/work-log-items/{item_id}")
async def delete_work_log_item(
    item_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """
    WorkLogItem 단건 삭제.
    본인 항목 또는 ADMIN만 삭제 가능. 삭제 후 WorkLog에 items가 없으면 WorkLog도 삭제.
    """
    result = await db.execute(
        select(WorkLogItem)
        .options(selectinload(WorkLogItem.work_log))
        .where(WorkLogItem.id == item_id)
    )
    item = result.scalars().first()
    if not item:
        raise HTTPException(status_code=404, detail="Work Log Item not found")

    # 권한 체크: 본인 또는 ADMIN
    if current_user.user_type != "ADMIN" and item.worker_id != current_user.id:
        raise HTTPException(status_code=403, detail="삭제 권한이 없습니다.")

    work_log_id = item.work_log_id
    plan_item_id = item.plan_item_id

    await db.delete(item)
    await db.commit()

    # 생산실적이었으면 plan_item 상태 동기화
    if plan_item_id is not None:
        await sync_plan_item_status(db, plan_item_id)
        await db.commit()

    # WorkLog에 남은 items가 없으면 WorkLog도 삭제 (빈 일지 정리)
    remaining = await db.execute(
        select(func.count(WorkLogItem.id)).where(WorkLogItem.work_log_id == work_log_id)
    )
    if remaining.scalar() == 0:
        log_obj = await db.get(WorkLog, work_log_id)
        if log_obj:
            await db.delete(log_obj)
            await db.commit()

    return {"ok": True, "id": item_id}


# ──────────────────────────────────────────────────────────────────────────────
# 작업지시 탭 API — 현재 로그인 작업자에게 배정된 미완료 사내 공정 목록
# ──────────────────────────────────────────────────────────────────────────────

@router.get("/my-work-orders/count")
async def get_my_work_orders_count(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """현재 로그인한 작업자의 미완료 작업지시 건수만 경량 조회합니다."""
    stmt = select(func.count(ProductionPlanItem.id)).where(
        ProductionPlanItem.worker_id == current_user.id,
        ProductionPlanItem.course_type == "INTERNAL",
        ProductionPlanItem.status.notin_([
            ProductionStatus.COMPLETED,
            ProductionStatus.CANCELED,
        ]),
    )
    count = (await db.execute(stmt)).scalar() or 0
    return {"count": int(count)}


@router.get("/my-work-orders")
async def get_my_work_orders(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """
    현재 로그인한 작업자에게 배정된 미완료 사내 생산 공정 목록을 반환합니다.
    - course_type = INTERNAL
    - worker_id = current_user.id
    - status NOT IN (COMPLETED, CANCELED)
    각 항목에 첨부파일(생산계획 + 표준공정)을 포함합니다.
    """
    result = await db.execute(
        select(ProductionPlanItem)
        .options(
            selectinload(ProductionPlanItem.product).options(
                selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            ),
            selectinload(ProductionPlanItem.plan).options(
                selectinload(ProductionPlan.order).options(
                    selectinload(SalesOrder.partner),
                ),
                selectinload(ProductionPlan.stock_production).options(
                    selectinload(StockProduction.partner),
                ),
            ),
        )
        .where(
            ProductionPlanItem.worker_id == current_user.id,
            ProductionPlanItem.course_type == "INTERNAL",
            ProductionPlanItem.status.notin_([
                ProductionStatus.COMPLETED,
                ProductionStatus.CANCELED,
            ]),
        )
        .order_by(
            ProductionPlanItem.end_date.asc().nulls_last(),
            ProductionPlanItem.start_date.asc().nulls_last(),
            ProductionPlanItem.sequence.asc(),
        )
    )
    items = result.scalars().all()

    output = []
    for item in items:
        plan = item.plan
        order = plan.order if plan else None
        stock = plan.stock_production if plan else None

        # 수주/재고 번호
        if order:
            ref_no = f"[수주] {order.order_no}"
            partner_name = order.partner.name if order.partner else "-"
            delivery_date = order.delivery_date
        elif stock:
            ref_no = f"[재고] {stock.production_no}"
            partner_name = stock.partner.name if stock.partner else "사내 생산"
            delivery_date = None
        else:
            ref_no = "-"
            partner_name = "-"
            delivery_date = None

        # 표준공정 첨부파일 — sequence 매칭 우선, 없으면 공정명 매칭
        std_proc_file = None
        if item.product and item.product.standard_processes:
            # 1) sequence 일치
            matched = next(
                (sp for sp in item.product.standard_processes if sp.sequence == item.sequence),
                None
            )
            # 2) process_name 일치
            if not matched:
                matched = next(
                    (sp for sp in item.product.standard_processes
                     if sp.process and sp.process.name == item.process_name),
                    None
                )
            if matched and matched.attachment_file:
                std_proc_file = matched.attachment_file  # String 경로

        # 생산계획 공정 첨부파일 (JSON) — 공정별 개별 첨부
        plan_item_files = []
        if item.attachment_file:
            if isinstance(item.attachment_file, list):
                plan_item_files = item.attachment_file
            elif isinstance(item.attachment_file, str):
                try:
                    plan_item_files = json.loads(item.attachment_file)
                except Exception:
                    pass

        # 생산관리시트 — 생산계획 헤더 첨부파일 (PDF 등)
        plan_files = []
        if plan and plan.attachment_file:
            if isinstance(plan.attachment_file, list):
                plan_files = plan.attachment_file
            elif isinstance(plan.attachment_file, str):
                try:
                    plan_files = json.loads(plan.attachment_file)
                except Exception:
                    pass

        output.append({
            "id": item.id,
            "plan_id": item.plan_id,
            "process_name": item.process_name,
            "sequence": item.sequence,
            "course_type": item.course_type,
            "quantity": item.quantity,
            "status": item.status,
            "start_date": item.start_date,
            "end_date": item.end_date,
            "work_center": item.work_center,
            "note": item.note,
            # 제품
            "product": {
                "id": item.product.id if item.product else None,
                "name": item.product.name if item.product else "-",
                "specification": item.product.specification if item.product else None,
                "unit": item.product.unit if item.product else "EA",
                "drawing_file": item.product.drawing_file if item.product else None,
            } if item.product else None,
            # 수주/재고 정보
            "ref_no": ref_no,
            "partner_name": partner_name,
            "delivery_date": str(delivery_date) if delivery_date else None,
            "plan_date": str(plan.plan_date) if plan else None,
            # 첨부파일 3가지
            "std_proc_file": std_proc_file,       # 표준공정 도면/자료 (String 경로)
            "plan_item_files": plan_item_files,    # 공정별 첨부파일 (JSON list)
            "plan_files": plan_files,              # 생산관리시트 등 계획 헤더 파일 (JSON list)
        })

    return output
