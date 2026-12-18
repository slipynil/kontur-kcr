import asyncio
import hashlib
import re
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from datetime import date
from pathlib import PurePosixPath
from typing import Annotated
from urllib.parse import quote
from uuid import UUID, uuid4

import httpx
from asyncpg import PostgresError
from fastapi import Depends, FastAPI, File, Form, Header, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from import_worker.broker import publish_pending
from import_worker.config import Settings
from import_worker.database import (
    ImportBatch,
    insert_batch,
    report,
    snapshot_original,
    snapshot_page,
)
from import_worker.error_report import XLSX_MEDIA_TYPE, errors_xlsx
from import_worker.models import (
    QUARTER_PATTERN,
    Batch,
    ImportParameters,
    ImportType,
    SnapshotImportPage,
)
from import_worker.rollback import RollbackProblem, execute_rollback, prepare_rollback, unavailable
from import_worker.storage import (
    ArchiveObjectNotFound,
    ArchiveUnavailable,
    InvalidUpload,
    UploadArchive,
    discard_upload,
    store_upload,
    upload_path,
)


class APIError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class RollbackRequest(BaseModel):
    operation_id: UUID | None = None


def error_response(error: APIError) -> JSONResponse:
    return JSONResponse(
        status_code=error.status, content={"code": error.code, "message": str(error)}
    )


async def require_archive_admin(
    x_user_id: Annotated[UUID | None, Header()] = None,
    x_user_role: Annotated[str | None, Header()] = None,
) -> None:
    # Identity headers are set by the trusted Gateway (ADR-0010).
    if x_user_id is None or x_user_role != "ADMIN":
        raise APIError(403, "FORBIDDEN", "Архив срезов доступен только администратору")


def original_disposition(batch_id: UUID, filename: str) -> str:
    fallback = f"snapshot-{batch_id}.xlsx"
    stem = PurePosixPath(filename.replace("\\", "/")).stem
    stem = re.sub(r"[^\w .()-]", "_", stem)[:120].strip(" .")
    encoded = quote(f"{stem}.xlsx" if stem else fallback, safe="")
    return f"""attachment; filename="{fallback}"; filename*=UTF-8''{encoded}"""


def verified_original(archive: UploadArchive, batch_id: UUID, digest: str, limit: int) -> bytes:
    content = archive.read_original(batch_id, limit)
    if hashlib.sha256(content).hexdigest() != digest:
        raise ArchiveUnavailable
    return content


def create_app(settings: Settings | None = None) -> FastAPI:
    config = settings or Settings.from_env()
    archive = UploadArchive(config.minio) if config.minio is not None else None
    engine = create_async_engine(config.database_url, pool_pre_ping=True, hide_parameters=True)
    sessions = async_sessionmaker(engine)
    reports = async_sessionmaker(engine.execution_options(isolation_level="REPEATABLE READ"))

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        publisher = asyncio.create_task(publish_pending(config.amqp_url, sessions))
        try:
            yield
        finally:
            publisher.cancel()
            with suppress(asyncio.CancelledError):
                await publisher
            await engine.dispose()

    app = FastAPI(title="Import API", lifespan=lifespan)

    @app.exception_handler(APIError)
    async def handle_api_error(_request: Request, error: APIError) -> JSONResponse:
        return error_response(error)

    @app.exception_handler(RequestValidationError)
    async def handle_validation(_request: Request, _error: RequestValidationError) -> JSONResponse:
        return error_response(
            APIError(400, "INVALID_IMPORT_REQUEST", "Проверьте параметры запроса")
        )

    @app.exception_handler(SQLAlchemyError)
    async def handle_database(_request: Request, _error: SQLAlchemyError) -> JSONResponse:
        return error_response(APIError(503, "IMPORT_UNAVAILABLE", "Import DB временно недоступна"))

    @app.post("/internal/v1/imports", status_code=202, operation_id="uploadImport")
    async def upload(
        file: Annotated[UploadFile, File()],
        user_id: Annotated[UUID, Header(alias="X-User-Id")],
        import_type: Annotated[ImportType, Form()],
        selected_quarter: Annotated[str | None, Form(pattern=QUARTER_PATTERN)] = None,
        snapshot_date: Annotated[str | None, Form(pattern=r"^\d{4}-\d{2}-\d{2}$")] = None,
    ) -> Batch:
        filename = PurePosixPath((file.filename or "").replace("\\", "/")).name
        if "\x00" in filename or not filename.lower().endswith(".xlsx"):
            raise APIError(400, "INVALID_IMPORT_FILE", "Требуется файл .xlsx")
        try:
            params = ImportParameters(
                selected_quarter=selected_quarter,
                import_type=import_type,
                snapshot_date=date.fromisoformat(snapshot_date) if snapshot_date else None,
            )
        except ValueError as exc:
            raise APIError(400, "INVALID_IMPORT_REQUEST", "Проверьте параметры запроса") from exc

        batch_id = uuid4()
        path = upload_path(config.upload_dir, batch_id)
        try:
            digest = await asyncio.to_thread(
                store_upload,
                file.file,
                path,
                config.max_upload_bytes,
            )
        except InvalidUpload as exc:
            raise APIError(400, "INVALID_IMPORT_FILE", str(exc)) from exc
        except OSError as exc:
            raise APIError(503, "IMPORT_UNAVAILABLE", "Хранилище файлов недоступно") from exc

        if archive is not None:
            try:
                await asyncio.to_thread(archive.save, path)
            except ArchiveUnavailable as exc:
                await asyncio.to_thread(discard_upload, path, archive)
                raise APIError(503, "IMPORT_UNAVAILABLE", "Архив исходников недоступен") from exc

        async with sessions.begin() as db:
            try:
                batch = await insert_batch(db, batch_id, user_id, filename, digest, params)
            except (SQLAlchemyError, OSError) as exc:
                # The commit can only start after leaving this block.
                await asyncio.to_thread(discard_upload, path, archive)
                raise APIError(503, "IMPORT_UNAVAILABLE", "Import DB временно недоступна") from exc
        return batch

    def batch_id_or_400(raw: str) -> UUID:
        # A dedicated code instead of the generic INVALID_IMPORT_REQUEST:
        # the report form must tell the user the expected UUID format.
        try:
            return UUID(raw)
        except ValueError:
            raise APIError(400, "INVALID_IMPORT_ID", "ID пакета должен быть UUID") from None

    async def batch_report(batch_id: UUID) -> Batch:
        async with reports.begin() as db:
            batch = await db.get(ImportBatch, batch_id)
            if batch is None:
                raise APIError(404, "IMPORT_NOT_FOUND", "Пакет не найден")
            return await report(db, batch)

    @asynccontextmanager
    async def archive_reader() -> AsyncIterator[AsyncSession]:
        # Connection failures may reach us before SQLAlchemy has wrapped the driver error.
        try:
            async with reports.begin() as db:
                yield db
        except (OSError, PostgresError) as exc:
            raise APIError(503, "IMPORT_UNAVAILABLE", "Import DB временно недоступна") from exc

    @app.get(
        "/internal/v1/imports/snapshots",
        operation_id="listSnapshotImports",
        dependencies=[Depends(require_archive_admin)],
    )
    async def list_snapshots(
        response: Response,
        page: Annotated[int, Query(ge=1, le=1_000_000)] = 1,
        page_size: Annotated[int, Query(ge=1, le=100)] = 20,
    ) -> SnapshotImportPage:
        response.headers["Cache-Control"] = "no-store"
        async with archive_reader() as db:
            return await snapshot_page(db, page, page_size)

    @app.get("/internal/v1/imports/{batch_id}", operation_id="getImport")
    async def get_import(batch_id: str) -> Batch:
        return await batch_report(batch_id_or_400(batch_id))

    @app.get(
        "/internal/v1/imports/{batch_id}/original.xlsx",
        operation_id="downloadImportOriginal",
        dependencies=[Depends(require_archive_admin)],
        response_class=Response,
        responses={
            200: {"content": {XLSX_MEDIA_TYPE: {"schema": {"type": "string", "format": "binary"}}}}
        },
    )
    async def download_original(batch_id: str) -> Response:
        key = batch_id_or_400(batch_id)
        async with archive_reader() as db:
            metadata = await snapshot_original(db, key)
        # Never use the temporary worker copy, even if an old archive object is missing.
        try:
            if metadata is None:
                raise ArchiveObjectNotFound
            if archive is None:
                raise ArchiveUnavailable
            filename, digest = metadata
            content = await asyncio.to_thread(
                verified_original, archive, key, digest, config.max_upload_bytes
            )
        except ArchiveObjectNotFound as exc:
            raise APIError(404, "IMPORT_ORIGINAL_NOT_FOUND", "Исходник среза не найден") from exc
        except ArchiveUnavailable as exc:
            raise APIError(503, "IMPORT_UNAVAILABLE", "Архив исходников недоступен") from exc
        return Response(
            content=content,
            media_type=XLSX_MEDIA_TYPE,
            headers={
                "Content-Disposition": original_disposition(key, filename),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.get(
        "/internal/v1/imports/{batch_id}/errors.xlsx",
        operation_id="downloadImportErrors",
        response_class=Response,
        responses={
            200: {"content": {XLSX_MEDIA_TYPE: {"schema": {"type": "string", "format": "binary"}}}}
        },
    )
    async def download_errors(batch_id: str) -> Response:
        batch = await batch_report(batch_id_or_400(batch_id))
        content = await asyncio.to_thread(errors_xlsx, batch.error_log)
        return Response(
            content=content,
            media_type=XLSX_MEDIA_TYPE,
            headers={
                "Content-Disposition": f'attachment; filename="import-errors-{batch_id}.xlsx"',
                "Cache-Control": "no-store",
            },
        )

    @app.post("/internal/v1/imports/{batch_id}/rollback", operation_id="rollbackImport")
    async def rollback(
        batch_id: str,
        command: RollbackRequest | None = None,
        user_id: Annotated[UUID | None, Header(alias="X-User-Id")] = None,
    ) -> Batch:
        batch_id = batch_id_or_400(batch_id)
        try:
            async with AsyncExitStack() as stack:
                clients = work = None
                if config.clients_url:
                    clients = await stack.enter_async_context(
                        httpx.AsyncClient(base_url=config.clients_url, timeout=20)
                    )
                if config.operator_work_url:
                    work = await stack.enter_async_context(
                        httpx.AsyncClient(base_url=config.operator_work_url, timeout=20)
                    )
                async with sessions.begin() as db:
                    result = await prepare_rollback(
                        db,
                        batch_id,
                        user_id,
                        command.operation_id if command else None,
                        clients,
                        work,
                    )
                if result is not None:
                    return result
                if clients is None:
                    raise unavailable()
                return await execute_rollback(sessions, batch_id, clients, work)
        except RollbackProblem as exc:
            raise APIError(exc.status, exc.code, str(exc)) from exc
        except (httpx.HTTPError, ValueError) as exc:
            error = unavailable()
            raise APIError(error.status, error.code, str(error)) from exc

    return app
