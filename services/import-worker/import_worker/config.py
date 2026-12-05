import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Self


@dataclass(frozen=True)
class MinioSettings:
    url: str
    bucket: str
    access_key: str = field(repr=False)
    secret_key: str = field(repr=False)

    @classmethod
    def from_env(cls) -> Self | None:
        names = (
            "IMPORT_MINIO_URL",
            "IMPORT_MINIO_BUCKET",
            "IMPORT_MINIO_ACCESS_KEY",
            "IMPORT_MINIO_SECRET_KEY",
        )
        values = [os.getenv(name, "") for name in names]
        if not any(values):
            return None
        if not all(values):
            missing = ", ".join(
                name for name, value in zip(names, values, strict=True) if not value
            )
            raise ValueError(f"Для архива MinIO задайте: {missing}")
        return cls(*values)


@dataclass(frozen=True)
class Settings:
    database_url: str
    amqp_url: str
    upload_dir: Path
    max_upload_bytes: int = 32 * 1024**2
    clients_url: str | None = None
    operator_work_url: str | None = None
    errors_history_url: str | None = None
    minio: MinioSettings | None = None

    @classmethod
    def from_env(cls) -> Self:
        return cls(
            database_url=os.environ["IMPORT_DATABASE_URL"],
            amqp_url=os.environ["IMPORT_AMQP_URL"],
            upload_dir=Path(os.environ["IMPORT_UPLOAD_DIR"]),
            max_upload_bytes=int(os.environ.get("IMPORT_MAX_UPLOAD_BYTES", 32 * 1024**2)),
            clients_url=os.environ.get("IMPORT_LOCAL_CLIENTS_URL") or None,
            operator_work_url=os.environ.get("IMPORT_OPERATOR_WORK_URL") or None,
            errors_history_url=os.environ.get("IMPORT_ERRORS_HISTORY_URL") or None,
            minio=MinioSettings.from_env(),
        )
