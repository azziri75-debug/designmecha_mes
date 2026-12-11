from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_, func, desc
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus
from app.core.timezone import now_kst
import logging

logger = logging.getLogger(__name__)


async def complete_production_for_order(db: AsyncSession, order_id: int, reference: str = "Delivery"):
    """
    수주가 납품 완료(DELIVERY_COMPLETED)되었을 때, 연관된 모든 생산 계획을 완료 처리합니다.
    """
    from app.models.sales import SalesOrder
    so = await db.get(SalesOrder, order_id)
    delivery_date = so.actual_delivery_date if so else None

    plans_query = select(ProductionPlan).where(
        ProductionPlan.order_id == order_id,
        ProductionPlan.status != ProductionStatus.COMPLETED
    )
    result = await db.execute(plans_query)
    plans = result.scalars().all()
    
    for plan in plans:
        plan.status = ProductionStatus.COMPLETED
        plan.actual_completion_date = delivery_date or now_kst().date()
        db.add(plan)
        
        # 하위 모든 공정 완료 처리
        ppi_query = select(ProductionPlanItem).where(
            ProductionPlanItem.plan_id == plan.id,
            ProductionPlanItem.status != ProductionStatus.COMPLETED
        )
        ppi_res = await db.execute(ppi_query)
        items = ppi_res.scalars().all()
        
        for item in items:
            await on_production_item_completed(
                db, item, 
                reference=f"{reference} (SO#{order_id})", 
                auto_delivery=True,
                completion_date=delivery_date
            )

        # [FIX] 납품에 의한 일괄 완료 시, in_production_quantity 동기화 (감소 처리)
        net_quantities = {}
        for pi in items:
            pid = pi.product_id
            net_quantities[pid] = max(net_quantities.get(pid, 0), pi.quantity or 0)
            
        from app.models.inventory import Stock
        for pid, qty in net_quantities.items():
            stock_res = await db.execute(select(Stock).where(Stock.product_id == pid))
            stock = stock_res.scalars().first()
            if stock and stock.in_production_quantity >= qty:
                stock.in_production_quantity -= qty

    await db.flush()

async def on_production_item_completed(
    db: AsyncSession, 
    item: ProductionPlanItem, 
    reference: str = None, 
    auto_delivery: bool = False,
    completion_date = None
):
    """
    생산 상세 공정(ProductionPlanItem)이 완료되었을 때 실행되는 로직.
    1. 상태를 COMPLETED로 변경.
    2. 연관된 발주/외주가 있다면 자동 완료 처리 및 재고 변동 기록 (입고+소요 상쇄).
    3. 마지막 공정이고 사내 생산인 경우 완제품 입고 및 BOM 차감.
    4. 납품에 의한 완료(auto_delivery)인 경우 완제품 재고는 입고-출고 상쇄 처리.
    """
    from app.models.purchasing import PurchaseOrder, PurchaseOrderItem, PurchaseStatus, OutsourcingOrder, OutsourcingOrderItem, OutsourcingStatus
    from app.models.inventory import TransactionType
    from app.api.utils.inventory import handle_stock_movement, handle_backflush

    if item.status != ProductionStatus.COMPLETED:
        item.status = ProductionStatus.COMPLETED
        db.add(item)

    # [FIX] 실생산 수량(Net Quantity)이 0 이하인 경우 (재고 전량 대체 시나리오)
    # 부족분이 없어 발주를 낼 필요가 없으므로 자동 발주 생성 로직 등을 건너뜁니다.
    if (item.quantity or 0) <= 0:
        logger.info(f"[CASCADE] Skipping auto-creation/completion for Item {item.id} (Net Quantity is 0)")
        return

    # --- 1. 연관 발주/외주일 경우 자동 완료 처리 및 미발주시 자동 생성 ---
    from app.models.basics import Partner
    from app.core.timezone import now_kst

    # 1-A. 자재 발주 처리 (PURCHASE)
    if "PURCHASE" in (item.course_type or "").upper() or "구매" in (item.course_type or ""):
        po_items_stmt = select(PurchaseOrderItem).where(PurchaseOrderItem.production_plan_item_id == item.id)
        po_items_res = await db.execute(po_items_stmt)
        po_items = po_items_res.scalars().all()
        
        if po_items:
            # 기존 발주서가 있는 경우 완료 처리
            for po_item in po_items:
                po = await db.get(PurchaseOrder, po_item.purchase_order_id)
                if po and po.status != PurchaseStatus.COMPLETED:
                    # [보강] 입고 완료 데이터 세부 기록 (날짜 동기화)
                    po.status = PurchaseStatus.COMPLETED
                    po.purchase_type = "PART"  # Ensure production-related POs are categorized correctly
                    po.actual_delivery_date = completion_date or now_kst().date()
                    # [보강] 발주서 내의 모든 품목에 대해 입고 완료 처리 (UI 리스트 노출용)
                    from sqlalchemy import update
                    item_update_stmt = (
                        update(PurchaseOrderItem)
                        .where(PurchaseOrderItem.purchase_order_id == po.id)
                        .values(received_quantity=PurchaseOrderItem.quantity)
                    )
                    await db.execute(item_update_stmt)
                    
                    # [보강] 상위 수주 연결 및 재고 기록
                    if not po.order_id:
                        plan = await db.get(ProductionPlan, item.plan_id)
                        if plan: po.order_id = plan.order_id
                    
                    await handle_stock_movement(db, po_item.product_id, po_item.quantity, TransactionType.IN, f"Auto-Receipt ({reference or 'Production'})")
                    await handle_stock_movement(db, po_item.product_id, -po_item.quantity, TransactionType.OUT, f"Auto-Consumption ({reference or 'Production'})")
                    db.add(po)
                
                # 소요량/소모품 대기 항목 동기화
                from app.models.purchasing import MaterialRequirement, ConsumablePurchaseWait
                if po_item.material_requirement_id:
                    mr = await db.get(MaterialRequirement, po_item.material_requirement_id)
                    if mr: mr.status = "COMPLETED"; db.add(mr)
                if po_item.consumable_purchase_wait_id:
                    cw = await db.get(ConsumablePurchaseWait, po_item.consumable_purchase_wait_id)
                    if cw: cw.status = "COMPLETED"; db.add(cw)
        else:
            # [Case 2] [NEW] No PO exists yet? Search for orphaned item first (to handle status flip)
            from app.models.purchasing import MaterialRequirement, ConsumablePurchaseWait
            
            existing_item_stmt = select(PurchaseOrderItem).where(PurchaseOrderItem.production_plan_item_id == item.id).limit(1)
            existing_item_res = await db.execute(existing_item_stmt)
            existing_item = existing_item_res.scalar()
            
            if existing_item:
                # If item exists but PO wasn't found in Case 1 (rare but possible), update it
                po = await db.get(PurchaseOrder, existing_item.purchase_order_id)
                if po and po.status != PurchaseStatus.COMPLETED:
                    po.status = PurchaseStatus.COMPLETED
                    po.actual_delivery_date = completion_date or now_kst().date()
                    existing_item.received_quantity = existing_item.quantity
                    db.add(po); db.add(existing_item)
                
                # Ensure requirement is also completed
                mr_stmt = select(MaterialRequirement).where(MaterialRequirement.plan_id == item.plan_id, MaterialRequirement.product_id == item.product_id).limit(1)
                mr_res = await db.execute(mr_stmt)
                mr = mr_res.scalar()
                if mr: mr.status = "COMPLETED"; db.add(mr)
            else:
                # [Case 3] Truly new auto-creation (Waiting for Order -> Completion)
                date_str = now_kst().strftime("%Y%m%d")
                prefix = f"APO-{date_str}-"
                last_stmt = select(PurchaseOrder.order_no).where(PurchaseOrder.order_no.like(f"{prefix}%")).order_by(desc(PurchaseOrder.order_no)).limit(1)
                last_res = await db.execute(last_stmt)
                last_no = last_res.scalar()
                new_seq = (int(last_no.split("-")[-1]) + 1) if last_no else 1
                new_order_no = f"{prefix}{new_seq:03d}"
                
                partner_id = None
                if item.partner_name:
                    p_stmt = select(Partner.id).where(Partner.name == item.partner_name).limit(1)
                    p_res = await db.execute(p_stmt)
                    partner_id = p_res.scalar()
                
                plan = await db.get(ProductionPlan, item.plan_id)
                order_id = plan.order_id if plan else None
                
                # Find matching requirement to link
                mr_stmt = select(MaterialRequirement).where(MaterialRequirement.plan_id == item.plan_id, MaterialRequirement.product_id == item.product_id).limit(1)
                mr_res = await db.execute(mr_stmt)
                mr = mr_res.scalar()
                mr_id = mr.id if mr else None

                print(f"[status_cascade] Auto-creating PO for Waiting Item {item.id}, MR {mr_id}")

                new_po = PurchaseOrder(
                    order_no=new_order_no,
                    partner_id=partner_id,
                    order_id=order_id,
                    order_date=now_kst().date(),
                    actual_delivery_date=completion_date or now_kst().date(),
                    status=PurchaseStatus.COMPLETED,
                    purchase_type="PART",
                    note=f"공정 완료에 의한 자동 생성 ({reference or item.id})"
                )

                db.add(new_po)
                await db.flush()
                
                new_po_item = PurchaseOrderItem(
                    purchase_order_id=new_po.id,
                    product_id=item.product_id,
                    quantity=item.quantity,
                    received_quantity=item.quantity,
                    production_plan_item_id=item.id,
                    material_requirement_id=mr_id
                )
                db.add(new_po_item)
                
                if mr: mr.status = "COMPLETED"; db.add(mr)
                
                await handle_stock_movement(db, item.product_id, item.quantity, TransactionType.IN, f"Auto-Receipt ({new_order_no})")
                await handle_stock_movement(db, item.product_id, -item.quantity, TransactionType.OUT, f"Auto-Consumption ({new_order_no})")
                print(f"[status_cascade] Created PO ID: {new_po.id}")


    # 1-B. 외주 발주 처리 (OUTSOURCING)
    if "OUTSOURCING" in (item.course_type or "").upper() or "외주" in (item.course_type or ""):
        os_items_stmt = select(OutsourcingOrderItem).where(OutsourcingOrderItem.production_plan_item_id == item.id)
        os_items_res = await db.execute(os_items_stmt)
        os_items = os_items_res.scalars().all()
        
        if os_items:
            for os_item in os_items:
                os_order = await db.get(OutsourcingOrder, os_item.outsourcing_order_id)
                if os_order and os_order.status != OutsourcingStatus.COMPLETED:
                    os_order.status = OutsourcingStatus.COMPLETED
                    os_order.actual_delivery_date = completion_date or now_kst().date()
                    
                    # [보강] 외주 발주서 내 모든 품목 상태 완료로 변경
                    from sqlalchemy import update
                    os_item_update_stmt = (
                        update(OutsourcingOrderItem)
                        .where(OutsourcingOrderItem.outsourcing_order_id == os_order.id)
                        .values(
                            status=OutsourcingStatus.COMPLETED,
                            received_quantity=OutsourcingOrderItem.quantity,
                        )
                    )
                    await db.execute(os_item_update_stmt)

                    # [보강] 상위 수주 연결 연동
                    if not os_order.order_id:
                        plan = await db.get(ProductionPlan, item.plan_id)
                        if plan: os_order.order_id = plan.order_id
                        
                    await handle_stock_movement(db, os_item.product_id, os_item.quantity, TransactionType.IN, f"Auto-OS-Receipt ({reference or 'Production'})")
                    await handle_stock_movement(db, os_item.product_id, -os_item.quantity, TransactionType.OUT, f"Auto-OS-Consumption ({reference or 'Production'})")
                    db.add(os_order)
        else:
            # [NEW] 외주 발주서 자동 생성 (중복 체크 포함)
            existing_os_stmt = select(OutsourcingOrderItem).where(OutsourcingOrderItem.production_plan_item_id == item.id).limit(1)
            existing_os_res = await db.execute(existing_os_stmt)
            existing_os_item = existing_os_res.scalar()
            
            if existing_os_item:
                os_order = await db.get(OutsourcingOrder, existing_os_item.outsourcing_order_id)
                if os_order and os_order.status != OutsourcingStatus.COMPLETED:
                    os_order.status = OutsourcingStatus.COMPLETED
                    os_order.actual_delivery_date = completion_date or now_kst().date()
                    db.add(os_order)
            else:
                date_str = now_kst().strftime("%Y%m%d")
                prefix = f"AOS-{date_str}-"
                last_stmt = select(OutsourcingOrder.order_no).where(OutsourcingOrder.order_no.like(f"{prefix}%")).order_by(desc(OutsourcingOrder.order_no)).limit(1)
                last_res = await db.execute(last_stmt)
                last_no = last_res.scalar()
                new_seq = (int(last_no.split("-")[-1]) + 1) if last_no else 1
                new_order_no = f"{prefix}{new_seq:03d}"
                
                partner_id = None
                if item.partner_name:
                    p_stmt = select(Partner.id).where(Partner.name == item.partner_name).limit(1)
                    p_res = await db.execute(p_stmt)
                    partner_id = p_res.scalar()
                    
                plan = await db.get(ProductionPlan, item.plan_id)
                order_id = plan.order_id if plan else None

                print(f"[status_cascade] Auto-creating OO for item {item.id}, Plan {item.plan_id}")

                new_os = OutsourcingOrder(
                    order_no=new_order_no,
                    partner_id=partner_id,
                    order_id=order_id,
                    order_date=now_kst().date(),
                    actual_delivery_date=completion_date or now_kst().date(),
                    status=OutsourcingStatus.COMPLETED,
                    note=f"공정 완료에 의한 자동 생성 ({reference or item.id})"
                )

                db.add(new_os)
                await db.flush()
                
                new_os_item = OutsourcingOrderItem(
                    outsourcing_order_id=new_os.id,
                    product_id=item.product_id,
                    quantity=item.quantity,
                    received_quantity=item.quantity,
                    production_plan_item_id=item.id,
                    status=OutsourcingStatus.COMPLETED
                )
                db.add(new_os_item)
                
                await handle_stock_movement(db, item.product_id, item.quantity, TransactionType.IN, f"Auto-OS-Receipt ({new_order_no})")
                await handle_stock_movement(db, item.product_id, -item.quantity, TransactionType.OUT, f"Auto-OS-Consumption ({new_order_no})")

    # --- 1-C. [NEW] 헤더 상태 업데이트 및 완료일 기록 ---
    # 상세 공정 완료 시 헤더가 모두 완료되었는지 확인
    plan = await db.get(ProductionPlan, item.plan_id)
    if plan:
        # 해당 품목(product_id)의 모든 공정이 완료되었는지 확인하여 재고생산(StockProduction) 상태 동기화
        prod_pending_stmt = select(func.count(ProductionPlanItem.id)).where(
            ProductionPlanItem.plan_id == plan.id,
            ProductionPlanItem.product_id == item.product_id,
            ProductionPlanItem.status != ProductionStatus.COMPLETED
        )
        prod_pending_cnt = (await db.execute(prod_pending_stmt)).scalar() or 0
        if prod_pending_cnt == 0:
            from app.models.inventory import StockProduction, StockProductionStatus
            if plan.stock_production_id:
                sp = await db.get(StockProduction, plan.stock_production_id)
                if sp and sp.product_id == item.product_id and sp.status != StockProductionStatus.COMPLETED:
                    sp.status = StockProductionStatus.COMPLETED
                    db.add(sp)
            if plan.stock_production_order_id:
                sp_stmt = select(StockProduction).where(
                    StockProduction.order_id == plan.stock_production_order_id,
                    StockProduction.product_id == item.product_id
                )
                for sp_item in (await db.execute(sp_stmt)).scalars().all():
                    if sp_item.status != StockProductionStatus.COMPLETED:
                        sp_item.status = StockProductionStatus.COMPLETED
                        db.add(sp_item)

        if plan.status != ProductionStatus.COMPLETED:
            pending_stmt = select(func.count(ProductionPlanItem.id)).where(
                ProductionPlanItem.plan_id == plan.id,
                ProductionPlanItem.status != ProductionStatus.COMPLETED
            )
            p_res = await db.execute(pending_stmt)
            if p_res.scalar() == 0:
                plan.status = ProductionStatus.COMPLETED
                plan.actual_completion_date = completion_date or now_kst().date()
                db.add(plan)

                # 수주 상태도 PRODUCTION_COMPLETED로 동기화 (납품 전인 경우)
                if plan.order_id:
                    from app.models.sales import SalesOrder, OrderStatus
                    so_obj = await db.get(SalesOrder, plan.order_id)
                    if so_obj and so_obj.status not in [OrderStatus.DELIVERY_COMPLETED, OrderStatus.PARTIALLY_DELIVERED, OrderStatus.DELIVERED]:
                        so_obj.status = OrderStatus.PRODUCTION_COMPLETED
                        db.add(so_obj)
                
                # [FIX] 미발주 소요량(MRP) 중 충분한 재고로 인해 발주되지 않은 잉여 데이터들을 함께 완료(COMPLETED) 처리
                from app.models.purchasing import MaterialRequirement
                mr_stmt = select(MaterialRequirement).where(
                    MaterialRequirement.plan_id == plan.id,
                    MaterialRequirement.status != "COMPLETED"
                )
                mr_res = await db.execute(mr_stmt)
                for pending_mr in mr_res.scalars().all():
                    pending_mr.status = "COMPLETED"
                    db.add(pending_mr)

    # --- 2. 해당 품목(product_id)의 마지막 공정일 경우 완제품 입고 및 BOM 차감 적용 (중복 방지 stock_deducted 플래그 활용) ---
    max_seq_stmt = select(func.max(ProductionPlanItem.sequence)).where(
        ProductionPlanItem.plan_id == item.plan_id,
        ProductionPlanItem.product_id == item.product_id
    )
    max_seq_res = await db.execute(max_seq_stmt)
    max_seq = max_seq_res.scalar()
    is_last = (item.sequence == max_seq)

    if is_last and not item.stock_deducted:
        item.stock_deducted = True
        db.add(item)

        # A. 완제품 입고 (+)
        if auto_delivery:
            await handle_stock_movement(db, item.product_id, item.quantity, TransactionType.IN, f"Auto-Production ({reference})")
        else:
            await handle_stock_movement(db, item.product_id, item.quantity, TransactionType.IN, f"Production Done ({reference or item.id})")
        
        # B. 생산중 수량(in_production_quantity) 차감 동기화
        from app.models.inventory import Stock
        stock_res = await db.execute(select(Stock).where(Stock.product_id == item.product_id))
        stock_obj = stock_res.scalars().first()
        if stock_obj:
            stock_obj.in_production_quantity = max(0, (stock_obj.in_production_quantity or 0) - (item.quantity or 0))
            db.add(stock_obj)

        # C. BOM 하위 부품 자동 차감 (-)
        await handle_backflush(db, item.product_id, item.quantity, reference=f"Production #{item.plan_id}")

    await db.flush()


async def revert_production_item_completed(
    db: AsyncSession, 
    item: ProductionPlanItem, 
    reference: str = None,
    skip_bom_revert: bool = False,
):
    """
    생산 완료가 취소되어 다시 IN_PROGRESS나 PLANNED로 돌아갈 때, 
    재고 변동 및 관련 상태를 되돌리는 함수.
    """
    from app.models.purchasing import PurchaseOrderItem, OutsourcingOrderItem
    from app.models.inventory import TransactionType, Stock, StockProduction, StockProductionStatus
    from app.api.utils.inventory import handle_stock_movement

    if (item.quantity or 0) <= 0:
        return

    # 1. 해당 품목(product_id)의 마지막 공정일 경우: 완제품 재고 차감 및 부품 재고 복구
    max_seq_stmt = select(func.max(ProductionPlanItem.sequence)).where(
        ProductionPlanItem.plan_id == item.plan_id,
        ProductionPlanItem.product_id == item.product_id
    )
    max_seq_res = await db.execute(max_seq_stmt)
    max_seq = max_seq_res.scalar()
    is_last = (item.sequence == max_seq)

    if is_last and item.stock_deducted:
        item.stock_deducted = False
        db.add(item)

        # 완제품 회수 (-)
        await handle_stock_movement(db, item.product_id, -item.quantity, TransactionType.ADJUSTMENT, f"Revert Production Done ({reference or item.id})")
        
        # 생산중 수량 복원 (+)
        stock_res = await db.execute(select(Stock).where(Stock.product_id == item.product_id))
        stock_obj = stock_res.scalars().first()
        if stock_obj:
            stock_obj.in_production_quantity = (stock_obj.in_production_quantity or 0) + (item.quantity or 0)
            db.add(stock_obj)

        # BOM 하위 부품 회수 (+) - handle_backflush의 반대 동작 (기본 부품만 일괄 반환)
        if not skip_bom_revert:
            from app.models.product import BOM
            bom_query = select(BOM).where(BOM.parent_product_id == item.product_id)
            bom_items = (await db.execute(bom_query)).scalars().all()
            for b_item in bom_items:
                required_qty = int(b_item.required_quantity * item.quantity)
                await handle_stock_movement(db, b_item.child_product_id, required_qty, TransactionType.IN, f"Revert Backflush ({reference or item.plan_id})")

    # 2. 발주/외주 공정일 경우: 자동차감되었던 소비량 원복, 자동생성(APO/AOS) 삭제 및 완료상태 복원
    from app.models.purchasing import (
        PurchaseOrder, PurchaseStatus, OutsourcingOrder, OutsourcingStatus,
        MaterialRequirement, ConsumablePurchaseWait
    )
    # 자재 발주 (PURCHASE)
    if "PURCHASE" in (item.course_type or "").upper() or "구매" in (item.course_type or ""):
        po_items_stmt = select(PurchaseOrderItem).where(PurchaseOrderItem.production_plan_item_id == item.id)
        for po_item in (await db.execute(po_items_stmt)).scalars().all():
            await handle_stock_movement(db, po_item.product_id, -po_item.quantity, TransactionType.ADJUSTMENT, f"Revert Auto-Receipt ({reference or 'Production'})")
            await handle_stock_movement(db, po_item.product_id, po_item.quantity, TransactionType.IN, f"Revert Auto-Consumption ({reference or 'Production'})")
            po = await db.get(PurchaseOrder, po_item.purchase_order_id)
            if po_item.material_requirement_id:
                mr = await db.get(MaterialRequirement, po_item.material_requirement_id)
                if mr and mr.status == "COMPLETED":
                    mr.status = "PENDING" if (po and (po.order_no or "").startswith("APO-")) else "ORDERED"
                    db.add(mr)
            if po_item.consumable_purchase_wait_id:
                cw = await db.get(ConsumablePurchaseWait, po_item.consumable_purchase_wait_id)
                if cw and cw.status == "COMPLETED":
                    cw.status = "PENDING" if (po and (po.order_no or "").startswith("APO-")) else "ORDERED"
                    db.add(cw)
            if po:
                if (po.order_no or "").startswith("APO-"):
                    po_item.production_plan_item = None
                    po_item.production_plan_item_id = None
                    await db.delete(po_item)
                    await db.flush()
                    rem_cnt = (await db.execute(
                        select(func.count(PurchaseOrderItem.id)).where(PurchaseOrderItem.purchase_order_id == po.id)
                    )).scalar() or 0
                    if rem_cnt == 0:
                        await db.delete(po)
                    item.cost = 0.0
                    db.add(item)
                elif po.status == PurchaseStatus.COMPLETED:
                    po_item.received_quantity = 0
                    po.status = PurchaseStatus.ORDERED if po.partner_id else PurchaseStatus.PENDING
                    po.actual_delivery_date = None
                    db.add(po_item)
                    db.add(po)

    # 외주 발주 (OUTSOURCING)
    if "OUTSOURCING" in (item.course_type or "").upper() or "외주" in (item.course_type or ""):
        os_items_stmt = select(OutsourcingOrderItem).where(OutsourcingOrderItem.production_plan_item_id == item.id)
        for os_item in (await db.execute(os_items_stmt)).scalars().all():
            await handle_stock_movement(db, os_item.product_id, -os_item.quantity, TransactionType.ADJUSTMENT, f"Revert Auto-OS-Receipt ({reference or 'Production'})")
            await handle_stock_movement(db, os_item.product_id, os_item.quantity, TransactionType.IN, f"Revert Auto-OS-Consumption ({reference or 'Production'})")
            os_order = await db.get(OutsourcingOrder, os_item.outsourcing_order_id)
            if os_order:
                if (os_order.order_no or "").startswith("AOS-"):
                    os_item.production_plan_item = None
                    os_item.production_plan_item_id = None
                    await db.delete(os_item)
                    await db.flush()
                    rem_cnt = (await db.execute(
                        select(func.count(OutsourcingOrderItem.id)).where(OutsourcingOrderItem.outsourcing_order_id == os_order.id)
                    )).scalar() or 0
                    if rem_cnt == 0:
                        await db.delete(os_order)
                    item.cost = 0.0
                    db.add(item)
                elif os_order.status == OutsourcingStatus.COMPLETED:
                    os_item.status = OutsourcingStatus.PENDING
                    os_order.status = OutsourcingStatus.ORDERED if os_order.partner_id else OutsourcingStatus.PENDING
                    os_order.actual_delivery_date = None
                    db.add(os_item)
                    db.add(os_order)

    # 3. 헤더 및 재고생산 상태 롤백
    plan = await db.get(ProductionPlan, item.plan_id)
    if plan:
        if plan.stock_production_id:
            sp = await db.get(StockProduction, plan.stock_production_id)
            if sp and sp.product_id == item.product_id and sp.status == StockProductionStatus.COMPLETED:
                sp.status = StockProductionStatus.IN_PROGRESS
                db.add(sp)
        if plan.stock_production_order_id:
            sp_stmt = select(StockProduction).where(
                StockProduction.order_id == plan.stock_production_order_id,
                StockProduction.product_id == item.product_id,
                StockProduction.status == StockProductionStatus.COMPLETED
            )
            for sp_item in (await db.execute(sp_stmt)).scalars().all():
                sp_item.status = StockProductionStatus.IN_PROGRESS
                db.add(sp_item)

    if plan and plan.status == ProductionStatus.COMPLETED:
        plan.status = ProductionStatus.IN_PROGRESS
        plan.actual_completion_date = None
        db.add(plan)
        
        # 수주가 생산완료 상태였다면 부분완료나 대기로 롤백
        from app.models.sales import SalesOrder, OrderStatus, SalesOrderItem
        if plan.order_id:
            order = await db.get(SalesOrder, plan.order_id)
            if order and order.status == OrderStatus.PRODUCTION_COMPLETED:
                from sqlalchemy import func as _func
                delivered_sum_stmt = select(_func.sum(SalesOrderItem.delivered_quantity)).where(
                    SalesOrderItem.order_id == plan.order_id
                )
                delivered_qty = (await db.execute(delivered_sum_stmt)).scalar() or 0
                if delivered_qty > 0:
                    order.status = OrderStatus.PARTIALLY_DELIVERED
                else:
                    order.status = OrderStatus.CONFIRMED
                db.add(order)

    await db.flush()

