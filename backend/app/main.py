"""FastAPI application entrypoint with CORS, versioned API routing, and 24-hour refresh scheduler."""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1.routes_admin import router as admin_router
from app.api.v1.routes_auth import router as auth_router
from app.api.v1.routes_chat import router as chat_router
from app.api.v1.routes_health import router as health_router
from app.core.config import get_settings
from app.core.container import get_container

logger = logging.getLogger("au_compass.main")


async def _periodic_refresh_loop() -> None:
    container = get_container()
    interval_seconds = container.settings.crawl_interval_hours * 3600
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await container.ingestion.run_refresh(
                mode="seed_snapshot",
                trigger="scheduled_24h",
            )
            container.orchestrator.refresh_index()
            logger.info("Completed scheduled 24h knowledge refresh.")
        except Exception as exc:
            logger.error("Scheduled refresh failed: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    container = get_container()
    task: asyncio.Task[None] | None = None
    if container.settings.app_env == "local":
        task = asyncio.create_task(_periodic_refresh_loop())
    try:
        yield
    finally:
        if task:
            task.cancel()


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version="1.0.0",
        description=(
            "AU Compass — Evidence-verified, multilingual conversational banking discovery API "
            "for AU Small Finance Bank public pages."
        ),
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    app.include_router(health_router)
    app.include_router(chat_router, prefix=f"/api/{settings.api_version}")
    app.include_router(auth_router, prefix=f"/api/{settings.api_version}")
    app.include_router(admin_router, prefix=f"/api/{settings.api_version}")
    return app


app = create_app()
