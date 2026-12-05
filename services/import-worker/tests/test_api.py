from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4
from zipfile import ZipFile

import httpx
import pytest
from conftest import WorkbookFactory
from openpyxl import load_workbook
from sqlalchemy.exc import SQLAlchemyError
from urllib3.exceptions import HTTPError

from import_worker.api import create_app
from import_worker.config import MinioSettings, Settings
from import_worker.database import ImportBatch, ImportError
from import_worker.error_report import XLSX_MEDIA_TYPE, errors_xlsx
from import_worker.models import ImportErrorRow, Status


def test_minio_requires_all_archive_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("URL", "BUCKET", "ACCESS_KEY", "SECRET_KEY"):
        monkeypatch.delenv(f"IMPORT_MINIO_{name}", raising=False)
    assert MinioSettings.from_env() is None

    monkeypatch.setenv("IMPORT_MINIO_URL", "https://minio.test")
    with pytest.raises(ValueError, match="IMPORT_MINIO_SECRET_KEY"):
        MinioSettings.from_env()


@pytest.mark.parametrize(
    ("params", "filename", "content", "code"),
    [
        (
            {"selected_quarter": "2026_Q5", "snapshot_date": "2026-04-10"},
            "a.xlsx",
            b"test",
            "INVALID_IMPORT_REQUEST",
        ),
        (
            {"selected_quarter": "2026_Q2", "snapshot_date": "2026-02-30"},
            "a.xlsx",
            b"test",
            "INVALID_IMPORT_REQUEST",
        ),
        ({"snapshot_date": "2026-04-10"}, "a.xlsx", b"test", "INVALID_IMPORT_REQUEST"),
        ({"selected_quarter": "2026_Q2"}, "a.xlsx", b"test", "INVALID_IMPORT_REQUEST"),
        (
            {"import_type": "REGISTRY", "selected_quarter": "2026_Q2"},
            "a.xlsx",
            b"test",
            "INVALID_IMPORT_REQUEST",
        ),
        (
            {"import_type": "REGISTRY", "snapshot_date": "2026-04-10"},
            "a.xlsx",
            b"test",
            "INVALID_IMPORT_REQUEST",
        ),
        (
            {"selected_quarter": "2026_Q2", "snapshot_date": "2026-04-10"},
            "a.xls",
            b"test",
            "INVALID_IMPORT_FILE",
        ),
        (
            {"selected_quarter": "2026_Q2", "snapshot_date": "2026-04-10"},
            "a.xlsx",
            b"test",
            "INVALID_IMPORT_FILE",
        ),
    ],
)
async def test_invalid_upload(
    tmp_path: Path, params: dict[str, str], filename: str, content: bytes, code: str
) -> None:
    app = create_app(Settings("postgresql+asyncpg://unused", "amqp://unused", tmp_path))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://import"
    ) as client:
        response = await client.post(
            "/internal/v1/imports",
            headers={"X-User-Id": str(uuid4())},
            data={"import_type": "SNAPSHOT", **params},
            files={"file": (filename, content)},
        )
    assert response.status_code == 400
    assert response.json()["code"] == code
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    ("suffix", "method"),
    [
        ("", "GET"),
        ("/errors.xlsx", "GET"),
        ("/rollback", "POST"),
    ],
)
@pytest.mark.parametrize("raw", ["1", "abc", "not-a-uuid"])
async def test_malformed_batch_id_reports_dedicated_error(
    tmp_path: Path, raw: str, suffix: str, method: str
) -> None:
    app = create_app(Settings("postgresql+asyncpg://unused", "amqp://unused", tmp_path))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://import"
    ) as client:
        response = await client.request(method, f"/internal/v1/imports/{raw}{suffix}")
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "INVALID_IMPORT_ID"
    assert body["message"] == "ID пакета должен быть UUID"


@pytest.mark.parametrize("valid", [False, True])
async def test_upload_discards_file_if_rejected_before_commit(
    tmp_path: Path, xlsx: WorkbookFactory, monkeypatch: pytest.MonkeyPatch, valid: bool
) -> None:
    insert = AsyncMock(side_effect=SQLAlchemyError("insert failed"))
    monkeypatch.setattr("import_worker.api.insert_batch", insert)
    if valid:
        content = xlsx({"Реестр": [["001"]]})
    else:
        with BytesIO() as output:
            with ZipFile(output, "w") as archive:
                archive.writestr("example.txt", "not a workbook")
            content = output.getvalue()
    app = create_app(Settings("postgresql+asyncpg://unused", "amqp://unused", tmp_path))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://import"
    ) as client:
        response = await client.post(
            "/internal/v1/imports",
            headers={"X-User-Id": str(uuid4())},
            data={"import_type": "REGISTRY"},
            files={"file": ("registry.xlsx", content)},
        )
    assert response.status_code == (503 if valid else 400)
    assert insert.await_count == int(valid)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    ("kind", "outcome", "status"),
    [
        ("REGISTRY", "accepted", 202),
        ("SNAPSHOT", "accepted", 202),
        ("REGISTRY", "invalid_file", 400),
        ("REGISTRY", "archive_error", 503),
        ("REGISTRY", "insert_error", 503),
        ("REGISTRY", "unknown_commit", 503),
    ],
)
async def test_archive_import_original(
    kind: str,
    outcome: str,
    status: int,
    tmp_path: Path,
    xlsx: WorkbookFactory,
    monkeypatch: pytest.MonkeyPatch,
    sessions: MagicMock,
    db: AsyncMock,
) -> None:
    content = b"not an XLSX" if outcome == "invalid_file" else xlsx({"Выгрузка": [["001"]]})
    minio = MagicMock()
    archived = {}
    monkeypatch.setattr("import_worker.storage.Minio", lambda *args, **kwargs: minio)
    monkeypatch.setattr("import_worker.api.async_sessionmaker", lambda *_: sessions)

    def save(bucket: str, key: str, filename: str, *, content_type: str) -> None:
        db.add.assert_not_called()
        assert bucket == "test-archive" and content_type == XLSX_MEDIA_TYPE
        archived[key] = Path(filename).read_bytes()
        if outcome == "archive_error":
            raise HTTPError("upload response lost")

    def discard(bucket: str, key: str) -> None:
        assert bucket == "test-archive"
        del archived[key]

    async def flush() -> None:
        if outcome == "insert_error":
            raise SQLAlchemyError("insert failed")
        batch = db.add.call_args.args[0]
        batch.status = Status.PROCESSING
        batch.total_rows = batch.success_count = batch.error_count = 0
        batch.created_at = datetime.now(UTC)

    minio.fput_object.side_effect = save
    minio.remove_object.side_effect = discard
    db.flush.side_effect = flush
    if outcome == "unknown_commit":
        sessions.begin.return_value.__aexit__.side_effect = SQLAlchemyError("commit response lost")

    settings = Settings(
        "postgresql+asyncpg://unused",
        "amqp://unused",
        tmp_path,
        minio=MinioSettings("https://minio.test", "test-archive", "access", "secret"),
    )
    data = {"import_type": kind}
    if kind == "SNAPSHOT":
        data.update(selected_quarter="2026_Q2", snapshot_date="2026-04-10")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(settings)), base_url="http://import"
    ) as client:
        response = await client.post(
            "/internal/v1/imports",
            headers={"X-User-Id": str(uuid4())},
            data=data,
            files={"file": ("original.xlsx", content)},
        )

    assert response.status_code == status, response.text
    if outcome in {"accepted", "unknown_commit"}:
        batch = db.add.call_args.args[0]
        assert archived == {f"imports/{batch.id}.xlsx": content}
        assert (tmp_path / f"{batch.id}.xlsx").read_bytes() == content
        minio.remove_object.assert_not_called()
    else:
        assert not archived
        assert not list(tmp_path.iterdir())
    if outcome in {"invalid_file", "archive_error"}:
        db.add.assert_not_called()
    if outcome == "invalid_file":
        minio.fput_object.assert_not_called()
    if status == 503:
        assert response.json()["code"] == "IMPORT_UNAVAILABLE"


def test_error_report_preserves_text_and_excel_row_number() -> None:
    content = errors_xlsx(
        [
            ImportErrorRow(sheet="=1+1", row_number=4, kcr_code="001", reason="Дубликат"),
            ImportErrorRow(sheet="#N/A", row_number=0, reason="=1+1"),
        ]
    )
    workbook = load_workbook(BytesIO(content), read_only=True)
    try:
        header, first, second = list(workbook.active.iter_rows())
        assert tuple(cell.value for cell in header) == (
            "Лист",
            "Строка Excel",
            "Код КЦР",
            "Причина",
        )
        assert tuple(cell.value for cell in first) == ("=1+1", 4, "001", "Дубликат")
        assert tuple(cell.value for cell in second) == ("#N/A", 0, None, "=1+1")
        assert (
            first[0].data_type
            == first[2].data_type
            == second[0].data_type
            == second[3].data_type
            == "s"
        )
    finally:
        workbook.close()


async def test_upload_report_download_and_rollback(
    tmp_path: Path,
    xlsx: WorkbookFactory,
    monkeypatch: pytest.MonkeyPatch,
    db: AsyncMock,
    sessions: MagicMock,
) -> None:
    monkeypatch.setattr("import_worker.api.async_sessionmaker", lambda *_: sessions)
    content = xlsx({"Срез": [["001", None, None, 8, 2]]})
    uploader = uuid4()

    async def populate_defaults() -> None:
        batch = db.add.call_args.args[0]
        batch.status = Status.PROCESSING
        batch.total_rows = batch.success_count = batch.error_count = 0
        batch.created_at = datetime.now(UTC)

    db.flush.side_effect = populate_defaults
    app = create_app(Settings("postgresql+asyncpg://unused", "amqp://unused", tmp_path))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://import"
    ) as client:
        response = await client.post(
            "/internal/v1/imports",
            headers={"X-User-Id": str(uploader)},
            data={
                "selected_quarter": "2026_Q2",
                "snapshot_date": "2026-04-10",
                "import_type": "SNAPSHOT",
            },
            files={"file": ("../snapshot.xlsx", content)},
        )
        assert response.status_code == 202, response.text
        batch = db.add.call_args.args[0]
        assert batch.uploaded_by == uploader
        assert batch.filename == "snapshot.xlsx"
        assert (tmp_path / f"{batch.id}.xlsx").read_bytes() == content
        assert response.json()["id"] == str(batch.id)

        url = f"/internal/v1/imports/{batch.id}"
        db.get.return_value = None
        assert (await client.get(url)).status_code == 404
        assert (await client.post(f"{url}/rollback")).status_code == 404

        db.get.side_effect = lambda model, _id: batch if model is ImportBatch else None
        batch.total_rows = batch.error_count = 1
        db.scalars.return_value = [ImportError(sheet="Срез", row_number=4, reason="Ошибка")]
        report = await client.get(url)
        assert report.status_code == 200
        assert report.json()["error_log"][0]["row_number"] == 4
        download = await client.get(f"{url}/errors.xlsx")
        assert download.headers["content-type"] == XLSX_MEDIA_TYPE
        assert download.headers["cache-control"] == "no-store"
        assert download.headers["content-disposition"].endswith(f'errors-{batch.id}.xlsx"')
        assert (await client.post(f"{url}/rollback")).status_code == 409

        batch.clients_applied_at = datetime.now(UTC)
        db.scalar.return_value = uuid4()
        assert (await client.post(f"{url}/rollback")).status_code == 409
        db.scalar.return_value = None
        response = await client.post(f"{url}/rollback")
        assert response.status_code == 503
        assert response.json()["code"] == "IMPORT_ROLLBACK_UNAVAILABLE"
