import hashlib
from datetime import UTC, date, datetime
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote, unquote
from uuid import UUID, uuid4

import httpx
import pytest
from asyncpg import InvalidPasswordError
from conftest import SNAPSHOT_HEADER, WorkbookFactory
from sqlalchemy import Column, MetaData, Table, create_engine
from sqlalchemy.exc import SQLAlchemyError
from urllib3 import HTTPResponse

from import_worker.api import create_app
from import_worker.config import MinioSettings, Settings
from import_worker.database import ImportBatch
from import_worker.error_report import XLSX_MEDIA_TYPE
from import_worker.models import Status
from import_worker.storage import ArchiveObjectNotFound, ArchiveUnavailable

ADMIN = {"X-User-Id": str(uuid4()), "X-User-Role": "ADMIN"}
IMPORTS = "/internal/v1/imports"
LIST = f"{IMPORTS}/snapshots"
MINIO = MinioSettings("https://minio.test", "archive", "access", "secret")


@pytest.fixture
def journal(db: AsyncMock):
    # Execute the real filters, projections, ordering and pagination over synthetic rows.
    fields = (
        ImportBatch.id,
        ImportBatch.import_type,
        ImportBatch.filename,
        ImportBatch.file_sha256,
        ImportBatch.selected_quarter,
        ImportBatch.snapshot_date,
        ImportBatch.status,
        ImportBatch.created_at,
    )
    table = Table("import_batches", MetaData(), *(Column(c.key, c.type) for c in fields))
    with create_engine("sqlite://").connect() as conn:
        table.create(conn)
        db.execute.side_effect = conn.execute
        db.scalar.side_effect = conn.scalar

        def add(batch: ImportBatch) -> None:
            conn.execute(table.insert(), {c.key: getattr(batch, c.key) for c in fields})

        yield add


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sessions: MagicMock):
    monkeypatch.setattr("import_worker.api.async_sessionmaker", lambda *_: sessions)

    def create(minio: MinioSettings | None = MINIO):
        config = Settings("postgresql+asyncpg://unused", "amqp://unused", tmp_path, minio=minio)
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=create_app(config)), base_url="http://import"
        )

    return create


async def test_archive_roundtrip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, xlsx: WorkbookFactory, db, journal, client
) -> None:
    minio = MagicMock()
    monkeypatch.setattr("import_worker.storage.Minio", lambda *args, **kwargs: minio)
    objects = {}

    def save(bucket, key, filename, **kwargs):
        objects[bucket, key] = Path(filename).read_bytes()

    def read(bucket, key):
        return HTTPResponse(body=BytesIO(objects[bucket, key]), preload_content=False)

    def flush():
        batch = db.add.call_args.args[0]
        batch.status = Status.PROCESSING
        batch.total_rows = batch.success_count = batch.error_count = 0
        batch.created_at = datetime.now(UTC)
        journal(batch)

    db.flush.side_effect = flush
    minio.fput_object.side_effect = save
    minio.get_object.side_effect = read
    originals = {}
    async with client() as api:
        for value in (1, 2):
            content = xlsx({"Срез": [SNAPSHOT_HEADER, ["001", 5, value]]})
            upload = await api.post(
                IMPORTS,
                headers=ADMIN,
                data={
                    "import_type": "SNAPSHOT",
                    "selected_quarter": "2026_Q1",
                    "snapshot_date": "2026-03-30",
                },
                files={"file": ("../Срез 1.xlsx", content)},
            )
            assert upload.status_code == 202
            batch_id = upload.json()["id"]
            originals[batch_id] = content
            (tmp_path / f"{batch_id}.xlsx").unlink()  # worker cleanup

        page = await api.get(LIST, headers=ADMIN)
        assert page.headers["cache-control"] == "no-store"
        assert [row["id"] for row in page.json()["items"]] == list(reversed(originals))
        assert page.json()["total"] == 2
        minio.get_object.assert_not_called()
        minio.stat_object.assert_not_called()
        for batch_id, content in originals.items():
            response = await api.get(f"{IMPORTS}/{batch_id}/original.xlsx", headers=ADMIN)
            assert response.content == content
            assert response.headers["content-type"] == XLSX_MEDIA_TYPE
            assert response.headers["cache-control"] == "no-store"
            assert response.headers["x-content-type-options"] == "nosniff"
            assert response.headers["content-disposition"] == (
                f'attachment; filename="snapshot-{batch_id}.xlsx"; '
                f"filename*=UTF-8''{quote('Срез 1.xlsx')}"
            )


async def test_snapshot_history_and_access(
    client, journal, monkeypatch: pytest.MonkeyPatch, xlsx: WorkbookFactory
) -> None:
    content = xlsx({"Срез": [SNAPSHOT_HEADER]})
    read = MagicMock(return_value=content)
    monkeypatch.setattr("import_worker.storage.UploadArchive.read_original", read)
    for i, status in enumerate(Status, 1):
        journal(
            ImportBatch(
                id=UUID(int=i),
                import_type="SNAPSHOT",
                filename='..\\Срез"\r\n:X-Test.xlsx',
                selected_quarter="2026_Q2",
                snapshot_date=date(2026, 4, 10),
                created_at=datetime(2026, 4, 11, tzinfo=UTC),
                status=status,
                file_sha256=hashlib.sha256(content).hexdigest(),
            )
        )
    registry = uuid4()
    journal(ImportBatch(id=registry, import_type="REGISTRY", file_sha256="hash"))
    async with client() as api:
        page = (await api.get(LIST, params={"page": 2, "page_size": 2}, headers=ADMIN)).json()
        assert (page["page"], page["page_size"], page["total"]) == (2, 2, 4)
        assert [row["id"] for row in page["items"]] == [str(UUID(int=i)) for i in (2, 1)]
        assert set(page["items"][0]) == {
            "id",
            "filename",
            "selected_quarter",
            "snapshot_date",
            "status",
            "created_at",
        }
        assert (await api.get(LIST, params={"page": 3}, headers=ADMIN)).json()["items"] == []
        missing = []
        for key in (uuid4(), registry):
            response = await api.get(f"{IMPORTS}/{key}/original.xlsx", headers=ADMIN)
            assert response.status_code == 404
            missing.append(response.json())
        assert missing[0] == missing[1]
        read.assert_not_called()
        for i in range(1, 5):
            response = await api.get(f"{IMPORTS}/{UUID(int=i)}/original.xlsx", headers=ADMIN)
            assert response.content == content
            name = unquote(response.headers["content-disposition"].split("''")[1])
            assert name == "Срез____X-Test.xlsx"


@pytest.mark.parametrize(
    ("outcome", "status", "code"),
    [
        ("legacy", 404, "IMPORT_ORIGINAL_NOT_FOUND"),
        ("expired", 404, "IMPORT_ORIGINAL_NOT_FOUND"),
        ("disabled", 503, "IMPORT_UNAVAILABLE"),
        ("mismatch", 503, "IMPORT_UNAVAILABLE"),
        ("outage", 503, "IMPORT_UNAVAILABLE"),
        ("db_error", 503, "IMPORT_UNAVAILABLE"),
    ],
)
async def test_original_errors(
    outcome, status, code, client, db, journal, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = uuid4()
    journal(
        ImportBatch(
            id=key,
            import_type="SNAPSHOT",
            filename="snapshot.xlsx",
            file_sha256=None if outcome == "legacy" else hashlib.sha256(b"original").hexdigest(),
        )
    )
    (tmp_path / f"{key}.xlsx").write_bytes(b"original")
    read = MagicMock(return_value=b"changed")
    if outcome == "db_error":
        db.execute.side_effect = SQLAlchemyError("details")
    if outcome == "expired":
        read.side_effect = ArchiveObjectNotFound("details")
    if outcome == "outage":
        read.side_effect = ArchiveUnavailable("details")
    monkeypatch.setattr("import_worker.storage.UploadArchive.read_original", read)
    async with client(None if outcome == "disabled" else MINIO) as api:
        response = await api.get(f"{IMPORTS}/{key}/original.xlsx", headers=ADMIN)
        assert response.status_code == status
        assert response.json()["code"] == code
        assert "details" not in response.text
        if outcome in {"legacy", "disabled", "db_error"}:
            read.assert_not_called()


@pytest.mark.parametrize("error", [ConnectionRefusedError, InvalidPasswordError])
async def test_archive_handles_connection_errors(client, sessions, error) -> None:
    sessions.begin.return_value.__aenter__.side_effect = error("private connection details")
    async with client() as api:
        for path in (LIST, f"{IMPORTS}/{uuid4()}/original.xlsx"):
            response = await api.get(path, headers=ADMIN)
            assert response.status_code == 503
            assert response.json()["code"] == "IMPORT_UNAVAILABLE"
            assert "private" not in response.text


async def test_archive_requires_admin_and_valid_parameters(client, db) -> None:
    async with client() as api:
        for path in (LIST, f"{IMPORTS}/{uuid4()}/original.xlsx"):
            for headers in ({}, {"X-User-Role": "ADMIN"}, {**ADMIN, "X-User-Role": "OPERATOR"}):
                response = await api.get(path, headers=headers)
                assert response.status_code == 403
                assert response.json()["code"] == "FORBIDDEN"
        for query in ("page=0", "page=1000001", "page_size=101", "page_size=-1", "page=a"):
            response = await api.get(f"{LIST}?{query}", headers=ADMIN)
            assert response.status_code == 400
            assert response.json()["code"] == "INVALID_IMPORT_REQUEST"
        response = await api.get(f"{IMPORTS}/bad-id/original.xlsx", headers=ADMIN)
        assert response.status_code == 400
        assert response.json()["code"] == "INVALID_IMPORT_ID"
    db.scalar.assert_not_awaited()
    db.execute.assert_not_awaited()
