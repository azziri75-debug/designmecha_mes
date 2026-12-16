from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from typing import Any
import asyncio
from app.api import deps
from app.models.basics import Staff
from app.models.notification import PushSubscription
from app.schemas.notification import PushSubscriptionCreate, PushUnsubscribeRequest
from app.core.config import settings

router = APIRouter()

@router.get("/vapid-public-key")
async def get_vapid_public_key() -> Any:
    """프론트엔드에 VAPID 퍼블릭 키 제공"""
    return {"public_key": settings.VAPID_PUBLIC_KEY_STR}

@router.post("/subscribe")
async def subscribe_push_notification(
    sub_in: PushSubscriptionCreate,
    request: Request,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """디바이스의 푸시 알림 구독 정보를 저장합니다."""
    device_info = (sub_in.device_type or "Unknown")[:30]
    ua = (sub_in.user_agent or request.headers.get("user-agent") or "")[:300]
    print(f"[DEBUG] Push subscription request for user {current_user.id} ({current_user.name}) from {device_info}")

    # 이미 같은 endpoint가 있는지 확인
    result = await db.execute(select(PushSubscription).where(PushSubscription.endpoint == sub_in.endpoint))
    existing_sub = result.scalars().first()

    if existing_sub:
        staff_changed = existing_sub.staff_id != current_user.id
        existing_sub.staff_id = current_user.id
        existing_sub.p256dh = sub_in.p256dh
        existing_sub.auth = sub_in.auth
        existing_sub.device_type = device_info
        if ua:
            existing_sub.user_agent = ua
        await db.commit()
        print(f"[DEBUG] Updated existing subscription for user {current_user.id} (staff_changed={staff_changed})")
        # 페이지 새로고침마다 중복 트리거되는 것을 막기 위해 계정 전환 시에만 지연 알림 체크
        if staff_changed:
            try:
                from app.core.scheduler import check_common_duties_and_notify, check_calendar_events_and_notify
                asyncio.create_task(check_common_duties_and_notify())
                asyncio.create_task(check_calendar_events_and_notify())
            except Exception as e:
                print(f"[DEBUG] Deferred duty/calendar notify trigger failed: {e}")
        return {"status": "updated"}

    new_sub = PushSubscription(
        staff_id=current_user.id,
        endpoint=sub_in.endpoint,
        p256dh=sub_in.p256dh,
        auth=sub_in.auth,
        device_type=device_info,
        user_agent=ua or None,
    )
    db.add(new_sub)
    await db.commit()
    print(f"[DEBUG] Created NEW subscription for user {current_user.id} ({device_info})")

    count_res = await db.execute(select(func.count(PushSubscription.id)).where(PushSubscription.staff_id == current_user.id))
    print(f"[DEBUG] User {current_user.id} ({current_user.name}) now has {count_res.scalar()} total device(s) registered.")

    try:
        from app.core.scheduler import check_common_duties_and_notify, check_calendar_events_and_notify
        asyncio.create_task(check_common_duties_and_notify())
        asyncio.create_task(check_calendar_events_and_notify())
    except Exception as e:
        print(f"[DEBUG] Deferred duty/calendar notify trigger failed: {e}")

    return {"status": "created"}


@router.post("/unsubscribe")
async def unsubscribe_push_notification(
    payload: PushUnsubscribeRequest,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
) -> Any:
    """현재 기기(endpoint) 또는 내 모든 기기의 푸시 구독을 삭제합니다."""
    if payload.all_devices:
        res = await db.execute(
            select(PushSubscription).where(PushSubscription.staff_id == current_user.id)
        )
    elif payload.endpoint:
        res = await db.execute(
            select(PushSubscription).where(
                PushSubscription.endpoint == payload.endpoint,
                PushSubscription.staff_id == current_user.id,
            )
        )
    else:
        return {"status": "noop", "removed": 0}

    subs = res.scalars().all()
    for s in subs:
        await db.delete(s)
    if subs:
        await db.commit()
    return {"status": "unsubscribed", "removed": len(subs)}


@router.get("/status")
async def get_push_status(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """현재 로그인 사용자의 푸시 구독 상태 및 기기별 구독 수를 반환합니다."""
    rows = (
        await db.execute(
            select(PushSubscription.device_type).where(PushSubscription.staff_id == current_user.id)
        )
    ).all()
    mobile_cnt = sum(1 for (dt,) in rows if (dt or "").lower() == "mobile")
    desktop_cnt = len(rows) - mobile_cnt
    return {
        "subscribed_devices": len(rows),
        "mobile_devices": mobile_cnt,
        "desktop_devices": desktop_cnt,
        "vapid_configured": bool(settings.VAPID_PUBLIC_KEY_STR and settings.VAPID_PRIVATE_KEY_STR),
    }


@router.post("/test")
async def send_test_push(
    current_user: Staff = Depends(deps.get_current_user)
) -> Any:
    """현재 로그인 사용자의 등록된 모든 기기에 테스트 푸시 알림을 발송합니다."""
    from app.utils.push import send_push_notification
    result = await send_push_notification(
        user_id=current_user.id,
        title="[테스트 알림] DESIGNMECHA MES",
        body=f"{current_user.name}님, 푸시 알림이 정상 동작하고 있습니다.",
        url="/attendance",
        ttl=300,
        topic="test-push",
        tag="test-push",
    )
    return result
