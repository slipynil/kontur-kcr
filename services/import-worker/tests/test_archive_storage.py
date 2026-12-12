from io import BytesIO
from unittest.mock import MagicMock, call
from uuid import uuid4

import pytest
from minio import Minio
from minio.error import S3Error
from urllib3.exceptions import HTTPError
from urllib3.response import HTTPResponse

from import_worker.config import MinioSettings
from import_worker.storage import ArchiveObjectNotFound, ArchiveUnavailable, UploadArchive


@pytest.fixture
def archive() -> UploadArchive:
    store = UploadArchive(MinioSettings("https://silo.test", "archive", "access", "secret"))
    store.client = MagicMock(spec=Minio)
    return store


def test_read_exact_limit_and_release_connection(archive: UploadArchive) -> None:
    batch_id = uuid4()
    content = b"x" * (1024**2 + 5)
    response = archive.client.get_object.return_value
    response.read.side_effect = [content[:-5], content[-5:], b""]

    assert archive.read_original(batch_id, len(content)) == content
    archive.client.get_object.assert_called_once_with("archive", f"imports/{batch_id}.xlsx")
    assert response.method_calls == [
        call.read(1024**2, decode_content=False),
        call.read(6, decode_content=False),
        call.read(1, decode_content=False),
        call.close(),
        call.release_conn(),
    ]


@pytest.mark.parametrize("limit", [0, -1])
def test_invalid_limit_never_reads(archive: UploadArchive, limit: int) -> None:
    with pytest.raises(ArchiveUnavailable):
        archive.read_original(uuid4(), limit)
    archive.client.get_object.assert_not_called()


@pytest.mark.parametrize("content", [b"", b"123456789"])
def test_invalid_size_closes_without_reading_whole_object(
    archive: UploadArchive, content: bytes
) -> None:
    stream = BytesIO(content)
    response = archive.client.get_object.return_value
    response.read.side_effect = lambda size, **kwargs: stream.read(size)
    with pytest.raises(ArchiveUnavailable):
        archive.read_original(uuid4(), 3)
    assert stream.tell() <= 4
    response.close.assert_called_once_with()
    response.release_conn.assert_called_once_with()


@pytest.mark.parametrize("where", ["read", "close"])
def test_partial_or_failed_read_is_not_returned(archive: UploadArchive, where: str) -> None:
    response = archive.client.get_object.return_value
    response.read.side_effect = [b"part", HTTPError() if where == "read" else b""]
    if where == "close":
        response.close.side_effect = OSError()
    with pytest.raises(ArchiveUnavailable):
        archive.read_original(uuid4(), 16)
    response.close.assert_called_once_with()
    response.release_conn.assert_called_once_with()


@pytest.mark.parametrize(
    ("code", "error"),
    [
        ("NoSuchKey", ArchiveObjectNotFound),
        ("NoSuchBucket", ArchiveUnavailable),
        ("AccessDenied", ArchiveUnavailable),
        ("InternalError", ArchiveUnavailable),
    ],
)
def test_only_absent_object_is_not_found(
    archive: UploadArchive, code: str, error: type[Exception]
) -> None:
    archive.client.get_object.side_effect = S3Error(
        HTTPResponse(), code, "internal detail", None, None, None
    )
    with pytest.raises(error) as exc:
        archive.read_original(uuid4(), 16)
    assert "internal detail" not in str(exc.value)
