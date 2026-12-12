import hashlib
import logging
import os
from contextlib import ExitStack, suppress
from io import BytesIO
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlsplit
from uuid import UUID
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from minio import Minio
from minio.error import MinioException, S3Error
from urllib3 import PoolManager, Timeout
from urllib3.exceptions import HTTPError

from import_worker.config import MinioSettings
from import_worker.error_report import XLSX_MEDIA_TYPE

logger = logging.getLogger(__name__)


class InvalidUpload(ValueError):
    pass


class ArchiveUnavailable(Exception):
    pass


class ArchiveObjectNotFound(Exception):
    pass


class UploadArchive:
    def __init__(self, settings: MinioSettings) -> None:
        url = urlsplit(settings.url)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username is not None
            or url.path not in {"", "/"}
            or url.query
            or url.fragment
        ):
            raise ValueError("IMPORT_MINIO_URL должен содержать только схему HTTP(S), хост и порт")
        self.bucket = settings.bucket
        self.client = Minio(
            url.netloc,
            access_key=settings.access_key,
            secret_key=settings.secret_key,
            secure=url.scheme == "https",
            http_client=PoolManager(timeout=Timeout(connect=3, read=15), retries=False),
        )

    def save(self, path: Path) -> None:
        try:
            self.client.fput_object(
                self.bucket, f"imports/{path.name}", str(path), content_type=XLSX_MEDIA_TYPE
            )
        except (MinioException, HTTPError, OSError, ValueError) as exc:
            raise ArchiveUnavailable from exc

    def read_original(self, batch_id: UUID, max_bytes: int) -> bytes:
        if max_bytes <= 0:
            raise ArchiveUnavailable
        try:
            with ExitStack() as stack:
                response = self.client.get_object(self.bucket, f"imports/{batch_id}.xlsx")
                stack.callback(response.release_conn)
                stack.callback(response.close)
                data = BytesIO()
                while True:
                    # Read one byte past the limit to distinguish exact size from truncation.
                    remaining = max_bytes - data.tell()
                    chunk = response.read(min(1024**2, remaining + 1), decode_content=False)
                    if not chunk:
                        if not data.tell():
                            raise ArchiveUnavailable
                        return data.getvalue()
                    if len(chunk) > remaining:
                        raise ArchiveUnavailable
                    data.write(chunk)
        except S3Error as exc:
            if exc.code == "NoSuchKey":
                raise ArchiveObjectNotFound from exc
            raise ArchiveUnavailable from exc
        except (MinioException, HTTPError, OSError, ValueError, ParseError) as exc:
            raise ArchiveUnavailable from exc

    def discard(self, path: Path) -> None:
        try:
            self.client.remove_object(self.bucket, f"imports/{path.name}")
        except (MinioException, HTTPError, OSError, ValueError) as exc:
            logger.warning(
                "Не удалось удалить объект пакета %s (%s)", path.stem, type(exc).__name__
            )


def discard_upload(path: Path, archive: UploadArchive | None) -> None:
    with suppress(OSError):
        path.unlink(missing_ok=True)
    if archive is not None:
        archive.discard(path)


def upload_path(root: Path, batch_id: UUID) -> Path:
    return root / f"{batch_id}.xlsx"


def store_upload(source: BinaryIO, path: Path, limit: int) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".part")
    digest = hashlib.sha256()
    size = 0
    try:
        with temporary.open("xb") as output:
            while chunk := source.read(1024**2):
                if not size and not chunk.startswith(b"PK\x03\x04"):
                    raise InvalidUpload("Файл должен быть книгой XLSX")
                size += len(chunk)
                if size > limit:
                    raise InvalidUpload("Файл превышает допустимый размер")
                digest.update(chunk)
                output.write(chunk)
            if not size:
                raise InvalidUpload("Файл пуст")
            output.flush()
            os.fsync(output.fileno())
        try:
            with ZipFile(temporary) as archive:
                archive.getinfo("[Content_Types].xml")
                archive.getinfo("xl/workbook.xml")
        except (BadZipFile, KeyError) as exc:
            raise InvalidUpload("Файл должен быть книгой XLSX") from exc
        temporary.replace(path)
        if os.name != "nt":
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)
    return digest.hexdigest()
