from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import delete, or_, func
from sqlalchemy.orm import selectinload, joinedload, noload
from typing import List, Optional, Any
import json

from app.api.deps import get_db
from app.models.product import Product, Process, ProductProcess, ProductGroup, BOM, ProductPriceHistory as ProductPriceHistoryModel
from app.models.sales import Estimate, EstimateItem, SalesOrder, SalesOrderItem
from app.models.purchasing import PurchaseOrder, PurchaseOrderItem, OutsourcingOrder, OutsourcingOrderItem
from app.models.basics import Partner
from app.schemas.product import (
    ProductCreate, ProductResponse, ProcessCreate, ProcessResponse, 
    ProductUpdate, ProcessUpdate, ProductGroupCreate, ProductGroupResponse, 
    ProductGroupUpdate, ProductPriceHistory, ProcessCostHistory, ProcessQuickCreate,
    BOMItemCreate, BOMItemResponse, CloneToTargetsRequest,
    ProductDrawingAppendRequest, ProductStandardProcessSyncRequest
)

router = APIRouter()

# --- Product Group Endpoints ---
@router.post("/groups/", response_model=ProductGroupResponse)
async def create_group(
    group: ProductGroupCreate,
    db: AsyncSession = Depends(get_db)
):
    new_group = ProductGroup(**group.model_dump())
    db.add(new_group)
    await db.commit()
    await db.refresh(new_group)
    return new_group

@router.get("/groups/", response_model=List[ProductGroupResponse])
async def read_groups(
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(ProductGroup))
    groups = result.scalars().all()
    return groups

@router.put("/groups/{group_id}", response_model=ProductGroupResponse)
async def update_group(
    group_id: int,
    group_update: ProductGroupUpdate,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(ProductGroup).where(ProductGroup.id == group_id))
    group = result.scalar_one_or_none()
    if not group:
        raise HTTPException(status_code=404, detail="Group not found")
    
    for key, value in group_update.model_dump(exclude_unset=True).items():
        setattr(group, key, value)
    
    await db.commit()
    await db.refresh(group)
    return group

@router.delete("/groups/{group_id}")
async def delete_group(
    group_id: int,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(ProductGroup).where(ProductGroup.id == group_id))
    group = result.scalar_one_or_none()
    if not group:
        raise HTTPException(status_code=404, detail="Group not found")
    
    try:
        await db.delete(group)
        await db.commit()
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=400, detail="Cannot delete group. It might be in use.")
    
    return {"message": "Group deleted successfully"}

# --- Process Endpoints ---
@router.post("/processes/", response_model=ProcessResponse)
async def create_process(
    process: ProcessCreate,
    db: AsyncSession = Depends(get_db)
):
    # [Fix] Exclude major_group_id as it is not a column in the Process model
    process_data = process.model_dump(exclude={"major_group_id"})
    new_process = Process(**process_data)
    db.add(new_process)
    await db.commit()
    await db.refresh(new_process)
    return new_process

@router.get("/processes/", response_model=List[ProcessResponse])
async def read_processes(
    skip: int = 0,
    limit: int = 2000,  # [Fix] Increased from 100 to 2000 to avoid missing newly added processes
    major_group_id: Optional[int] = None,
    db: AsyncSession = Depends(get_db),
) -> Any:
    """
    Retrieve processes.
    """
    query = select(Process)
    if major_group_id:
        query = query.outerjoin(ProductGroup, Process.group_id == ProductGroup.id).where(
            or_(
                Process.group_id == None,
                ProductGroup.id == major_group_id,
                ProductGroup.parent_id == major_group_id
            )
        )
    query = query.offset(skip).limit(limit)
    result = await db.execute(query)
    processes = result.scalars().all()
    return processes

@router.post("/processes/quick", response_model=ProcessResponse)
async def quick_create_process(
    process_in: ProcessQuickCreate,
    db: AsyncSession = Depends(get_db)
):
    """
    프론트엔드 제품 수정 화면에서 즉시 새 공정을 등록하기 위한 API
    """
    new_process = Process(
        name=process_in.name,
        course_type=process_in.course_type,
        group_id=process_in.group_id,
        # major_group_id는 ProductGroup 테이블에는 별도 필드가 있으나 Process 테이블에는 group_id(소그룹)만 연결되어 있어
        # 필요시 Process 모델을 확인해야 하지만 현재 스키마상 group_id(minor)만 받음.
    )
    db.add(new_process)
    await db.commit()
    await db.refresh(new_process)
    return new_process

# --- Product Endpoints ---
@router.post("/products/", response_model=ProductResponse)
async def create_product(
    product: ProductCreate,
    db: AsyncSession = Depends(get_db)
):
    # 1. Create Product
    product_data = product.model_dump(exclude={"standard_processes"})
    new_product = Product(**product_data)
    db.add(new_product)
    await db.flush() # ID generation

    # 1.1 Record initial Price History if provided
    if product.recent_price and product.recent_price > 0:
        price_rec = ProductPriceHistoryModel(
            product_id=new_product.id,
            price=product.recent_price,
            type="MANUAL",
            note="초기 등록"
        )
        db.add(price_rec)

    # Auto-initialize Stock with 0 quantity
    from app.models.inventory import Stock
    new_stock = Stock(product_id=new_product.id, current_quantity=0, location="기본창고")
    db.add(new_stock)

    # 2. Add Standard Processes (Routing)
    for pp in product.standard_processes:
        new_pp = ProductProcess(
            product_id=new_product.id,
            process_id=pp.process_id,
            sequence=pp.sequence,
            estimated_time=pp.estimated_time,
            notes=pp.notes,
            partner_name=pp.partner_name,
            equipment_name=pp.equipment_name,
            attachment_file=pp.attachment_file,
            course_type=pp.course_type,
            cost=pp.cost
        )
        db.add(new_pp)

    await db.commit()
    # Re-fetch the product with eager loading to avoid MissingGreenlet error on response serialization
    result = await db.execute(
        select(Product)
        .options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product),
            joinedload(Product.partner)
        )
        .where(Product.id == new_product.id)
    )
    created_product = result.scalar_one()
    created_product.partner_name = created_product.partner.name if created_product.partner else None
    return created_product

@router.get("/products/", response_model=List[ProductResponse])
async def read_products(
    skip: int = 0,
    limit: int = 9999,
    item_type: Optional[str] = None,
    partner_id: Optional[int] = None,
    group_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    search: Optional[str] = None,
    exact_partner: bool = False,
    db: AsyncSession = Depends(get_db),
) -> Any:
    """
    Retrieve products.
    """
    query = (
        select(Product)
        .outerjoin(Partner, Product.partner_id == Partner.id)
        .outerjoin(ProductGroup, Product.group_id == ProductGroup.id)
        .options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history)
            ),
            selectinload(Product.partner).options(noload(Partner.contacts))
        )
    )
    
    if major_group_id:
        query = query.where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
    elif group_id:
        query = query.where(Product.group_id == group_id)
    
    if partner_id:
        if exact_partner:
            query = query.where(Product.partner_id == partner_id)
        else:
            # 해당 거래처 제품 + 공용 제품(partner_id 없음) 모두 포함
            query = query.where(
                or_(Product.partner_id == partner_id, Product.partner_id == None)
            )
    
    if item_type:
        # 지원하는 경우 콤마로 구분된 여러 타입을 받을 수 있도록 처리
        if "," in item_type:
            types = [t.strip() for t in item_type.split(",")]
            query = query.where(Product.item_type.in_(types))
        else:
            query = query.where(Product.item_type == item_type)

    if search and search.strip():
        like_q = f"%{search.strip()}%"
        query = query.where(or_(
            Product.name.ilike(like_q),
            Product.specification.ilike(like_q),
            Partner.name.ilike(like_q),
        ))
        
    query = query.order_by(
        func.coalesce(Partner.name, "").asc(),
        func.coalesce(ProductGroup.name, "").asc(),
        Product.name.asc(),
        Product.id.asc(),
    )
    result = await db.execute(query.offset(skip).limit(limit))
    products = result.unique().scalars().all()
    if not products:
        return []

    # Bulk-fetch latest_price to avoid N+1 sequential queries per product
    purchase_types = {"PART", "CONSUMABLE", "RAW_MATERIAL"}
    purchase_product_ids = [p.id for p in products if p.item_type in purchase_types]
    sales_product_ids = [p.id for p in products if p.item_type not in purchase_types]

    po_latest_map = {}
    if purchase_product_ids:
        po_stmt = (
            select(PurchaseOrderItem.product_id, PurchaseOrder.order_date, PurchaseOrderItem.unit_price)
            .join(PurchaseOrder)
            .where(PurchaseOrderItem.product_id.in_(purchase_product_ids))
            .order_by(PurchaseOrder.order_date.desc(), PurchaseOrderItem.id.desc())
        )
        for pid, o_date, u_price in (await db.execute(po_stmt)).all():
            if pid not in po_latest_map:
                po_latest_map[pid] = (str(o_date), u_price or 0.0)

    est_latest_map = {}
    so_latest_map = {}
    if sales_product_ids:
        est_stmt = (
            select(EstimateItem.product_id, Estimate.estimate_date, EstimateItem.unit_price)
            .join(Estimate)
            .where(EstimateItem.product_id.in_(sales_product_ids))
            .order_by(Estimate.estimate_date.desc(), EstimateItem.id.desc())
        )
        for pid, e_date, u_price in (await db.execute(est_stmt)).all():
            if pid not in est_latest_map:
                est_latest_map[pid] = (str(e_date), u_price or 0.0)

        so_stmt = (
            select(SalesOrderItem.product_id, SalesOrder.order_date, SalesOrderItem.unit_price)
            .join(SalesOrder)
            .where(SalesOrderItem.product_id.in_(sales_product_ids))
            .order_by(SalesOrder.order_date.desc(), SalesOrderItem.id.desc())
        )
        for pid, o_date, u_price in (await db.execute(so_stmt)).all():
            if pid not in so_latest_map:
                so_latest_map[pid] = (str(o_date), u_price or 0.0)

    enriched_products = []
    for p in products:
        candidates = []
        if p.item_type in purchase_types:
            if p.id in po_latest_map:
                candidates.append(po_latest_map[p.id])
            if p.price_history:
                m = p.price_history[0]
                m_date = m.date.strftime("%Y-%m-%d") if m.date else "-"
                candidates.append((m_date, m.price or 0.0))
        else:
            if p.id in est_latest_map:
                candidates.append(est_latest_map[p.id])
            if p.id in so_latest_map:
                candidates.append(so_latest_map[p.id])

        if candidates:
            candidates.sort(key=lambda x: x[0], reverse=True)
            p.latest_price = candidates[0][1]
        else:
            p.latest_price = 0.0

        p.partner_name = p.partner.name if p.partner else None
        enriched_products.append(p)
        
    return enriched_products

@router.get("/products/{product_id}", response_model=ProductResponse)
async def read_product(
    product_id: int,
    db: AsyncSession = Depends(get_db)
) -> Any:
    """
    Get a single product by ID.
    """
    result = await db.execute(
        select(Product)
        .options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product),
            joinedload(Product.partner)
        )
        .where(Product.id == product_id)
    )
    product = result.unique().scalar_one_or_none()
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")
    
    # Enrich with latest_price and partner_name
    # [Fix] 품목 유형에 따라 적절한 단가 이력 함수 호출
    if product.item_type in ["PART", "CONSUMABLE", "RAW_MATERIAL"]:
        p_history = await get_product_purchase_history(product.id, db)
    else:
        p_history = await get_product_price_history(product.id, db)
        
    product.latest_price = p_history[0].unit_price if p_history else 0.0
    product.partner_name = product.partner.name if product.partner else None
    
    return product

@router.put("/products/{product_id}", response_model=ProductResponse)
async def update_product(
    product_id: int,
    product_update: ProductUpdate,
    db: AsyncSession = Depends(get_db)
):
    # Ensure checking existing product also loads relationships if needed (though strictly for check only ID is needed)
    # But for update we don't strictly one it here, we reuse scalar_one_or_none
    result = await db.execute(select(Product).where(Product.id == product_id))
    product = result.scalar_one_or_none()
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")
    
    update_data = product_update.model_dump(exclude_unset=True)
    
    # Handle standard_processes update if provided
    if "standard_processes" in update_data:
        processes_data = update_data.pop("standard_processes")
        
        # Clear existing processes
        # Note: This is a full replacement strategy.
        # Efficient for small lists, but for large ones we might need diffing.
        # Given 15-person company scale, replacement is fine.
        # Add new processes
        # First, delete existing ones
        await db.execute(delete(ProductProcess).where(ProductProcess.product_id == product_id))
        
        # Add new processes
        for pp in processes_data:
            new_pp = ProductProcess(
                product_id=product_id,
                process_id=pp['process_id'],
                sequence=pp['sequence'],
                estimated_time=pp.get('estimated_time'),
                notes=pp.get('notes'),
                partner_name=pp.get('partner_name'),
                equipment_name=pp.get('equipment_name'),
                attachment_file=pp.get('attachment_file'),
                course_type=pp.get('course_type'),
                cost=pp.get('cost', 0.0)
            )
            db.add(new_pp)
            
    # Update other fields and check price change
    price_changed = False
    if "recent_price" in update_data:
        new_price = update_data.get("recent_price")
        if new_price != product.recent_price:
            price_changed = True
            
    for key, value in update_data.items():
        setattr(product, key, value)
        
    if price_changed:
        price_rec = ProductPriceHistoryModel(
            product_id=product.id,
            price=product.recent_price,
            type="MANUAL",
            note="수동 수정"
        )
        db.add(price_rec)

    await db.commit()
    await db.refresh(product)
    
    # Re-fetch with eager load to avoid MissingGreenlet
    result = await db.execute(
        select(Product)
        .options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product),
            joinedload(Product.partner)
        )
        .where(Product.id == product_id)
    )
    updated_product = result.unique().scalar_one()
    
    # Recalculate partner_name for response
    if updated_product.partner:
        updated_product.partner_name = updated_product.partner.name
    
    return updated_product

@router.delete("/products/{product_id}")
async def delete_product(
    product_id: int,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(Product).where(Product.id == product_id))
    product = result.scalar_one_or_none()
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")
    
    # Deep Cascade Deletion (Bottom-up)
    from app.models.inventory import Stock, StockTransaction
    from app.models.purchasing import PurchaseOrderItem, ConsumablePurchaseWait, MaterialRequirement, OutsourcingOrderItem
    
    # 1. Get associated Stock IDs
    stock_q = await db.execute(select(Stock.id).where(Stock.product_id == product_id))
    stock_ids = stock_q.scalars().all()
    
    # 2. Delete StockTransactions (Deepest level)
    if stock_ids:
        await db.execute(delete(StockTransaction).where(StockTransaction.stock_id.in_(stock_ids)))
    
    # 3. Delete Stocks
    await db.execute(delete(Stock).where(Stock.product_id == product_id))
    
    # 4. Delete Purchasing related data
    await db.execute(delete(PurchaseOrderItem).where(PurchaseOrderItem.product_id == product_id))
    await db.execute(delete(ConsumablePurchaseWait).where(ConsumablePurchaseWait.product_id == product_id))
    await db.execute(delete(MaterialRequirement).where(MaterialRequirement.product_id == product_id))
    await db.execute(delete(OutsourcingOrderItem).where(OutsourcingOrderItem.product_id == product_id))
    
    # 5. Delete the Product
    await db.delete(product)
    await db.commit()
    return {"message": "Product and all its dependencies deleted successfully"}

# --- Process CRUD Operations ---

@router.put("/processes/{process_id}", response_model=ProcessResponse)
async def update_process(
    process_id: int,
    process_update: ProcessUpdate,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(Process).where(Process.id == process_id))
    process_obj = result.scalar_one_or_none()
    if not process_obj:
        raise HTTPException(status_code=404, detail="Process not found")
        
    for key, value in process_update.model_dump(exclude_unset=True).items():
        setattr(process_obj, key, value)
        
    await db.commit()
    await db.refresh(process_obj)
    return process_obj

@router.delete("/processes/{process_id}")
async def delete_process(
    process_id: int,
    db: AsyncSession = Depends(get_db)
):
    # Check if used in any product
    # verification logic needed
    # For now, let's allow delete and let FK constraints handle it (if set) or check manually
    
    result = await db.execute(select(Process).where(Process.id == process_id))
    process_obj = result.scalar_one_or_none()
    if not process_obj:
        raise HTTPException(status_code=404, detail="Process not found")
    
    try:
        await db.delete(process_obj)
        await db.commit()
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=400, detail=f"Cannot delete process. It might be in use. Error: {str(e)}")
        
    return {"message": "Process deleted successfully"}

# --- History Endpoints ---

@router.get("/{product_id}/purchase-history", response_model=List[ProductPriceHistory])
@router.get("/{product_id}/price-history", response_model=List[ProductPriceHistory])
async def get_product_purchase_history(
    product_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    특정 제품의 과거 구매(발주) 내역 조회
    """
    stmt = select(PurchaseOrderItem, PurchaseOrder, Partner)\
        .select_from(PurchaseOrderItem)\
        .join(PurchaseOrder)\
        .join(Partner, PurchaseOrder.partner_id == Partner.id)\
        .where(PurchaseOrderItem.product_id == product_id)\
        .order_by(PurchaseOrder.order_date.desc())
    
    result = await db.execute(stmt)
    history = []
    for row in result.all():
        item, order, partner = row
        history.append(ProductPriceHistory(
            date=str(order.order_date),
            type="PURCHASE",
            partner_name=partner.name,
            quantity=item.quantity,
            unit_price=item.unit_price,
            total_amount=(item.quantity or 0) * (item.unit_price or 0),
            order_no=order.order_no
        ))
    
    # [NEW] Add Manual History
    try:
        manual_stmt = select(ProductPriceHistoryModel).where(ProductPriceHistoryModel.product_id == product_id).order_by(ProductPriceHistoryModel.date.desc())
        m_res = await db.execute(manual_stmt)
        for m in m_res.scalars().all():
            history.append(ProductPriceHistory(
                date=m.date.strftime("%Y-%m-%d") if m.date else "-",
                type="MANUAL",
                partner_name="-",
                quantity=0,
                unit_price=m.price,
                total_amount=0,
                order_no=m.note or "수동 입력"
            ))
    except Exception as e:
        # If table is missing, just log and continue without manual history
        print(f"⚠️ Warning: Failed to fetch manual price history (table might be missing): {e}")
        await db.rollback()

    history.sort(key=lambda x: x.date, reverse=True)

    return history

@router.get("/{product_id}/sales-history", response_model=List[ProductPriceHistory])
async def get_product_price_history(
    product_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    특정 제품의 과거 견적 및 수주 내역 통합 조회
    """
    history = []

    # 1. Quotations
    q_stmt = select(EstimateItem, Estimate, Partner)\
        .select_from(EstimateItem)\
        .join(Estimate)\
        .join(Partner, Estimate.partner_id == Partner.id)\
        .where(EstimateItem.product_id == product_id)
    q_result = await db.execute(q_stmt)
    for row in q_result.all():
        item, estimate, partner = row
        history.append(ProductPriceHistory(
            date=str(estimate.estimate_date),
            type="QUOTATION",
            partner_name=partner.name,
            quantity=item.quantity,
            unit_price=item.unit_price,
            total_amount=item.quantity * item.unit_price,
            order_no=None
        ))

    # 2. Sales Orders
    s_stmt = select(SalesOrderItem, SalesOrder, Partner)\
        .select_from(SalesOrderItem)\
        .join(SalesOrder)\
        .join(Partner, SalesOrder.partner_id == Partner.id)\
        .where(SalesOrderItem.product_id == product_id)
    s_result = await db.execute(s_stmt)
    for row in s_result.all():
        item, order, partner = row
        history.append(ProductPriceHistory(
            date=str(order.order_date),
            type="ORDER",
            partner_name=partner.name,
            quantity=item.quantity,
            unit_price=item.unit_price,
            total_amount=item.quantity * item.unit_price,
            order_no=order.order_no
        ))

    # Sort by date DESC
    history.sort(key=lambda x: x.date, reverse=True)
    return history

@router.get("/{product_id}/cost-history/{process_id}", response_model=List[ProcessCostHistory])
async def get_process_cost_history(
    product_id: int,
    process_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    특정 제품-공정 조합의 원가 이력 (구매/외주) 조회
    """
    # Check process type
    proc_stmt = select(Process).where(Process.id == process_id)
    proc_res = await db.execute(proc_stmt)
    process = proc_res.scalar_one_or_none()
    if not process:
        raise HTTPException(status_code=404, detail="Process not found")

    history = []
    
    if process.course_type == "PURCHASE":
        # 자재 구매 내역
        stmt = select(PurchaseOrderItem, PurchaseOrder, Partner)\
            .select_from(PurchaseOrderItem)\
            .join(PurchaseOrder)\
            .join(Partner, PurchaseOrder.partner_id == Partner.id)\
            .where(PurchaseOrderItem.product_id == product_id)
        result = await db.execute(stmt)
        for row in result.all():
            item, order, partner = row
            history.append(ProcessCostHistory(
                date=str(order.order_date),
                partner_name=partner.name,
                unit_price=item.unit_price,
                source="PURCHASE"
            ))
    elif process.course_type == "OUTSOURCING":
        # 외주 발주 내역
        stmt = select(OutsourcingOrderItem, OutsourcingOrder, Partner)\
            .select_from(OutsourcingOrderItem)\
            .join(OutsourcingOrder)\
            .join(Partner, OutsourcingOrder.partner_id == Partner.id)\
            .where(OutsourcingOrderItem.product_id == product_id)
        result = await db.execute(stmt)
        for row in result.all():
            item, order, partner = row
            history.append(ProcessCostHistory(
                date=str(order.order_date),
                partner_name=partner.name,
                unit_price=item.unit_price,
                source="OUTSOURCING"
            ))

    # Sort DESC
    history.sort(key=lambda x: x.date, reverse=True)
    return history

@router.get("/{product_id}/latest-cost/{process_id}")
async def get_latest_process_cost(
    product_id: int,
    process_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    가장 최근의 실거래가 조회
    """
    history = await get_process_cost_history(product_id, process_id, db)
    if not history:
        return {"latest_cost": 0}
    return {"latest_cost": history[0].unit_price}


# --- BOM (Bill of Materials) Endpoints ---

@router.get("/products/{product_id}/bom", response_model=List[BOMItemResponse])
async def get_bom(
    product_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    특정 제품의 BOM(하위 부품 목록) 조회
    """
    result = await db.execute(
        select(BOM)
        .options(selectinload(BOM.child_product))
        .where(BOM.parent_product_id == product_id)
    )
    bom_items = result.scalars().all()
    return bom_items


@router.put("/products/{product_id}/bom", response_model=List[BOMItemResponse])
async def update_bom(
    product_id: int,
    items: List[BOMItemCreate],
    db: AsyncSession = Depends(get_db)
):
    """
    특정 제품의 BOM 전체 교체 (저장 버튼)
    """
    try:
        # 기존 BOM 전체 삭제
        await db.execute(delete(BOM).where(BOM.parent_product_id == product_id))

        # 새 BOM 항목 일괄 입력
        new_items = []
        for item in items:
            if item.child_product_id == product_id:
                raise HTTPException(status_code=400, detail="자기 자신을 BOM 하위 품목으로 설정할 수 없습니다.")
            bom_row = BOM(
                parent_product_id=product_id,
                child_product_id=item.child_product_id,
                required_quantity=item.required_quantity,
                substitute_product_id=item.substitute_product_id
            )
            db.add(bom_row)
            new_items.append(bom_row)

        await db.commit()

        # Re-fetch with eager load
        result = await db.execute(
            select(BOM)
            .options(selectinload(BOM.child_product))
            .where(BOM.parent_product_id == product_id)
        )
        return result.scalars().all()

    except HTTPException:
        raise
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=f"BOM 저장 실패: {str(e)}")


@router.delete("/products/{product_id}/bom/{bom_id}")
async def delete_bom_item(
    product_id: int,
    bom_id: int,
    db: AsyncSession = Depends(get_db)
):
    """
    BOM 단일 항목 삭제
    """
    result = await db.execute(
        select(BOM).where(BOM.id == bom_id, BOM.parent_product_id == product_id)
    )
    bom_item = result.scalar_one_or_none()
    if not bom_item:
        raise HTTPException(status_code=404, detail="BOM 항목을 찾을 수 없습니다.")

    try:
        await db.delete(bom_item)
        await db.commit()
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=f"BOM 삭제 실패: {str(e)}")

    return {"message": "BOM item deleted successfully"}

@router.post("/products/{product_id}/clone-to-targets")
async def clone_product_to_targets(
    product_id: int,
    request: CloneToTargetsRequest,
    db: AsyncSession = Depends(get_db)
):
    """
    원본 제품의 공정 및 BOM 정보를 여러 대상 제품에 덮어쓰기
    """
    # 1. Fetch source product
    source_result = await db.execute(
        select(Product)
        .options(selectinload(Product.standard_processes), selectinload(Product.bom_items))
        .where(Product.id == product_id)
    )
    source_product = source_result.scalar_one_or_none()
    if not source_product:
        raise HTTPException(status_code=404, detail="Source product not found")

    if not request.target_product_ids:
        raise HTTPException(status_code=400, detail="No target products specified")

    try:
        # For each target product
        for target_id in request.target_product_ids:
            if target_id == product_id:
                continue # Skip self

            # 2. Delete existing routing processes
            await db.execute(delete(ProductProcess).where(ProductProcess.product_id == target_id))
            
            # 3. Delete existing BOM items
            await db.execute(delete(BOM).where(BOM.parent_product_id == target_id))
            
            # 4. Insert new processes from source
            for pp in source_product.standard_processes:
                new_pp = ProductProcess(
                    product_id=target_id,
                    process_id=pp.process_id,
                    sequence=pp.sequence,
                    estimated_time=pp.estimated_time,
                    notes=pp.notes,
                    partner_name=pp.partner_name,
                    equipment_name=pp.equipment_name,
                    attachment_file=pp.attachment_file,
                    course_type=pp.course_type,
                    cost=pp.cost
                )
                db.add(new_pp)
            
            # 5. Insert new BOM items from source
            for bom in source_product.bom_items:
                if bom.child_product_id == target_id:
                    continue # Prevent self-referencing
                new_bom = BOM(
                    parent_product_id=target_id,
                    child_product_id=bom.child_product_id,
                    required_quantity=bom.required_quantity,
                    substitute_product_id=bom.substitute_product_id
                )
                db.add(new_bom)

        await db.commit()
        return {"message": "Success", "cloned_to": request.target_product_ids}
        
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=f"Clone failed: {str(e)}")


def _parse_drawing_files(raw: Any) -> List[Any]:
    if not raw:
        return []
    parsed = raw
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            parsed = json.loads(stripped)
        except Exception:
            return [{"name": stripped.split("/")[-1], "url": stripped}]
    if isinstance(parsed, list):
        return [f for f in parsed if f]
    if isinstance(parsed, dict):
        return [parsed]
    return []


@router.post("/products/{product_id}/drawings")
async def append_product_drawings(
    product_id: int,
    request: ProductDrawingAppendRequest,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(select(Product).where(Product.id == product_id))
    product = result.scalar_one_or_none()
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")

    existing = _parse_drawing_files(product.drawing_file)
    seen_urls = set()
    for f in existing:
        if isinstance(f, dict) and f.get("url"):
            seen_urls.add(f["url"])
        elif isinstance(f, str):
            seen_urls.add(f)

    merged = list(existing)
    for item in (request.files or []):
        if not item:
            continue
        url = item.get("url") if isinstance(item, dict) else (item if isinstance(item, str) else None)
        if url and url in seen_urls:
            continue
        if url:
            seen_urls.add(url)
        merged.append(item)

    product.drawing_file = json.dumps(merged, ensure_ascii=False) if merged else None
    await db.commit()
    await db.refresh(product)
    return {
        "product_id": product.id,
        "drawing_file": product.drawing_file,
        "files": merged,
    }


@router.post("/products/{product_id}/sync-standard-processes")
async def sync_product_standard_processes(
    product_id: int,
    request: ProductStandardProcessSyncRequest,
    db: AsyncSession = Depends(get_db)
):
    result = await db.execute(
        select(Product)
        .options(selectinload(Product.standard_processes).selectinload(ProductProcess.process))
        .where(Product.id == product_id)
    )
    product = result.unique().scalar_one_or_none()
    if not product:
        raise HTTPException(status_code=404, detail="Product not found")

    attachment_by_key = {}
    attachment_by_name = {}
    for pp in (product.standard_processes or []):
        if pp.attachment_file and pp.process and pp.process.name:
            name_key = pp.process.name.strip().lower()
            ctype = (pp.course_type or pp.process.course_type or "INTERNAL").upper()
            attachment_by_key.setdefault((name_key, ctype), pp.attachment_file)
            attachment_by_name.setdefault(name_key, pp.attachment_file)

    proc_result = await db.execute(select(Process))
    all_processes = proc_result.scalars().all()
    proc_by_key = {}
    proc_by_name = {}
    for p in all_processes:
        if p.name:
            nk = p.name.strip().lower()
            ct = (p.course_type or "INTERNAL").upper()
            proc_by_key.setdefault((nk, ct), p)
            proc_by_name.setdefault(nk, p)

    sorted_items = sorted(request.processes or [], key=lambda x: x.sequence)
    valid_items = [it for it in sorted_items if (it.process_name or "").strip()]

    try:
        resolved_rows = []
        for idx, it in enumerate(valid_items, start=1):
            clean_name = it.process_name.strip()
            nk = clean_name.lower()
            ct = (it.course_type or "INTERNAL").upper()
            proc = proc_by_key.get((nk, ct)) or proc_by_name.get(nk)
            if not proc:
                proc = Process(
                    name=clean_name,
                    course_type=ct,
                    group_id=product.group_id,
                )
                db.add(proc)
                await db.flush()
                proc_by_key[(nk, ct)] = proc
                proc_by_name.setdefault(nk, proc)

            preserved_attach = attachment_by_key.get((nk, ct)) or attachment_by_name.get(nk)
            resolved_rows.append(
                ProductProcess(
                    product_id=product.id,
                    process_id=proc.id,
                    sequence=idx,
                    course_type=ct,
                    partner_name=it.partner_name or None,
                    equipment_name=it.equipment_name or None,
                    estimated_time=it.estimated_time,
                    notes=it.notes,
                    cost=it.cost or 0.0,
                    attachment_file=preserved_attach,
                )
            )

        await db.execute(delete(ProductProcess).where(ProductProcess.product_id == product_id))
        for row in resolved_rows:
            db.add(row)

        await db.commit()
        return {
            "product_id": product.id,
            "synced_count": len(resolved_rows),
        }
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=f"Standard process sync failed: {str(e)}")

