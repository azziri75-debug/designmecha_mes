from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from app.api.api import api_router
from app.core.config import settings
import asyncio

app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json"
)

# ─── SSE 브로드캐스터 ───────────────────────────────────────────────────────────
# 서버에서 변경 이벤트 발생 시 연결된 모든 클라이언트에 push하는 브로드캐스터
class SSEBroadcaster:
    def __init__(self):
        self._queues: list = []

    def subscribe(self) -> asyncio.Queue:
        q = asyncio.Queue(maxsize=20)
        self._queues.append(q)
        return q

    def unsubscribe(self, q: asyncio.Queue):
        try:
            self._queues.remove(q)
        except ValueError:
            pass

    async def broadcast(self, event: str, data: str = "{}"):
        """연결된 모든 SSE 클라이언트에 이벤트 전송"""
        dead = []
        for q in list(self._queues):
            try:
                q.put_nowait(f"event: {event}\ndata: {data}\n\n")
            except asyncio.QueueFull:
                dead.append(q)
        for d in dead:
            self.unsubscribe(d)

# 전역 싱글톤 — approval.py 등 다른 모듈에서 import해서 사용
sse_broadcaster = SSEBroadcaster()

from fastapi.staticfiles import StaticFiles
import os

class CORSStaticFiles(StaticFiles):
    async def __call__(self, scope, receive, send):
        async def cors_send(message):
            if message["type"] == "http.response.start":
                headers = dict(message.get("headers", []))
                headers[b"access-control-allow-origin"] = b"*"
                message["headers"] = list(headers.items())
            await send(message)
        await super().__call__(scope, receive, cors_send)

# Mount static files — use absolute path to avoid CWD issues in deployment
_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # backend/
UPLOAD_DIR = os.path.join(_BASE_DIR, "uploads")
if not os.path.exists(UPLOAD_DIR):
    os.makedirs(UPLOAD_DIR, exist_ok=True)

app.mount("/api/v1/static", CORSStaticFiles(directory=UPLOAD_DIR), name="static")

# Set all CORS enabled origins
if settings.BACKEND_CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[str(origin).strip("/") for origin in settings.BACKEND_CORS_ORIGINS],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Total-Count"],
    )

from fastapi import Request
from fastapi.responses import JSONResponse
import traceback

@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    import traceback
    error_details = traceback.format_exc()
    error_msg = f"Global Exception: {exc}\n{error_details}"
    print(error_msg)
    
    # Log to file
    try:
        with open("backend_global_error.log", "a", encoding="utf-8") as f:
            f.write(error_msg + "\n")
    except:
        pass

    # Force CORS headers to ensure the frontend can read the error
    origin = request.headers.get("origin")
    headers = {
        "Access-Control-Allow-Origin": origin if origin else "*",
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "*",
        "Access-Control-Allow-Headers": "*",
    }
    
    return JSONResponse(
        status_code=500,
        content={
            "message": "Internal Server Error",
            "detail": "요청 처리 중 서버 오류가 발생했습니다. 잠시 후 다시 시도하거나 관리자에게 문의해주세요.",
        },
        headers=headers
    )

@app.get("/api/v1/debug-migrate-enum")
async def debug_migrate_enum():
    from app.api.deps import engine
    db_url = str(engine.url)
    results = []
    try:
        async with engine.connect() as conn:
            conn_raw = await conn.get_raw_connection()
            asyncpg_conn = conn_raw.driver_connection
            for val in ['PARTIAL', 'QUOTATION', 'QUOTATION_COMPLETE']:
                try:
                    await asyncpg_conn.execute(f"ALTER TYPE outsourcingstatus ADD VALUE '{val}';")
                    results.append(f"Successfully added {val}")
                except Exception as inner_e:
                    results.append(f"Error adding {val}: {inner_e}")
    except Exception as e:
        results.append(f"Global connection error: {e}")
    return {"db_url": db_url, "results": results}

app.include_router(api_router, prefix=settings.API_V1_STR)

from app.api.endpoints import quality
app.include_router(quality.router, prefix=f"{settings.API_V1_STR}/quality", tags=["quality"])

from app.api.endpoints import notifications
app.include_router(notifications.router, prefix=f"{settings.API_V1_STR}/notifications", tags=["notifications"])

# ─── SSE 스트림 엔드포인트 ──────────────────────────────────────────────────────
@app.get("/api/v1/events/stream")
async def sse_stream(request: Request):
    """
    실시간 이벤트 스트림 (Server-Sent Events)
    클라이언트가 연결하면 결재/데이터 변경 이벤트를 실시간으로 수신합니다.
    30초마다 keepalive ping을 전송하여 연결을 유지합니다.
    """
    queue = sse_broadcaster.subscribe()

    async def event_generator():
        try:
            # 연결 성공 확인용 최초 이벤트
            yield "event: connected\ndata: {}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    # 이벤트 대기 (30초 타임아웃 → keepalive ping)
                    msg = await asyncio.wait_for(queue.get(), timeout=30)
                    yield msg
                except asyncio.TimeoutError:
                    # 연결 유지용 ping (화면 갱신 없음)
                    yield "event: ping\ndata: {}\n\n"
        finally:
            sse_broadcaster.unsubscribe(queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",   # 시놀로지 NAS Nginx 버퍼링 비활성화 (필수!)
            "Connection": "keep-alive",
        }
    )

@app.get("/")
async def root():
    return {"status": "ok", "message": "MES ERP Backend is running"}

@app.get("/api/v1/force-fix-unit-price")
async def force_fix_unit_price():
    """강제로 production_plan_items 테이블에 unit_price 컬럼을 추가합니다."""
    from app.api.deps import AsyncSessionLocal
    from sqlalchemy import text
    
    results = []
    async with AsyncSessionLocal() as db:
        await db.rollback()
        try:
            # 1. 컬럼 추가 (PostgreSQL)
            await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN IF NOT EXISTS unit_price FLOAT DEFAULT 0.0"))
            await db.commit()
            results.append("✅ 컬럼 추가 성공 (또는 이미 존재함)")
        except Exception as e:
            await db.rollback()
            if "already exists" in str(e).lower():
                results.append("ℹ️ 컬럼이 이미 존재함")
            else:
                results.append(f"❌ 컬럼 추가 실패: {str(e)}")

        try:
            # 2. 데이터 업데이트
            await db.execute(text('''
                UPDATE production_plan_items
                SET unit_price = CASE
                    WHEN quantity IS NOT NULL AND quantity > 0 AND cost IS NOT NULL AND cost > 0
                    THEN ROUND(CAST(cost AS NUMERIC) / quantity, 2)
                    ELSE 0.0
                END
                WHERE unit_price IS NULL OR unit_price = 0.0
            '''))
            await db.commit()
            results.append("✅ 데이터 업데이트 성공")
        except Exception as e:
            await db.rollback()
            results.append(f"❌ 데이터 업데이트 실패: {str(e)}")
            
    return {"message": "unit_price 컬럼 패치 결과", "details": results}

@app.get("/api/v1/force-fix-db")
async def force_fix_db():
    """강제로 사원 테이블의 누락된 모든 컬럼을 추가합니다. (최상위 경로)"""
    from app.api.deps import AsyncSessionLocal, STAFF_COLUMNS
    from sqlalchemy import text
    
    results = []
    async with AsyncSessionLocal() as db:
        # 트랜잭션을 확실히 초기화
        await db.rollback()
        
        for col_name, col_def in STAFF_COLUMNS:
            try:
                await db.execute(text(f"ALTER TABLE staff ADD COLUMN {col_name} {col_def}"))
                await db.commit()
                results.append(f"✅ {col_name}: 성공")
            except Exception as e:
                await db.rollback()
                error_str = str(e).lower()
                if "already exists" in error_str or "이미 존재" in error_str:
                    results.append(f"ℹ️ {col_name}: 이미 존재함")
                else:
                    results.append(f"❌ {col_name}: 오류 ({str(e)})")
                
    return {
        "message": "사원 테이블 강제 마이그레이션 결과 (Top-level)",
        "details": results,
        "hint": "모든 항목이 성공 또는 이미 존재함으로 나오면, 사원 관리 페이지를 새로고침해 보세요."
    }

@app.get("/api/v1/fix-orphaned-mrp")
async def fix_orphaned_mrp():
    """납품/생산 완료 후에도 미발주 리스트에 남아있는 데이터를 강제로 정리합니다."""
    from app.api.deps import AsyncSessionLocal
    from sqlalchemy import select, or_
    from app.models.purchasing import MaterialRequirement
    from app.models.production import ProductionPlan, ProductionStatus
    from app.models.sales import SalesOrder, OrderStatus
    
    count = 0
    async with AsyncSessionLocal() as db:
        # 1. 생산 계획이 완료된 것들
        stmt1 = (
            select(MaterialRequirement)
            .join(ProductionPlan, MaterialRequirement.plan_id == ProductionPlan.id)
            .where(
                MaterialRequirement.status == "PENDING",
                ProductionPlan.status == ProductionStatus.COMPLETED
            )
        )
        
        # 2. 수주 자체가 생산완료/납품완료인 것들
        stmt2 = (
            select(MaterialRequirement)
            .join(SalesOrder, MaterialRequirement.order_id == SalesOrder.id)
            .where(
                MaterialRequirement.status == "PENDING",
                or_(
                    SalesOrder.status == OrderStatus.DELIVERY_COMPLETED,
                    SalesOrder.status == OrderStatus.PRODUCTION_COMPLETED
                )
            )
        )
        
        res1 = await db.execute(stmt1)
        res2 = await db.execute(stmt2)
        
        all_to_fix = {mr.id: mr for mr in list(res1.scalars().all()) + list(res2.scalars().all())}
        
        for mr_id, mr in all_to_fix.items():
            mr.status = "COMPLETED"
            db.add(mr)
            count += 1
            
        if count > 0:
            await db.commit()
            
    return {"message": f"성공적으로 {count}건의 미결 데이터를 종결 처리했습니다."}

@app.on_event("startup")
async def startup_event():
    """Database migrations and initialization tasks on startup"""
    from app.core.scheduler import start_scheduler
    from app.api.deps import AsyncSessionLocal, engine
    from app.models.basics import Staff
    from sqlalchemy.future import select
    from sqlalchemy import text
    import json
    
    # Start APScheduler for Push Notifications
    start_scheduler()
    
    try:
        async with AsyncSessionLocal() as db:
            db_url = str(db.get_bind().url)
            is_sqlite = "sqlite" in db_url
            
            # PostgreSQL인 경우, outsourcingstatus enum 타입의 신규 값 등록 시도
            if not is_sqlite:
                try:
                    async with engine.connect() as raw_conn:
                        conn_raw = await raw_conn.get_raw_connection()
                        asyncpg_conn = conn_raw.driver_connection
                        for val in ['PARTIAL', 'QUOTATION', 'QUOTATION_COMPLETE']:
                            try:
                                await asyncpg_conn.execute(f"ALTER TYPE outsourcingstatus ADD VALUE '{val}';")
                                print(f"[AUTO-MIGRATION] Added ENUM value '{val}' to outsourcingstatus.")
                            except Exception as inner_e:
                                if "already exists" in str(inner_e).lower() or "duplicate" in str(inner_e).lower():
                                    pass
                                else:
                                    print(f"[AUTO-MIGRATION] Error adding ENUM value '{val}': {inner_e}")
                except Exception as pg_e:
                    print(f"[AUTO-MIGRATION] Failed raw PostgreSQL connection block: {pg_e}")

            # 1. Structural Migrations (Before any SQLAlchemy model queries)
            try:
                # Staff: stamp_image, mac_address, ip_address, login_id, department, email, join_date
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(staff)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "stamp_image" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN stamp_image JSON"))
                        print("Startup: Added stamp_image to staff (SQLite)")
                    if "mac_address" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN mac_address VARCHAR"))
                        print("Startup: Added mac_address to staff (SQLite)")
                    if "ip_address" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN ip_address VARCHAR"))
                        print("Startup: Added ip_address to staff (SQLite)")
                    if "login_id" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN login_id VARCHAR"))
                        print("Startup: Added login_id to staff (SQLite)")
                    if "department" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN department VARCHAR"))
                        print("Startup: Added department to staff (SQLite)")
                    if "email" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN email VARCHAR"))
                        print("Startup: Added email to staff (SQLite)")
                    if "join_date" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN join_date DATE"))
                        print("Startup: Added join_date to staff (SQLite)")
                    if "is_sysadmin" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN is_sysadmin BOOLEAN DEFAULT 0"))
                        print("Startup: Added is_sysadmin to staff (SQLite)")
                    if "can_access_external" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN can_access_external BOOLEAN DEFAULT 0"))
                        print("Startup: Added can_access_external to staff (SQLite)")
                    if "can_view_others" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN can_view_others BOOLEAN DEFAULT 0"))
                        print("Startup: Added can_view_others to staff (SQLite)")
                    if "theme_mode" not in cols:
                        await db.execute(text("ALTER TABLE staff ADD COLUMN theme_mode VARCHAR(20)"))
                        print("Startup: Added theme_mode to staff (SQLite)")
                        
                    # PurchaseOrderItem migrations
                    poi_cols = await db.execute(text("PRAGMA table_info('purchase_order_items')"))
                    poi_cols_list = [row[1] for row in poi_cols.fetchall()]
                    if "consumable_purchase_wait_id" not in poi_cols_list:
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN consumable_purchase_wait_id INTEGER"))
                        print("Startup: Added consumable_purchase_wait_id to purchase_order_items (SQLite)")
                    if "manufacturer" not in poi_cols_list:
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN manufacturer VARCHAR"))
                        print("Startup: Added manufacturer to purchase_order_items (SQLite)")

                    # PurchaseOrders, OutsourcingOrders migrations
                    po_cols = await db.execute(text("PRAGMA table_info('purchase_orders')"))
                    po_cols_list = [row[1] for row in po_cols.fetchall()]
                    if "actual_delivery_date" not in po_cols_list:
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN actual_delivery_date DATE"))
                        print("Startup: Added actual_delivery_date to purchase_orders (SQLite)")
                    if "purchase_type" not in po_cols_list:
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN purchase_type VARCHAR DEFAULT 'PART'"))
                        print("Startup: Added purchase_type to purchase_orders (SQLite)")
                    if "is_import" not in po_cols_list:
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN is_import BOOLEAN DEFAULT 0"))
                        print("Startup: Added is_import to purchase_orders (SQLite)")
                        
                    oo_cols = await db.execute(text("PRAGMA table_info('outsourcing_orders')"))
                    oo_cols_list = [row[1] for row in oo_cols.fetchall()]
                    if "actual_delivery_date" not in oo_cols_list:
                        await db.execute(text("ALTER TABLE outsourcing_orders ADD COLUMN actual_delivery_date DATE"))
                        print("Startup: Added actual_delivery_date to outsourcing_orders (SQLite)")

                    # employee_time_records migrations
                    etr_cols = await db.execute(text("PRAGMA table_info('employee_time_records')"))
                    etr_cols_list = [row[1] for row in etr_cols.fetchall()]
                    if "approval_id" not in etr_cols_list:
                        await db.execute(text("ALTER TABLE employee_time_records ADD COLUMN approval_id INTEGER"))
                        print("Startup: Added approval_id to employee_time_records (SQLite)")

                    # Weight-based pricing migrations (SQLite)
                    poi_cols = await db.execute(text("PRAGMA table_info('purchase_order_items')"))
                    poi_cols_list = [row[1] for row in poi_cols.fetchall()]
                    if "pricing_type" not in poi_cols_list:
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN pricing_type VARCHAR DEFAULT 'UNIT'"))
                        print("Startup: Added pricing_type to purchase_order_items (SQLite)")
                    if "total_weight" not in poi_cols_list:
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN total_weight FLOAT"))
                        print("Startup: Added total_weight to purchase_order_items (SQLite)")

                    ooi_cols = await db.execute(text("PRAGMA table_info('outsourcing_order_items')"))
                    ooi_cols_list = [row[1] for row in ooi_cols.fetchall()]
                    if "pricing_type" not in ooi_cols_list:
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN pricing_type VARCHAR DEFAULT 'UNIT'"))
                        print("Startup: Added pricing_type to outsourcing_order_items (SQLite)")
                    if "total_weight" not in ooi_cols_list:
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN total_weight FLOAT"))
                        print("Startup: Added total_weight to outsourcing_order_items (SQLite)")
                    if "received_quantity" not in ooi_cols_list:
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN received_quantity INTEGER DEFAULT 0"))
                        await db.execute(text("UPDATE outsourcing_order_items SET received_quantity = quantity WHERE status = 'COMPLETED' AND (received_quantity IS NULL OR received_quantity = 0)"))
                        print("Startup: Added received_quantity to outsourcing_order_items (SQLite)")

                    # ── estimates 수출견적 컬럼 (SQLite) ──
                    est_cols = await db.execute(text("PRAGMA table_info('estimates')"))
                    est_cols_list = [row[1] for row in est_cols.fetchall()]
                    if "is_export" not in est_cols_list:
                        await db.execute(text("ALTER TABLE estimates ADD COLUMN is_export BOOLEAN DEFAULT 0"))
                        print("Startup: Added is_export to estimates (SQLite)")
                    if "offer_no" not in est_cols_list:
                        await db.execute(text("ALTER TABLE estimates ADD COLUMN offer_no VARCHAR"))
                        print("Startup: Added offer_no to estimates (SQLite)")
                    if "messrs" not in est_cols_list:
                        await db.execute(text("ALTER TABLE estimates ADD COLUMN messrs VARCHAR"))
                        print("Startup: Added messrs to estimates (SQLite)")
                    if "freight" not in est_cols_list:
                        await db.execute(text("ALTER TABLE estimates ADD COLUMN freight FLOAT DEFAULT 0"))
                        print("Startup: Added freight to estimates (SQLite)")
                    if "export_terms" not in est_cols_list:
                        await db.execute(text("ALTER TABLE estimates ADD COLUMN export_terms JSON"))
                        print("Startup: Added export_terms to estimates (SQLite)")

                    # ── estimate_items.currency (SQLite) ──
                    ei_cols = await db.execute(text("PRAGMA table_info('estimate_items')"))
                    ei_cols_list = [row[1] for row in ei_cols.fetchall()]
                    if "currency" not in ei_cols_list:
                        await db.execute(text("ALTER TABLE estimate_items ADD COLUMN currency VARCHAR(3) DEFAULT 'KRW'"))
                        print("Startup: Added currency to estimate_items (SQLite)")

                    # ── production_plans.note (SQLite) ──
                    pp_cols = await db.execute(text("PRAGMA table_info('production_plans')"))
                    pp_cols_list = [row[1] for row in pp_cols.fetchall()]
                    if "note" not in pp_cols_list:
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN note TEXT"))
                        print("Startup: Added note to production_plans (SQLite)")
                else:
                    # stamp_image
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='stamp_image'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN stamp_image JSONB"))
                        print("Startup: Added stamp_image to staff (Postgres)")
                    # mac_address
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='mac_address'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN mac_address VARCHAR"))
                        print("Startup: Added mac_address to staff (Postgres)")
                    # ip_address
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='ip_address'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN ip_address VARCHAR"))
                        print("Startup: Added ip_address to staff (Postgres)")
                    # login_id
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='login_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN login_id VARCHAR"))
                        print("Startup: Added login_id to staff (Postgres)")
                    # department
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='department'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN department VARCHAR"))
                        print("Startup: Added department to staff (Postgres)")
                    # email
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='email'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN email VARCHAR"))
                        print("Startup: Added email to staff (Postgres)")
                    # join_date
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='staff' AND column_name='join_date'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE staff ADD COLUMN join_date DATE"))
                        print("Startup: Added join_date to staff (Postgres)")
                        
                    # PurchaseOrderItem migrations
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_order_items' AND column_name='consumable_purchase_wait_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN consumable_purchase_wait_id INTEGER"))
                        print("Startup: Added consumable_purchase_wait_id to purchase_order_items (Postgres)")

                    # PurchaseOrders, OutsourcingOrders migrations
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_orders' AND column_name='actual_delivery_date'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN actual_delivery_date DATE"))
                        print("Startup: Added actual_delivery_date to purchase_orders (Postgres)")
                    
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_orders' AND column_name='purchase_type'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN purchase_type VARCHAR DEFAULT 'PART'"))
                        print("Startup: Added purchase_type to purchase_orders (Postgres)")
                        
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='outsourcing_orders' AND column_name='actual_delivery_date'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE outsourcing_orders ADD COLUMN actual_delivery_date DATE"))
                        print("Startup: Added actual_delivery_date to outsourcing_orders (Postgres)")

                    # employee_time_records migrations
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='employee_time_records' AND column_name='approval_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE employee_time_records ADD COLUMN approval_id INTEGER"))
                        print("Startup: Added approval_id to employee_time_records (Postgres)")

                    # Weight-based pricing migrations (Postgres)
                    # 1. Enum type
                    try:
                        await db.execute(text("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pricingtype') THEN CREATE TYPE pricingtype AS ENUM ('UNIT', 'WEIGHT'); END IF; END $$;"))
                    except Exception as e:
                        print(f"Startup: PricingType Enum creation failed: {e}")
                    
                    # 2. purchase_order_items columns
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_order_items' AND column_name='pricing_type'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN pricing_type pricingtype DEFAULT 'UNIT'"))
                        print("Startup: Added pricing_type to purchase_order_items (Postgres)")
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_order_items' AND column_name='total_weight'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN total_weight DOUBLE PRECISION"))
                        print("Startup: Added total_weight to purchase_order_items (Postgres)")

                    # 3. outsourcing_order_items columns
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='outsourcing_order_items' AND column_name='pricing_type'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN pricing_type pricingtype DEFAULT 'UNIT'"))
                        print("Startup: Added pricing_type to outsourcing_order_items (Postgres)")
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='outsourcing_order_items' AND column_name='total_weight'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN total_weight DOUBLE PRECISION"))
                        print("Startup: Added total_weight to outsourcing_order_items (Postgres)")
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='outsourcing_order_items' AND column_name='received_quantity'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE outsourcing_order_items ADD COLUMN received_quantity INTEGER DEFAULT 0"))
                        await db.execute(text("UPDATE outsourcing_order_items SET received_quantity = quantity WHERE status = 'COMPLETED' AND (received_quantity IS NULL OR received_quantity = 0)"))
                        print("Startup: Added received_quantity to outsourcing_order_items (Postgres)")

                    # ── estimates 수출견적 컬럼 (Postgres) ──
                    for col, col_def in [
                        ("is_export", "BOOLEAN DEFAULT FALSE"),
                        ("offer_no",  "VARCHAR"),
                        ("messrs",    "VARCHAR"),
                        ("freight",   "DOUBLE PRECISION DEFAULT 0.0"),
                        ("export_terms", "JSONB"),
                    ]:
                        r = await db.execute(text(
                            f"SELECT column_name FROM information_schema.columns "
                            f"WHERE table_name='estimates' AND column_name='{col}'"
                        ))
                        if not r.scalar():
                            await db.execute(text(f"ALTER TABLE estimates ADD COLUMN {col} {col_def}"))
                            print(f"Startup: Added {col} to estimates (Postgres)")

                    # ── estimate_items.currency (Postgres) ──
                    r = await db.execute(text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name='estimate_items' AND column_name='currency'"
                    ))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE estimate_items ADD COLUMN currency VARCHAR(3) DEFAULT 'KRW'"))
                        print("Startup: Added currency to estimate_items (Postgres)")

                    # ── purchase_order_items.manufacturer (Postgres) ──
                    r = await db.execute(text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name='purchase_order_items' AND column_name='manufacturer'"
                    ))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN manufacturer VARCHAR"))
                        print("Startup: Added manufacturer to purchase_order_items (Postgres)")

                    # ── purchase_orders.is_import (Postgres) ──
                    r = await db.execute(text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name='purchase_orders' AND column_name='is_import'"
                    ))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_orders ADD COLUMN is_import BOOLEAN DEFAULT FALSE"))
                        print("Startup: Added is_import to purchase_orders (Postgres)")

                    # 4. stock_productions.batch_no
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='stock_productions' AND column_name='batch_no'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE stock_productions ADD COLUMN batch_no VARCHAR"))
                        await db.execute(text("CREATE INDEX IF NOT EXISTS ix_stock_productions_batch_no ON stock_productions (batch_no)"))
                        await db.execute(text("UPDATE stock_productions SET batch_no = production_no WHERE batch_no IS NULL"))
                        print("Startup: Added batch_no to stock_productions (Postgres)")

                    # 5-A. stock_production_orders 테이블 생성 (헤더)
                    r = await db.execute(text("SELECT to_regclass('public.stock_production_orders')"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE stock_production_orders (
                                id SERIAL PRIMARY KEY,
                                order_no VARCHAR UNIQUE NOT NULL,
                                partner_id INTEGER REFERENCES partners(id),
                                request_date DATE,
                                note TEXT,
                                created_at TIMESTAMP DEFAULT NOW()
                            )
                        """))
                        await db.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_stock_production_orders_order_no ON stock_production_orders (order_no)"))
                        print("Startup: Created stock_production_orders table (Postgres)")

                    # 5-B. stock_productions.order_id FK 컬럼 추가
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='stock_productions' AND column_name='order_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE stock_productions ADD COLUMN order_id INTEGER REFERENCES stock_production_orders(id) ON DELETE CASCADE"))
                        print("Startup: Added order_id to stock_productions (Postgres)")

                    # 5-C. 기존 데이터 마이그레이션: batch_no 기준으로 stock_production_orders 헤더 생성
                    r = await db.execute(text("""
                        SELECT COUNT(*) FROM stock_productions
                        WHERE order_id IS NULL AND batch_no IS NOT NULL
                    """))
                    if r.scalar() > 0:
                        # batch_no 별 대표 정보(파트너, 요청일)를 가져와서 헤더 생성
                        batches = await db.execute(text("""
                            SELECT DISTINCT ON (batch_no) batch_no, partner_id, request_date
                            FROM stock_productions
                            WHERE order_id IS NULL AND batch_no IS NOT NULL
                            ORDER BY batch_no, id ASC
                        """))
                        for row in batches.fetchall():
                            b_no, b_partner, b_date = row
                            # 해당 batch_no로 이미 헤더가 있는지 확인
                            exists_r = await db.execute(text(
                                "SELECT id FROM stock_production_orders WHERE order_no = :order_no"
                            ), {"order_no": b_no})
                            existing_order = exists_r.scalar()
                            if not existing_order:
                                ins_r = await db.execute(text("""
                                    INSERT INTO stock_production_orders (order_no, partner_id, request_date, created_at)
                                    VALUES (:order_no, :partner_id, :request_date, NOW())
                                    RETURNING id
                                """), {"order_no": b_no, "partner_id": b_partner, "request_date": b_date})
                                new_order_id = ins_r.scalar()
                            else:
                                new_order_id = existing_order
                            # 해당 batch의 모든 items를 연결
                            await db.execute(text("""
                                UPDATE stock_productions
                                SET order_id = :order_id
                                WHERE batch_no = :batch_no AND order_id IS NULL
                            """), {"order_id": new_order_id, "batch_no": b_no})
                        await db.commit()
                        print("Startup: Migrated existing stock_productions to stock_production_orders (Postgres)")

                    # 5-D. production_plans.stock_production_order_id 컬럼 추가 및 기존 연결 백필
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plans' AND column_name='stock_production_order_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN stock_production_order_id INTEGER REFERENCES stock_production_orders(id) ON DELETE CASCADE"))
                        # 기존 production_plans 중 stock_production_id가 있고 연결된 stock_productions.order_id가 있으면 업데이트
                        await db.execute(text("""
                            UPDATE production_plans pp
                            SET stock_production_order_id = sp.order_id
                            FROM stock_productions sp
                            WHERE pp.stock_production_id = sp.id AND sp.order_id IS NOT NULL AND pp.stock_production_order_id IS NULL
                        """))
                        await db.commit()
                        print("Startup: Added stock_production_order_id to production_plans (Postgres)")

                    # 5-E. production_plans.note 컬럼 추가 (수주 비고 자동 기입 및 수정용)
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plans' AND column_name='note'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN note TEXT"))
                        await db.commit()
                        print("Startup: Added note to production_plans (Postgres)")


                    # 5. delivery_histories export columns
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='delivery_histories' AND column_name='is_export'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE delivery_histories ADD COLUMN is_export BOOLEAN DEFAULT FALSE"))
                        print("Startup: Added is_export to delivery_histories (Postgres)")
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='delivery_histories' AND column_name='invoice_no'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE delivery_histories ADD COLUMN invoice_no VARCHAR"))
                        print("Startup: Added invoice_no to delivery_histories (Postgres)")

                    # [Hard Cleanup] 유령 근태 데이터 강제 삭제
                    # approval_id가 NULL이거나 연결된 결재 문서가 삭제된 기록을 서버 시작 시 자동으로 정리
                    await db.execute(text("""
                        DELETE FROM employee_time_records 
                        WHERE category IN ('휴가', '연차', '외출', '반차', 'ANNUAL', 'HALF_DAY', 'OUTING', 'EARLY_LEAVE')
                        AND (
                            approval_id IS NULL
                            OR approval_id IN (
                                SELECT id FROM approval_documents WHERE deleted_at IS NOT NULL
                            )
                        )
                    """))
                    print("Startup: Zombie employee_time_records cleaned up (Postgres)")
                    
                    await db.commit()
                
                await db.commit() # Commit migration before using model
            except Exception as e:
                print(f"Startup: Staff migration failed: {e}")
                await db.rollback()
            
            # 2. Migration for sales_orders attachment_file
            try:
                if is_sqlite:
                    table_info = await db.execute(text("PRAGMA table_info(sales_orders)"))
                    columns = [row[1] for row in table_info.fetchall()]
                    if "attachment_file" not in columns:
                        await db.execute(text("ALTER TABLE sales_orders ADD COLUMN attachment_file JSON"))
                        print("Startup: Added attachment_file to sales_orders (SQLite)")
                else:
                    check_sql = text("""
                        SELECT column_name 
                        FROM information_schema.columns 
                        WHERE table_name='sales_orders' AND column_name='attachment_file';
                    """)
                    result = await db.execute(check_sql)
                    if not result.fetchone():
                        await db.execute(text("ALTER TABLE sales_orders ADD COLUMN attachment_file JSONB"))
                        print("Startup: Added attachment_file to sales_orders (Postgres)")
                await db.commit()
            except Exception as e:
                print(f"Startup: Sales orders migration failed: {e}")
                await db.rollback()

            # 5. Clean up existing consumable stock data (requested by user)
            try:
                await db.execute(text("DELETE FROM stocks WHERE product_id IN (SELECT id FROM products WHERE item_type = 'CONSUMABLE')"))
                await db.commit()
                print("Successfully cleaned up existing consumable stocks.")
            except Exception as e:
                print(f"Failed to clean up consumable stocks: {e}")
                await db.rollback()
                
            # 3. Base Table Creation (Safe Sync Fix)
            try:
                # Use run_sync to avoid AsyncEngine/Sync create_all conflict
                async with engine.begin() as conn:
                    await conn.run_sync(Staff.metadata.create_all)
                print("Startup: Base tables verified/created")
            except Exception as e:
                print(f"Startup: Table creation failed: {e}")

            # 4. Tables Expansion (Manual SQL for specific structures)
            new_tables = [
                ("partners", """
                    CREATE TABLE partners (
                        id SERIAL PRIMARY KEY,
                        name VARCHAR NOT NULL,
                        partner_type JSONB,
                        registration_number VARCHAR,
                        representative VARCHAR,
                        address VARCHAR,
                        phone VARCHAR,
                        email VARCHAR,
                        description VARCHAR,
                        attachment_file JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("product_groups", """
                    CREATE TABLE product_groups (
                        id SERIAL PRIMARY KEY,
                        name VARCHAR NOT NULL,
                        type VARCHAR NOT NULL,
                        parent_id INTEGER REFERENCES product_groups(id),
                        description TEXT
                    )
                """),
                ("processes", """
                    CREATE TABLE processes (
                        id SERIAL PRIMARY KEY,
                        group_id INTEGER REFERENCES product_groups(id),
                        name VARCHAR NOT NULL,
                        course_type VARCHAR DEFAULT 'INTERNAL',
                        description TEXT
                    )
                """),
                ("equipments", """
                    CREATE TABLE equipments (
                        id SERIAL PRIMARY KEY,
                        name VARCHAR NOT NULL,
                        code VARCHAR UNIQUE,
                        spec VARCHAR,
                        process_id INTEGER REFERENCES processes(id),
                        status VARCHAR DEFAULT 'IDLE',
                        purchase_date DATE,
                        location VARCHAR,
                        is_active BOOLEAN DEFAULT TRUE
                    )
                """),
                ("products", """
                    CREATE TABLE products (
                        id SERIAL PRIMARY KEY,
                        group_id INTEGER REFERENCES product_groups(id),
                        partner_id INTEGER REFERENCES partners(id),
                        name VARCHAR NOT NULL,
                        specification VARCHAR,
                        material VARCHAR,
                        unit VARCHAR DEFAULT 'EA',
                        drawing_file VARCHAR,
                        note TEXT,
                        item_type VARCHAR DEFAULT 'PRODUCED',
                        recent_price DOUBLE PRECISION DEFAULT 0.0,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("inventory", """
                    CREATE TABLE inventory (
                        id SERIAL PRIMARY KEY,
                        product_id INTEGER UNIQUE REFERENCES products(id),
                        quantity INTEGER DEFAULT 0,
                        location VARCHAR
                    )
                """),
                ("bom", """
                    CREATE TABLE bom (
                        id SERIAL PRIMARY KEY,
                        parent_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                        child_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                        required_quantity DOUBLE PRECISION DEFAULT 1.0
                    )
                """),
                ("sales_orders", """
                    CREATE TABLE sales_orders (
                        id SERIAL PRIMARY KEY,
                        order_no VARCHAR UNIQUE,
                        partner_id INTEGER REFERENCES partners(id),
                        order_date DATE DEFAULT CURRENT_DATE,
                        delivery_date DATE,
                        actual_delivery_date DATE,
                        delivery_method VARCHAR,
                        transaction_date DATE,
                        total_amount DOUBLE PRECISION DEFAULT 0.0,
                        note TEXT,
                        status VARCHAR DEFAULT 'PENDING',
                        attachment_file JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("sales_order_items", """
                    CREATE TABLE sales_order_items (
                        id SERIAL PRIMARY KEY,
                        order_id INTEGER NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
                        product_id INTEGER NOT NULL REFERENCES products(id),
                        unit_price DOUBLE PRECISION NOT NULL,
                        quantity INTEGER NOT NULL,
                        delivered_quantity INTEGER DEFAULT 0,
                        status VARCHAR DEFAULT 'PENDING',
                        note TEXT
                    )
                """),
                ("stock_productions", """
                    CREATE TABLE stock_productions (
                        id SERIAL PRIMARY KEY,
                        production_no VARCHAR UNIQUE,
                        product_id INTEGER NOT NULL REFERENCES products(id),
                        quantity INTEGER NOT NULL,
                        request_date DATE DEFAULT CURRENT_DATE,
                        target_date DATE,
                        status VARCHAR DEFAULT 'PENDING',
                        note TEXT,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("production_plans", """
                    CREATE TABLE production_plans (
                        id SERIAL PRIMARY KEY,
                        order_id INTEGER REFERENCES sales_orders(id),
                        stock_production_id INTEGER REFERENCES stock_productions(id) ON DELETE CASCADE,
                        plan_date DATE NOT NULL,
                        status VARCHAR DEFAULT 'PLANNED',
                        note TEXT,
                        attachment_file JSONB,
                        sheet_metadata JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("production_plan_items", """
                    CREATE TABLE production_plan_items (
                        id SERIAL PRIMARY KEY,
                        plan_id INTEGER NOT NULL REFERENCES production_plans(id) ON DELETE CASCADE,
                        product_id INTEGER NOT NULL REFERENCES products(id),
                        process_name VARCHAR NOT NULL,
                        sequence INTEGER NOT NULL,
                        course_type VARCHAR DEFAULT 'INTERNAL',
                        quantity INTEGER DEFAULT 1,
                        partner_name VARCHAR,
                        work_center VARCHAR,
                        estimated_time DOUBLE PRECISION,
                        start_date DATE,
                        end_date DATE,
                        worker_id INTEGER REFERENCES staff(id),
                        equipment_id INTEGER REFERENCES equipments(id),
                        status VARCHAR DEFAULT 'PLANNED',
                        cost DOUBLE PRECISION DEFAULT 0.0,
                        attachment_file JSONB,
                        note TEXT
                    )
                """),
                ("work_orders", """
                    CREATE TABLE work_orders (
                        id SERIAL PRIMARY KEY,
                        plan_item_id INTEGER REFERENCES production_plan_items(id) ON DELETE CASCADE,
                        process_name VARCHAR NOT NULL,
                        worker_id INTEGER REFERENCES staff(id),
                        status VARCHAR DEFAULT 'PENDING',
                        work_date DATE,
                        good_quantity INTEGER DEFAULT 0,
                        bad_quantity INTEGER DEFAULT 0,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("work_logs", """
                    CREATE TABLE work_logs (
                        id SERIAL PRIMARY KEY,
                        work_date DATE NOT NULL,
                        worker_id INTEGER REFERENCES staff(id),
                        note TEXT,
                        attachment_file JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("work_log_items", """
                    CREATE TABLE work_log_items (
                        id SERIAL PRIMARY KEY,
                        work_log_id INTEGER NOT NULL REFERENCES work_logs(id) ON DELETE CASCADE,
                        plan_item_id INTEGER NOT NULL REFERENCES production_plan_items(id) ON DELETE CASCADE,
                        worker_id INTEGER REFERENCES staff(id),
                        start_time TIMESTAMP WITH TIME ZONE,
                        end_time TIMESTAMP WITH TIME ZONE,
                        good_quantity INTEGER DEFAULT 0,
                        bad_quantity INTEGER DEFAULT 0,
                        unit_price DOUBLE PRECISION DEFAULT 0.0,
                        note TEXT
                    )
                """),
                ("quality_defects", """
                    CREATE TABLE quality_defects (
                        id SERIAL PRIMARY KEY,
                        order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                        plan_id INTEGER NOT NULL REFERENCES production_plans(id),
                        plan_item_id INTEGER NOT NULL REFERENCES production_plan_items(id),
                        defect_date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        defect_reason TEXT NOT NULL,
                        quantity INTEGER DEFAULT 0,
                        amount DOUBLE PRECISION DEFAULT 0.0,
                        status VARCHAR DEFAULT 'OCCURRED',
                        resolution_date TIMESTAMP WITH TIME ZONE,
                        resolution_note TEXT,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("stocks", """
                    CREATE TABLE stocks (
                        id SERIAL PRIMARY KEY,
                        product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
                        current_quantity INTEGER DEFAULT 0,
                        in_production_quantity INTEGER DEFAULT 0,
                        location VARCHAR,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("form_templates", """
                    CREATE TABLE form_templates (
                        id SERIAL PRIMARY KEY,
                        form_type VARCHAR UNIQUE NOT NULL,
                        name VARCHAR NOT NULL,
                        layout_data JSONB NOT NULL,
                        is_active BOOLEAN DEFAULT TRUE,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("approval_lines", """
                    CREATE TABLE approval_lines (
                        id SERIAL PRIMARY KEY,
                        doc_type VARCHAR NOT NULL,
                        approver_id INTEGER NOT NULL REFERENCES staff(id),
                        sequence INTEGER NOT NULL
                    )
                """),
                ("approval_documents", """
                    CREATE TABLE approval_documents (
                        id SERIAL PRIMARY KEY,
                        author_id INTEGER NOT NULL REFERENCES staff(id),
                        doc_type VARCHAR NOT NULL,
                        title VARCHAR NOT NULL,
                        content JSONB NOT NULL,
                        status VARCHAR DEFAULT 'PENDING',
                        current_sequence INTEGER DEFAULT 1,
                        rejection_reason TEXT,
                        attachment_file JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("approval_steps", """
                    CREATE TABLE approval_steps (
                        id SERIAL PRIMARY KEY,
                        document_id INTEGER NOT NULL REFERENCES approval_documents(id) ON DELETE CASCADE,
                        approver_id INTEGER NOT NULL REFERENCES staff(id),
                        sequence INTEGER NOT NULL,
                        status VARCHAR DEFAULT 'PENDING',
                        comment TEXT,
                        processed_at TIMESTAMP WITH TIME ZONE
                    )
                """),
                ("consumable_purchase_waits", """
                    CREATE TABLE consumable_purchase_waits (
                        id SERIAL PRIMARY KEY,
                        approval_id INTEGER NOT NULL REFERENCES approval_documents(id) ON DELETE CASCADE,
                        product_id INTEGER NOT NULL REFERENCES products(id),
                        quantity INTEGER NOT NULL,
                        remarks VARCHAR,
                        status VARCHAR DEFAULT 'PENDING',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("employee_annual_leaves", """
                    CREATE TABLE employee_annual_leaves (
                        id SERIAL PRIMARY KEY,
                        staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
                        year INTEGER NOT NULL,
                        base_days DOUBLE PRECISION DEFAULT 0.0,
                        adjustment_days DOUBLE PRECISION DEFAULT 0.0,
                        used_leave_hours DOUBLE PRECISION DEFAULT 0.0,
                        sick_leave_days DOUBLE PRECISION DEFAULT 0.0,
                        event_leave_days DOUBLE PRECISION DEFAULT 0.0,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("delivery_histories", """
                    CREATE TABLE delivery_histories (
                        id SERIAL PRIMARY KEY,
                        order_id INTEGER NOT NULL REFERENCES sales_orders(id),
                        delivery_date DATE DEFAULT CURRENT_DATE,
                        tax_invoice_date DATE,
                        delivery_no VARCHAR UNIQUE,
                        note TEXT,
                        attachment_files JSONB,
                        statement_json JSONB,
                        supplier_info JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("delivery_history_items", """
                    CREATE TABLE delivery_history_items (
                        id SERIAL PRIMARY KEY,
                        delivery_id INTEGER NOT NULL REFERENCES delivery_histories(id) ON DELETE CASCADE,
                        order_item_id INTEGER NOT NULL REFERENCES sales_order_items(id),
                        quantity INTEGER NOT NULL
                    )
                """),
                ("customer_complaints", """
                    CREATE TABLE customer_complaints (
                        id SERIAL PRIMARY KEY,
                        partner_id INTEGER NOT NULL REFERENCES partners(id),
                        order_id INTEGER REFERENCES sales_orders(id),
                        delivery_history_id INTEGER REFERENCES delivery_histories(id),
                        receipt_date DATE DEFAULT CURRENT_DATE,
                        content TEXT NOT NULL,
                        action_note TEXT,
                        status VARCHAR DEFAULT 'RECEIVED',
                        attachment_files JSONB,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("ignored_partner_duplicates", """
                    CREATE TABLE ignored_partner_duplicates (
                        id SERIAL PRIMARY KEY,
                        partner_id_1 INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
                        partner_id_2 INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
                ("push_subscriptions", """
                    CREATE TABLE push_subscriptions (
                        id SERIAL PRIMARY KEY,
                        staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
                        endpoint VARCHAR(1000) NOT NULL UNIQUE,
                        p256dh VARCHAR(300) NOT NULL,
                        auth VARCHAR(300) NOT NULL,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    )
                """),
            ]

            # [Safe Migration] Add reference columns and deleted_at column to approval_documents if missing
            try:
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(approval_documents)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "deleted_at" not in cols:
                        try:
                            await db.execute(text("ALTER TABLE approval_documents ADD COLUMN deleted_at TIMESTAMP"))
                            print("Startup: Added deleted_at to approval_documents (SQLite)")
                        except Exception as inner_e:
                            print(f"Startup: Could not add deleted_at (SQLite): {inner_e}")
                    
                    if "reference_id" not in cols:
                        try:
                            await db.execute(text("ALTER TABLE approval_documents ADD COLUMN reference_id INTEGER"))
                            print("Startup: Added reference_id to approval_documents (SQLite)")
                        except Exception as inner_e:
                            print(f"Startup: Could not add reference_id (SQLite): {inner_e}")
                            
                    if "reference_type" not in cols:
                        try:
                            await db.execute(text("ALTER TABLE approval_documents ADD COLUMN reference_type VARCHAR"))
                            print("Startup: Added reference_type to approval_documents (SQLite)")
                        except Exception as inner_e:
                            print(f"Startup: Could not add reference_type (SQLite): {inner_e}")
                else:
                    # Postgres safety checks
                    check_cols = ["deleted_at", "reference_id", "reference_type"]
                    for col_name in check_cols:
                        r = await db.execute(text(f"SELECT column_name FROM information_schema.columns WHERE table_name='approval_documents' AND column_name='{col_name}'"))
                        if not r.scalar():
                            try:
                                col_type = "TIMESTAMP" if col_name == "deleted_at" else ("INTEGER" if col_name == "reference_id" else "VARCHAR")
                                await db.execute(text(f"ALTER TABLE approval_documents ADD COLUMN {col_name} {col_type}"))
                                print(f"Startup: Added {col_name} to approval_documents (Postgres)")
                            except Exception as inner_e:
                                print(f"Startup: Could not add {col_name} (Postgres): {inner_e}")
                await db.commit()
            except Exception as e:
                print(f"Startup: approval_documents safety patch failed: {e}")
                await db.rollback()

            for t_name, create_sql in new_tables:
                try:
                    if is_sqlite:
                        check_sql = f"SELECT name FROM sqlite_master WHERE type='table' AND name='{t_name}'"
                        sql = create_sql.replace("SERIAL PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT")\
                                        .replace("JSONB", "JSON")\
                                        .replace("CURRENT_DATE", "CURRENT_TIMESTAMP")\
                                        .replace("DOUBLE PRECISION", "FLOAT")\
                                        .replace("TIMESTAMP WITH TIME ZONE", "TIMESTAMP")\
                                        .replace("REFERENCES sales_orders(id)", "REFERENCES sales_orders(id)")\
                                        .replace("REFERENCES production_plans(id)", "REFERENCES production_plans(id)")\
                                        .replace("REFERENCES production_plan_items(id)", "REFERENCES production_plan_items(id)")
                    else:
                        check_sql = f"SELECT to_regclass('public.{t_name}')"
                        sql = create_sql

                    r = await db.execute(text(check_sql))
                    if not r.scalar():
                        await db.execute(text(sql))
                        await db.commit()
                        print(f"Startup: Created {t_name} table")
                except Exception as e:
                    print(f"Startup: Failed to create table {t_name}: {e}")
                    await db.rollback()

            # 5. Alter existing tables for enhancements
            try:
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(production_plans)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "stock_production_id" not in cols:
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN stock_production_id INTEGER REFERENCES stock_productions(id)"))
                    
                    r = await db.execute(text("PRAGMA table_info(production_plan_items)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "equipment_id" not in cols:
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN equipment_id INTEGER REFERENCES equipments(id)"))
                    if "worker_id" not in cols:
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN worker_id INTEGER REFERENCES staff(id)"))
                    if "attachment_file" not in cols:
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN attachment_file JSON"))
                else:
                    await db.execute(text("ALTER TABLE production_plans ALTER COLUMN order_id DROP NOT NULL"))
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plans' AND column_name='stock_production_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN stock_production_id INTEGER REFERENCES stock_productions(id)"))
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plan_items' AND column_name='equipment_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN equipment_id INTEGER REFERENCES equipments(id)"))
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plan_items' AND column_name='worker_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN worker_id INTEGER REFERENCES staff(id)"))
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plan_items' AND column_name='attachment_file'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE production_plan_items ADD COLUMN attachment_file JSONB"))

                # [Unify Approval Doc Types]
                # SUPPLIES -> CONSUMABLES_PURCHASE, VACATION -> LEAVE_REQUEST
                # Unified migration for both SQLite & Postgres
                await db.execute(text("UPDATE approval_documents SET doc_type = 'CONSUMABLES_PURCHASE' WHERE doc_type = 'SUPPLIES'"))
                await db.execute(text("UPDATE approval_documents SET doc_type = 'LEAVE_REQUEST' WHERE doc_type = 'VACATION'"))
                await db.execute(text("UPDATE approval_lines SET doc_type = 'CONSUMABLES_PURCHASE' WHERE doc_type = 'SUPPLIES'"))
                await db.execute(text("UPDATE approval_lines SET doc_type = 'LEAVE_REQUEST' WHERE doc_type = 'VACATION'"))

                # [NEW] Cleanup: Remove CEO from routine approvals (Legacy mobile bug fix)
                # Identify CEO ID and remove from steps for routine request types
                ceo_res = await db.execute(text("SELECT id FROM staff WHERE role = '대표이사' LIMIT 1"))
                ceo_id = ceo_res.scalar()
                if ceo_id:
                    # Delete CEO steps for routine docs that are still pending/in_progress
                    await db.execute(text(f"""
                        DELETE FROM approval_steps 
                        WHERE approver_id = {ceo_id}
                        AND document_id IN (
                            SELECT id FROM approval_documents 
                            WHERE doc_type IN ('CONSUMABLES_PURCHASE', 'LEAVE_REQUEST')
                            AND status IN ('PENDING', 'IN_PROGRESS')
                        )
                    """))
                    
                    # Synchronize document status: mark as COMPLETED if no pending steps remain
                    await db.execute(text("""
                        UPDATE approval_documents
                        SET status = 'COMPLETED'
                        WHERE doc_type IN ('CONSUMABLES_PURCHASE', 'LEAVE_REQUEST')
                        AND status IN ('PENDING', 'IN_PROGRESS')
                        AND id NOT IN (
                            SELECT DISTINCT document_id FROM approval_steps WHERE status = 'PENDING'
                        )
                    """))
                    print("Startup: Cleaned up legacy CEO approval steps for routine requests")

                print("Startup: Unified approval document types (Global)")

                await db.commit()
            except Exception as e:
                print(f"Startup: Alter table failed: {e}")
                await db.rollback()

            # 6. Fix WorkLogItems and WorkLogs
            try:
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(work_log_items)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "unit_price" not in cols:
                        await db.execute(text("ALTER TABLE work_log_items ADD COLUMN unit_price FLOAT DEFAULT 0.0"))
                    
                    r = await db.execute(text("PRAGMA table_info(work_logs)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "attachment_file" not in cols:
                        await db.execute(text("ALTER TABLE work_logs ADD COLUMN attachment_file JSON"))
                else:
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='work_log_items' AND column_name='unit_price'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE work_log_items ADD COLUMN unit_price DOUBLE PRECISION DEFAULT 0.0"))
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='work_logs' AND column_name='attachment_file'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE work_logs ADD COLUMN attachment_file JSONB"))
                await db.commit()
            except Exception as e:
                print(f"Startup: WorkLog fix failed: {e}")
                await db.rollback()

            # --- [NEW] WorkLogItem plan_item_id nullable 마이그레이션 ---
            try:
                if is_sqlite:
                    pass  # SQLite는 ALTER COLUMN 미지원, 신규 DB는 모델 반영됨
                else:
                    # 외래키 제약 변경: CASCADE → SET NULL, nullable 허용
                    await db.execute(text("""
                        DO $$
                        BEGIN
                            -- plan_item_id nullable 허용
                            ALTER TABLE work_log_items ALTER COLUMN plan_item_id DROP NOT NULL;
                            -- 기존 CASCADE FK 제약 제거 후 SET NULL로 재추가
                            IF EXISTS (
                                SELECT 1 FROM information_schema.table_constraints
                                WHERE table_name='work_log_items'
                                AND constraint_name='work_log_items_plan_item_id_fkey'
                            ) THEN
                                ALTER TABLE work_log_items DROP CONSTRAINT work_log_items_plan_item_id_fkey;
                                ALTER TABLE work_log_items ADD CONSTRAINT work_log_items_plan_item_id_fkey
                                    FOREIGN KEY (plan_item_id) REFERENCES production_plan_items(id) ON DELETE SET NULL;
                            END IF;
                        EXCEPTION WHEN OTHERS THEN
                            NULL; -- 이미 적용된 경우 무시
                        END $$;
                    """))
                await db.commit()
                print("Startup: WorkLogItem plan_item_id nullable migration done")
            except Exception as e:
                print(f"Startup: plan_item_id nullable migration failed: {e}")
                await db.rollback()

            # --- [NEW] Raw SQL Permission Migration (PostgreSQL) ---
            try:
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS is_sysadmin BOOLEAN DEFAULT FALSE;"))
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_access_external BOOLEAN DEFAULT FALSE;"))
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS can_view_others BOOLEAN DEFAULT FALSE;"))
                print("Startup: Permission columns verified/added via Raw SQL")
                await db.commit()
            except Exception as e:
                print(f"Startup: Raw SQL migration failed: {e}")
                await db.rollback()
            # -----------------------------------------------------

            # --- [NEW] Department System Migration ---
            try:
                # 1. departments 테이블 생성
                await db.execute(text("""
                    CREATE TABLE IF NOT EXISTS departments (
                        id SERIAL PRIMARY KEY,
                        name VARCHAR NOT NULL UNIQUE,
                        description TEXT,
                        created_at TIMESTAMP DEFAULT NOW()
                    )
                """))
                # 2. staff.department_id 추가
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL;"))
                # 3. approval_lines.department_id 추가
                await db.execute(text("ALTER TABLE approval_lines ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES departments(id) ON DELETE CASCADE;"))
                # 4. staff.extension 추가 (내선번호)
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS extension VARCHAR(20);"))
                # 5. staff.theme_mode 추가 (사용자별 라이트/다크 모드 저장)
                await db.execute(text("ALTER TABLE staff ADD COLUMN IF NOT EXISTS theme_mode VARCHAR(20);"))
                await db.commit()
                print("Startup: Department system tables/columns verified/created")

                # 4. 기존 staff.department 문자열 → departments 테이블 자동 매핑
                dept_rows = await db.execute(text("""
                    SELECT DISTINCT department FROM staff
                    WHERE department IS NOT NULL AND department != '' AND department_id IS NULL
                """))
                dept_names = [row[0] for row in dept_rows.fetchall()]
                for dept_name in dept_names:
                    result = await db.execute(text("""
                        INSERT INTO departments (name, created_at)
                        VALUES (:name, NOW())
                        ON CONFLICT (name) DO NOTHING
                        RETURNING id
                    """), {"name": dept_name})
                    row = result.fetchone()
                    if not row:
                        row = (await db.execute(text("SELECT id FROM departments WHERE name = :name"), {"name": dept_name})).fetchone()
                    if row:
                        dept_id = row[0]
                        upd = await db.execute(text("UPDATE staff SET department_id = :did WHERE department = :dname AND department_id IS NULL"), {"did": dept_id, "dname": dept_name})
                        print(f"Startup: Dept '{dept_name}' → id={dept_id}, mapped {upd.rowcount} staff")
                await db.commit()
                print("Startup: Department auto-migration complete")
            except Exception as e:
                print(f"Startup: Department migration failed: {e}")
                await db.rollback()
            # ------------------------------------------------

            # --- [NEW] Sales Item Columns Migration (Postgres) ---
            # estimate_items: add product_name, make product_id nullable
            try:
                await db.execute(text("ALTER TABLE estimate_items ADD COLUMN IF NOT EXISTS product_name VARCHAR;"))
                await db.execute(text("ALTER TABLE estimate_items ALTER COLUMN product_id DROP NOT NULL;"))
                await db.commit()
                print("Startup: estimate_items.product_name added / product_id nullable (Postgres)")
            except Exception as e:
                print(f"Startup: estimate_items migration failed: {e}")
                await db.rollback()

            # sales_order_items: add product_name, make product_id nullable
            try:
                await db.execute(text("ALTER TABLE sales_order_items ADD COLUMN IF NOT EXISTS product_name VARCHAR;"))
                await db.execute(text("ALTER TABLE sales_order_items ALTER COLUMN product_id DROP NOT NULL;"))
                await db.commit()
                print("Startup: sales_order_items.product_name added / product_id nullable (Postgres)")
            except Exception as e:
                print(f"Startup: sales_order_items migration failed: {e}")
                await db.rollback()
            # -------------------------------------------------------

            # --- [CURRENCY] 통화 컬럼 마이그레이션 ---
            try:
                await db.execute(text("ALTER TABLE products ADD COLUMN IF NOT EXISTS price_currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.execute(text("ALTER TABLE product_price_histories ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.execute(text("ALTER TABLE estimate_items ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.execute(text("ALTER TABLE sales_order_items ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.execute(text("ALTER TABLE delivery_history_items ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'KRW';"))
                await db.commit()
                print("Startup: currency columns added to products/estimates/orders/delivery/purchase")
            except Exception as e:
                print(f"Startup: currency migration failed: {e}")
                await db.rollback()
            # -------------------------------------------------------

            # 7. Cleanup duplicate admin accounts (One-time DB cleanup for production)
            try:
                from sqlalchemy.future import select
                from app.models.basics import Staff
                import json
                
                # Fetch all staff with login_id 'admin' or name '관리자'
                result = await db.execute(select(Staff).where(Staff.login_id == 'admin'))
                admins = result.scalars().all()
                
                # If no login_id 'admin', try checking by name '관리자'
                if not admins:
                    result = await db.execute(select(Staff).where(Staff.name == '관리자'))
                    admins = result.scalars().all()
                    
                if len(admins) > 1:
                    print(f"Startup: Found {len(admins)} admin accounts. Removing duplicates...")
                    # Sort by id to keep the original (lowest id)
                    admins = sorted(admins, key=lambda a: a.id)
                    primary_admin = admins[0]
                    
                    # Ensure primary admin has full permissions
                    FULL_PERMISSIONS = {k: {"view": True, "edit": True, "price": True} for k in 
                        ["dashboard", "basics", "products", "sales", "production", "quality", 
                         "materials", "outsourcing", "attendance", "approval", "hr", "ADMIN"]}
                    primary_admin.menu_permissions = FULL_PERMISSIONS
                    db.add(primary_admin)
                    
                    # Delete duplicates
                    for dup in admins[1:]:
                        try:
                            await db.delete(dup)
                        except Exception as inner_e:
                            print(f"Startup: Warn: Could not delete admin {dup.id}: {inner_e}")
                            
                    await db.commit()
                    print(f"Startup: Successfully removed {len(admins)-1} duplicate admin accounts.")
                    
                # Fix any stringified menu_permissions across all staff
                all_staff_res = await db.execute(select(Staff))
                for s in all_staff_res.scalars().all():
                    if isinstance(s.menu_permissions, str):
                        try:
                            s.menu_permissions = json.loads(s.menu_permissions)
                        except Exception:
                            pass
                await db.commit()
            except Exception as e:
                print(f"Startup: Failed to clean duplicate admins: {e}")
                await db.rollback()

            # 8. Initialize Default Form Templates
            try:
                DEFAULT_FORMS = [
                    {"form_type": "ESTIMATE", "name": "견적서"},
                    {"form_type": "PRODUCTION_SHEET", "name": "생산관리시트"},
                    {"form_type": "ESTIMATE_REQUEST", "name": "견적의뢰서"},
                    {"form_type": "PURCHASE_ORDER", "name": "구매발주서"}
                ]
                for f in DEFAULT_FORMS:
                    chk = await db.execute(text(f"SELECT id FROM form_templates WHERE form_type='{f['form_type']}'"))
                    if not chk.scalar():
                        layout = {
                            "header": {"title": f["name"], "show_logo": True},
                            "table": {"columns": []},
                            "footer": {"note": "감사합니다."}
                        }
                        await db.execute(text(
                            "INSERT INTO form_templates (form_type, name, layout_data, is_active) VALUES (:ft, :nm, :ld, :ia)"
                        ), {"ft": f["form_type"], "nm": f["name"], "ld": json.dumps(layout), "ia": True})
                        print(f"Startup: Created default form template '{f['name']}'")
                await db.commit()
            except Exception as e:
                print(f"Startup: Template init failed: {e}")
                await db.rollback()
            
            # 9. Fix Process Deletion Constraints (Postgres Only)
            if not is_sqlite:
                for table in ['equipments', 'product_processes', 'inspection_processes']:
                    try:
                        find_con = text(f"""
                            SELECT conname FROM pg_constraint 
                            INNER JOIN pg_class ON connamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public') 
                            AND pg_class.oid = conrelid 
                            WHERE pg_class.relname = '{table}' AND contype = 'f' 
                            AND confrelid = (SELECT oid FROM pg_class WHERE relname = 'processes');
                        """)
                        res = await db.execute(find_con)
                        con_name = res.scalar()
                        if con_name:
                            await db.execute(text(f"ALTER TABLE {table} DROP CONSTRAINT {con_name}"))
                        
                        if table == 'equipments':
                             await db.execute(text(f"ALTER TABLE {table} ADD CONSTRAINT {table}_process_id_fkey FOREIGN KEY (process_id) REFERENCES processes(id) ON DELETE SET NULL"))
                        else:
                             await db.execute(text(f"ALTER TABLE {table} ALTER COLUMN process_id DROP NOT NULL"))
                             await db.execute(text(f"ALTER TABLE {table} ADD CONSTRAINT {table}_process_id_fkey FOREIGN KEY (process_id) REFERENCES processes(id) ON DELETE SET NULL"))
                        await db.commit()
                    except Exception as e: print(f"Startup: {table} FK update failed: {e}")

                # 10. [AUTO-FIX] Status Cascade Sync (SO -> Plan -> PO)
                try:
                    from app.api.utils.status_cascade import complete_production_for_order, on_production_item_completed
                    from app.models.sales import SalesOrder, OrderStatus
                    from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus
                    from app.core.timezone import now_kst
                    
                    # A. 납품 완료된 수주 조사 및 연계
                    so_stmt = select(SalesOrder).where(SalesOrder.status == OrderStatus.DELIVERY_COMPLETED)
                    so_res = await db.execute(so_stmt)
                    for so in so_res.scalars().all():
                        await complete_production_for_order(db, order_id=so.id, reference="Startup-Fix")
                        
                    # B. 생산 완료된 계획 조사 및 연계 (미발주 건 자동 생성 및 날짜 동기화)
                    plan_stmt = select(ProductionPlan).where(ProductionPlan.status == ProductionStatus.COMPLETED)
                    plan_res = await db.execute(plan_stmt)
                    for plan in plan_res.scalars().all():
                        # [보강] 수주가 있는 경우 수주의 날짜를, 없으면 당일 날짜를 완료일로 설정
                        comp_date = plan.actual_completion_date or now_kst().date()
                        if plan.order:
                            comp_date = plan.order.actual_delivery_date or comp_date
                        
                        if not plan.actual_completion_date:
                            plan.actual_completion_date = comp_date
                            db.add(plan)

                        ppi_stmt = select(ProductionPlanItem).where(
                            ProductionPlanItem.plan_id == plan.id,
                            ProductionPlanItem.status == ProductionStatus.COMPLETED
                        )
                        ppi_res = await db.execute(ppi_stmt)
                        for item in ppi_res.scalars().all():
                            await on_production_item_completed(db, item, reference="Startup-Fix", completion_date=comp_date)
                    
                    await db.commit()
                    print("✅ [STARTUP] Status cascade synchronization completed successfully!")
                except Exception as e:
                    await db.rollback()
                    print(f"❌ [STARTUP] Status cascade synchronization failed: {e}")
            # 10. Fix Companies Table Missing Columns (Auto-Patch)
            try:
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(companies)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "work_start_time" not in cols:
                        await db.execute(text("ALTER TABLE companies ADD COLUMN work_start_time TIME"))
                        print("Startup: Added work_start_time to companies (SQLite)")
                    if "work_end_time" not in cols:
                        await db.execute(text("ALTER TABLE companies ADD COLUMN work_end_time TIME"))
                        print("Startup: Added work_end_time to companies (SQLite)")
                else:
                    # Postgres column check
                    for col_name in ["work_start_time", "work_end_time"]:
                        result = await db.execute(text(f"SELECT column_name FROM information_schema.columns WHERE table_name='companies' AND column_name='{col_name}'"))
                        if not result.scalar():
                            await db.execute(text(f"ALTER TABLE companies ADD COLUMN {col_name} TIME"))
                            print(f"Startup: Added {col_name} to companies (Postgres)")
                
                # Ensure defaults are set if they just got created or are null
                await db.execute(text("UPDATE companies SET work_start_time = '08:30:00' WHERE work_start_time IS NULL"))
                await db.execute(text("UPDATE companies SET work_end_time = '17:30:00' WHERE work_end_time IS NULL"))
                await db.commit()
            except Exception as e:
                print(f"Startup: Companies auto-patch failed: {e}")
                await db.rollback()

            # 10.2 Fix ProductionPlans Missing actual_completion_date
            try:
                if is_sqlite:
                    p_res = await db.execute(text("PRAGMA table_info(production_plans)"))
                    p_cols = [c[1] for c in p_res.fetchall()]
                    if "actual_completion_date" not in p_cols:
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN actual_completion_date DATE"))
                        print("Startup: Added actual_completion_date to production_plans (SQLite)")
                else:
                    p_res = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='production_plans' AND column_name='actual_completion_date'"))
                    if not p_res.scalar():
                        await db.execute(text("ALTER TABLE production_plans ADD COLUMN actual_completion_date DATE"))
                        print("Startup: Added actual_completion_date to production_plans (Postgres)")
                await db.commit()
            except Exception as e:
                print(f"Startup: ProductionPlans auto-patch failed: {e}")
                await db.rollback()

            # 10.3 Fix Orphaned Sales Orders (Completed status without a plan or delivery)
            try:
                # Only reset PRODUCTION_COMPLETED (not DELIVERY_COMPLETED) orders without a production plan.
                # DELIVERY_COMPLETED orders must NEVER be reverted - they have actual delivery records.
                # Also exclude orders that have delivery_histories to be safe.
                patch_stmt = text("""
                    UPDATE sales_orders 
                    SET status = 'CONFIRMED' 
                    WHERE status = 'PRODUCTION_COMPLETED'
                    AND id NOT IN (SELECT order_id FROM production_plans WHERE order_id IS NOT NULL)
                    AND id NOT IN (SELECT DISTINCT order_id FROM delivery_histories WHERE order_id IS NOT NULL)
                """)
                await db.execute(patch_stmt)
                await db.commit()
                print("Startup: Reset status for orphaned PRODUCTION_COMPLETED Sales Orders (no plan, no delivery).")
            except Exception as e:
                print(f"Startup: Orphaned Sales Orders patch failed: {e}")
                await db.rollback()

            # 10.4 Fix Inconsistent Purchase/Outsourcing Status (Header COMPLETED vs Items)
            try:
                # PO Items: Set received_quantity = quantity for COMPLETED POs
                po_patch = text("""
                    UPDATE purchase_order_items 
                    SET received_quantity = quantity
                    WHERE purchase_order_id IN (SELECT id FROM purchase_orders WHERE status = 'COMPLETED')
                    AND received_quantity < quantity
                """)
                await db.execute(po_patch)
                
                # PO Header Fix: Fill missing types and dates for COMPLETED orders
                po_header_patch = text("""
                    UPDATE purchase_orders
                    SET purchase_type = 'PART', actual_delivery_date = CURRENT_DATE
                    WHERE status = 'COMPLETED' AND (purchase_type IS NULL OR actual_delivery_date IS NULL)
                """)
                await db.execute(po_header_patch)
                
                # OO Items: Set status = 'COMPLETED' for COMPLETED OOs
                oo_patch = text("""
                    UPDATE outsourcing_order_items 
                    SET status = 'COMPLETED'
                    WHERE outsourcing_order_id IN (SELECT id FROM outsourcing_orders WHERE status = 'COMPLETED')
                    AND status != 'COMPLETED'
                """)
                await db.execute(oo_patch)
                
                # 10.5 Fix SalesOrder status reversion (Stuck in PRODUCTION_COMPLETED but has DH)
                order_fix_patch = text("""
                    UPDATE sales_orders
                    SET status = 'DELIVERY_COMPLETED'
                    WHERE status = 'PRODUCTION_COMPLETED'
                    AND id IN (SELECT order_id FROM delivery_histories)
                    AND id NOT IN (
                        SELECT soi.order_id 
                        FROM sales_order_items soi 
                        WHERE soi.delivered_quantity < soi.quantity
                    )
                """)
                await db.execute(order_fix_patch)  # Fix: was defined but never executed
                # 10.6 Fix missing actual_delivery_date for completed OutsourcingOrders
                oo_header_patch = text("""
                    UPDATE outsourcing_orders
                    SET actual_delivery_date = order_date
                    WHERE status = 'COMPLETED' AND actual_delivery_date IS NULL
                """)
                await db.execute(oo_header_patch)

                await db.commit()
                print("Startup: Fixed status inconsistencies and backfilled missing dates (v10.6).")

            except Exception as e:
                print(f"Startup: Status patch failed: {e}")
                await db.rollback()

            # 11. Fix EmployeeTimeRecord Missing Columns (Hours Breakdown)
            try:
                new_cols = ["hours", "extension_hours", "night_hours", "holiday_hours", "holiday_night_hours"]
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(employee_time_records)"))
                    existing = [c[1] for c in r.fetchall()]
                    for col in new_cols:
                        if col not in existing:
                            await db.execute(text(f"ALTER TABLE employee_time_records ADD COLUMN {col} FLOAT DEFAULT 0.0"))
                            print(f"Startup: Added {col} to employee_time_records (SQLite)")
                else:
                    for col in new_cols:
                        result = await db.execute(text(f"SELECT column_name FROM information_schema.columns WHERE table_name='employee_time_records' AND column_name='{col}'"))
                        if not result.scalar():
                            await db.execute(text(f"ALTER TABLE employee_time_records ADD COLUMN {col} FLOAT DEFAULT 0.0"))
                            print(f"Startup: Added {col} to employee_time_records (Postgres)")
                await db.commit()
            except Exception as e:
                print(f"Startup: EmployeeTimeRecord auto-patch failed: {e}")
                await db.rollback()

            # 12. BOM Feature Migration
            try:
                # 12-1. products 테이블에 item_type 컬럼 추가
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(products)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "item_type" not in cols:
                        await db.execute(text("ALTER TABLE products ADD COLUMN item_type VARCHAR DEFAULT 'FINISHED'"))
                        print("Startup: Added item_type to products (SQLite)")
                else:
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='products' AND column_name='item_type'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE products ADD COLUMN item_type VARCHAR DEFAULT 'FINISHED'"))
                        print("Startup: Added item_type to products (Postgres)")

                # 12-3. recent_price 컬럼 추가 (소모품 단가 추적용)
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(products)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "recent_price" not in cols:
                        await db.execute(text("ALTER TABLE products ADD COLUMN recent_price FLOAT DEFAULT 0.0"))
                        print("Startup: Added recent_price to products (SQLite)")
                else:
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='products' AND column_name='recent_price'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE products ADD COLUMN recent_price DOUBLE PRECISION DEFAULT 0.0"))
                        print("Startup: Added recent_price to products (Postgres)")

                # 12-2. 기존 데이터 item_type 기본값 일괄 업데이트 (NULL인 경우만)
                await db.execute(text("UPDATE products SET item_type = 'FINISHED' WHERE item_type IS NULL"))

                # 13. 고아(Orphan) 소모품 발주 대기 데이터 청소
                # 결재 문서(approval_documents)가 이미 삭제되었는데 남아있는 소모품 발주 대기 항목 삭제
                cleanup_query = "DELETE FROM consumable_purchase_waits WHERE approval_id NOT IN (SELECT id FROM approval_documents)"
                await db.execute(text(cleanup_query))
                print("Startup: Cleaned up orphan consumable_purchase_waits")
                await db.commit()
                print("Startup: BOM item_type migration done")
            except Exception as e:
                print(f"Startup: BOM item_type migration failed: {e}")
                await db.rollback()

            try:
                # 12-3. bom 테이블 생성 (없을 경우)
                if is_sqlite:
                    r = await db.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name='bom'"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE bom (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                parent_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                                child_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                                required_quantity FLOAT NOT NULL DEFAULT 1.0
                            )
                        """))
                        await db.commit()
                        print("Startup: Created bom table (SQLite)")
                else:
                    r = await db.execute(text("SELECT to_regclass('public.bom')"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE bom (
                                id SERIAL PRIMARY KEY,
                                parent_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                                child_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                                required_quantity DOUBLE PRECISION NOT NULL DEFAULT 1.0
                            )
                        """))
                        await db.commit()
                        print("Startup: Created bom table (Postgres)")
            except Exception as e:
                print(f"Startup: BOM table creation failed: {e}")
                await db.rollback()

            # 13. StockTransaction Table Creation
            try:
                if is_sqlite:
                    r = await db.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name='stock_transactions'"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE stock_transactions (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                stock_id INTEGER NOT NULL REFERENCES stocks(id) ON DELETE CASCADE,
                                quantity INTEGER NOT NULL,
                                transaction_type VARCHAR NOT NULL,
                                reference VARCHAR,
                                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                            )
                        """))
                        await db.commit()
                        print("Startup: Created stock_transactions table (SQLite)")
                else:
                    r = await db.execute(text("SELECT to_regclass('public.stock_transactions')"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE stock_transactions (
                                id SERIAL PRIMARY KEY,
                                stock_id INTEGER NOT NULL REFERENCES stocks(id) ON DELETE CASCADE,
                                quantity INTEGER NOT NULL,
                                transaction_type VARCHAR NOT NULL,
                                reference VARCHAR,
                                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                            )
                        """))
                        await db.commit()
                        print("Startup: Created stock_transactions table (Postgres)")
            except Exception as e:
                print(f"Startup: StockTransaction table creation failed: {e}")
                await db.rollback()

            # 14. MRP Schema Fix (Auto-Patch)
            try:
                # 14-1. purchase_order_items: material_requirement_id
                if is_sqlite:
                    r = await db.execute(text("PRAGMA table_info(purchase_order_items)"))
                    cols = [c[1] for c in r.fetchall()]
                    if "material_requirement_id" not in cols:
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN material_requirement_id INTEGER"))
                        print("Startup: Added material_requirement_id to purchase_order_items (SQLite)")
                else:
                    r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='purchase_order_items' AND column_name='material_requirement_id'"))
                    if not r.scalar():
                        await db.execute(text("ALTER TABLE purchase_order_items ADD COLUMN material_requirement_id INTEGER"))
                        print("Startup: Added material_requirement_id to purchase_order_items (Postgres)")

                # 14. productionstatus Enum type repair (ensure 'CONFIRMED' exists)
                if not is_sqlite:
                    try:
                        await db.execute(text("ALTER TYPE productionstatus ADD VALUE IF NOT EXISTS 'CONFIRMED'"))
                        await db.commit()
                        print("Startup: Added 'CONFIRMED' to productionstatus Enum (PostgreSQL)")
                    except Exception as e:
                        await db.rollback()
                        print(f"Startup: productionstatus Enum update skipped or failed: {e}")

                # 14-3. Update orderstatus enum (Postgres)
                if not is_sqlite:
                    try:
                        await db.execute(text("ALTER TYPE orderstatus ADD VALUE IF NOT EXISTS 'PARTIALLY_DELIVERED'"))
                        await db.execute(text("ALTER TYPE orderstatus ADD VALUE IF NOT EXISTS 'DELIVERED'"))
                        await db.commit()
                        print("Startup: Updated orderstatus Enum (PostgreSQL)")
                    except Exception as e:
                        await db.rollback()
                        print(f"Startup: orderstatus Enum update skipped or failed: {e}")

                # 14-2. material_requirements table
                if is_sqlite:
                    r = await db.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name='material_requirements'"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE material_requirements (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                product_id INTEGER NOT NULL REFERENCES products(id),
                                order_id INTEGER REFERENCES sales_orders(id),
                                plan_id INTEGER REFERENCES production_plans(id),
                                required_quantity INTEGER NOT NULL,
                                current_stock INTEGER DEFAULT 0,
                                open_purchase_qty INTEGER DEFAULT 0,
                                shortage_quantity INTEGER NOT NULL,
                                status VARCHAR DEFAULT 'PENDING',
                                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                            )
                        """))
                        print("Startup: Created material_requirements table (SQLite)")
                    else:
                        # Check for missing columns in existing table
                        r = await db.execute(text("PRAGMA table_info(material_requirements)"))
                        cols = [c[1] for c in r.fetchall()]
                        if "plan_id" not in cols:
                            await db.execute(text("ALTER TABLE material_requirements ADD COLUMN plan_id INTEGER REFERENCES production_plans(id)"))
                            print("Startup: Added plan_id to material_requirements (SQLite)")
                else:
                    r = await db.execute(text("SELECT to_regclass('public.material_requirements')"))
                    if not r.scalar():
                        await db.execute(text("""
                            CREATE TABLE material_requirements (
                                id SERIAL PRIMARY KEY,
                                product_id INTEGER NOT NULL REFERENCES products(id),
                                order_id INTEGER REFERENCES sales_orders(id),
                                plan_id INTEGER REFERENCES production_plans(id),
                                required_quantity INTEGER NOT NULL,
                                current_stock INTEGER DEFAULT 0,
                                open_purchase_qty INTEGER DEFAULT 0,
                                shortage_quantity INTEGER NOT NULL,
                                status VARCHAR DEFAULT 'PENDING',
                                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                            )
                        """))
                        print("Startup: Created material_requirements table (Postgres)")
                    else:
                        # Check for missing columns in existing table
                        r = await db.execute(text("SELECT column_name FROM information_schema.columns WHERE table_name='material_requirements' AND column_name='plan_id'"))
                        if not r.scalar():
                            await db.execute(text("ALTER TABLE material_requirements ADD COLUMN plan_id INTEGER REFERENCES production_plans(id)"))
                            print("Startup: Added plan_id to material_requirements (Postgres)")
                
                await db.commit()
                # 15. Clean up existing consumable stock data (requested by user)
                try:
                    from cleanup_consumable_stocks import cleanup_consumable_stocks
                    await cleanup_consumable_stocks()
                except Exception as e:
                    print(f"Startup: Consumable stock cleanup failed: {e}")

                # [NEW] Fix missing purchase_type for consumables
                try:
                    from app.api.utils.purchasing import fix_purchase_type
                    await fix_purchase_type(db)
                except Exception as e:
                    print(f"Startup: Purchase type fix failed: {e}")

                # [NEW] Add spec/manufacturer/partner columns to consumable_purchase_waits
                try:
                    await db.execute(text("""
                        ALTER TABLE consumable_purchase_waits
                        ADD COLUMN IF NOT EXISTS requested_spec VARCHAR,
                        ADD COLUMN IF NOT EXISTS requested_manufacturer VARCHAR,
                        ADD COLUMN IF NOT EXISTS requested_partner_name VARCHAR
                    """))
                    await db.commit()
                    print("Startup: consumable_purchase_waits spec/manufacturer/partner columns added")
                except Exception as e:
                    await db.rollback()
                    print(f"Startup: consumable_purchase_waits column migration failed: {e}")

                # [NEW] Backfill missing stock_production_order_id on production_plans
                try:
                    await db.execute(text("""
                        UPDATE production_plans
                        SET stock_production_order_id = stock_productions.order_id
                        FROM stock_productions
                        WHERE production_plans.stock_production_id = stock_productions.id
                          AND production_plans.stock_production_order_id IS NULL
                          AND stock_productions.order_id IS NOT NULL;
                    """))
                    await db.commit()
                    print("Startup: Backfilled stock_production_order_id on production_plans")
                except Exception as e:
                    await db.rollback()
                    print(f"Startup: production_plans backfill failed: {e}")

                # [NEW] Add prior_used_hours to employee_annual_leaves
                try:
                    if is_sqlite:
                        eal_cols = await db.execute(text("PRAGMA table_info('employee_annual_leaves')"))
                        eal_cols_list = [row[1] for row in eal_cols.fetchall()]
                        if "prior_used_hours" not in eal_cols_list:
                            await db.execute(text("ALTER TABLE employee_annual_leaves ADD COLUMN prior_used_hours REAL DEFAULT 0.0"))
                            print("Startup: Added prior_used_hours to employee_annual_leaves (SQLite)")
                    else:
                        await db.execute(text("ALTER TABLE employee_annual_leaves ADD COLUMN IF NOT EXISTS prior_used_hours FLOAT DEFAULT 0.0"))
                        print("Startup: Added prior_used_hours to employee_annual_leaves (Postgres)")
                    await db.commit()
                except Exception as e:
                    await db.rollback()
                    print(f"Startup: employee_annual_leaves prior_used_hours migration failed (may already exist): {e}")
            except Exception as e:
                print(f"Startup: MRP auto-patch failed: {e}")
                await db.rollback()

            # work_log_items.attachment_file 컬럼 추가 (공정별 첨부사진)
            try:
                if is_sqlite:
                    wli_cols = await db.execute(text("PRAGMA table_info('work_log_items')"))
                    wli_cols_list = [row[1] for row in wli_cols.fetchall()]
                    if "attachment_file" not in wli_cols_list:
                        await db.execute(text("ALTER TABLE work_log_items ADD COLUMN attachment_file JSON"))
                        print("Startup: Added attachment_file to work_log_items (SQLite)")
                else:
                    await db.execute(text("ALTER TABLE work_log_items ADD COLUMN IF NOT EXISTS attachment_file JSONB"))
                    print("Startup: Added attachment_file to work_log_items (Postgres)")
                await db.commit()
            except Exception as e:
                await db.rollback()
                print(f"Startup: work_log_items attachment_file migration failed (may already exist): {e}")

            # 공장장 직책 직원의 user_type을 USER로 자동 정규화
            # (기존에 highRanks 자동 설정으로 ADMIN이 된 경우 수정)
            try:
                await db.execute(text(
                    "UPDATE staff SET user_type = 'USER' WHERE role LIKE '%공장장%' AND user_type = 'ADMIN'"
                ))
                await db.commit()
                print("Startup: Normalized 공장장 user_type to USER")
            except Exception as e:
                await db.rollback()
                print(f"Startup: 공장장 normalization failed: {e}")

            # companies.gemini_api_key 컬럼 추가 (챗봇 API 키 DB 보관용)
            try:
                if is_sqlite:
                    comp_cols = await db.execute(text("PRAGMA table_info('companies')"))
                    comp_cols_list = [row[1] for row in comp_cols.fetchall()]
                    if "gemini_api_key" not in comp_cols_list:
                        await db.execute(text("ALTER TABLE companies ADD COLUMN gemini_api_key VARCHAR"))
                        print("Startup: Added gemini_api_key to companies (SQLite)")
                else:
                    await db.execute(text("ALTER TABLE companies ADD COLUMN IF NOT EXISTS gemini_api_key VARCHAR"))
                    print("Startup: Added gemini_api_key to companies (Postgres)")
                await db.commit()
            except Exception as e:
                await db.rollback()
                print(f"Startup: companies gemini_api_key migration failed (may already exist): {e}")

            # delivery_histories.tax_invoice_date 컬럼 추가 (세금계산서 발행일 / 매출귀속 기준일)
            try:
                if is_sqlite:
                    dh_cols = await db.execute(text("PRAGMA table_info('delivery_histories')"))
                    dh_cols_list = [row[1] for row in dh_cols.fetchall()]
                    if "tax_invoice_date" not in dh_cols_list:
                        await db.execute(text("ALTER TABLE delivery_histories ADD COLUMN tax_invoice_date DATE"))
                        print("Startup: Added tax_invoice_date to delivery_histories (SQLite)")
                else:
                    await db.execute(text("ALTER TABLE delivery_histories ADD COLUMN IF NOT EXISTS tax_invoice_date DATE"))
                    await db.execute(text("CREATE INDEX IF NOT EXISTS idx_delivery_histories_tax_invoice_date ON delivery_histories(tax_invoice_date)"))
                    print("Startup: Added tax_invoice_date to delivery_histories (Postgres)")
                await db.commit()
            except Exception as e:
                await db.rollback()
                print(f"Startup: delivery_histories tax_invoice_date migration failed (may already exist): {e}")

            # calendar_events.notify_mode / notify_time 컬럼 추가 (일정 알림 옵션)
            try:
                if is_sqlite:
                    ce_cols = await db.execute(text("PRAGMA table_info('calendar_events')"))
                    ce_cols_list = [row[1] for row in ce_cols.fetchall()]
                    if "notify_mode" not in ce_cols_list:
                        await db.execute(text("ALTER TABLE calendar_events ADD COLUMN notify_mode VARCHAR(20) NOT NULL DEFAULT 'NONE'"))
                    if "notify_time" not in ce_cols_list:
                        await db.execute(text("ALTER TABLE calendar_events ADD COLUMN notify_time VARCHAR(10) NOT NULL DEFAULT '08:30'"))
                    print("Startup: Checked calendar_events notify columns (SQLite)")
                else:
                    await db.execute(text("ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS notify_mode VARCHAR(20) NOT NULL DEFAULT 'NONE'"))
                    await db.execute(text("ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS notify_time VARCHAR(10) NOT NULL DEFAULT '08:30'"))
                    print("Startup: Checked calendar_events notify columns (Postgres)")
                await db.commit()
            except Exception as e:
                await db.rollback()
                print(f"Startup: calendar_events notify columns migration failed (may already exist): {e}")

            # push_subscriptions.device_type / user_agent 컬럼 추가 (기기 식별 및 정리용)
            try:
                if is_sqlite:
                    ps_cols = await db.execute(text("PRAGMA table_info('push_subscriptions')"))
                    ps_cols_list = [row[1] for row in ps_cols.fetchall()]
                    if "device_type" not in ps_cols_list:
                        await db.execute(text("ALTER TABLE push_subscriptions ADD COLUMN device_type VARCHAR(30)"))
                    if "user_agent" not in ps_cols_list:
                        await db.execute(text("ALTER TABLE push_subscriptions ADD COLUMN user_agent VARCHAR(300)"))
                    print("Startup: Checked push_subscriptions device columns (SQLite)")
                else:
                    await db.execute(text("ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS device_type VARCHAR(30)"))
                    await db.execute(text("ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_agent VARCHAR(300)"))
                    print("Startup: Checked push_subscriptions device columns (Postgres)")
                await db.commit()
            except Exception as e:
                await db.rollback()
                print(f"Startup: push_subscriptions device columns migration failed (may already exist): {e}")


    except Exception as e:
        print(f"Startup: DB initialization crashed: {e}")

    # 서버 시작(콜드스타트/재기동) 직후 당일 미발송 공용관리 당번 및 공유일정 알림 1회 즉시 체크
    try:
        from app.core.scheduler import check_common_duties_and_notify, check_calendar_events_and_notify
        asyncio.create_task(check_common_duties_and_notify())
        asyncio.create_task(check_calendar_events_and_notify())
    except Exception as e:
        print(f"Startup: Initial duty/calendar notify check failed: {e}")




