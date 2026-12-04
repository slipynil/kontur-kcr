from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, Query, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue
from sqlalchemy import Engine, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from client_history.database import AssistantSessionRow
from client_history.errors import HistoryError
from client_history.models import KcrCode
from client_history.upstreams import Registry

UserRole = Literal["ADMIN", "OPERATOR"]


class AssistantMessage(BaseModel):
    id: Annotated[str, Field(min_length=1)]
    role: Literal["user", "assistant"]
    parts: Annotated[list[dict[str, JsonValue]], Field(min_length=1)]


class AssistantReply(AssistantMessage):
    role: Literal["assistant"]


class TurnWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kcr_code: KcrCode
    session_key: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    input: AssistantMessage
    response: AssistantReply | None = None


class AssistantTurn(BaseModel):
    id: UUID
    input: AssistantMessage
    response: AssistantReply | None


class SessionSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    kcr_code: str
    user_role: UserRole
    created_at: datetime
    updated_at: datetime


class SessionDetail(SessionSummary):
    turns: list[AssistantTurn]


class SessionPage(BaseModel):
    items: list[SessionSummary]
    page: int
    page_size: int
    total: int


class AssistantSessions:
    def __init__(self, engine: Engine, registry: Registry) -> None:
        self.engine = engine
        self.registry = registry

    def _require_client(self, code: str) -> None:
        if self.registry.exists(code) is False:
            raise HistoryError(404, "CLIENT_NOT_FOUND", "Клиент не найден")

    def save(self, owner: UUID, role: UserRole, turn_id: UUID, body: TurnWrite) -> None:
        if body.response is None:
            self._require_client(body.kcr_code)
        conditions = (
            AssistantSessionRow.kcr_code == body.kcr_code,
            AssistantSessionRow.user_id == owner,
            AssistantSessionRow.session_key == body.session_key,
        )
        incoming = AssistantTurn(id=turn_id, input=body.input, response=body.response).model_dump(
            mode="json"
        )
        with Session(self.engine) as db, db.begin():
            if body.response is None:
                db.execute(
                    insert(AssistantSessionRow)
                    .values(
                        id=uuid4(),
                        user_id=owner,
                        user_role=role,
                        kcr_code=body.kcr_code,
                        session_key=body.session_key,
                        turns=[],
                    )
                    .on_conflict_do_nothing(constraint="uq_assistant_sessions_key")
                )
            row = db.scalar(select(AssistantSessionRow).where(*conditions).with_for_update())
            if row is None:
                raise HistoryError(404, "NOT_FOUND", "Запрос чата не найден")
            turns = list(row.turns)
            for index, known in enumerate(turns):
                if known["id"] != incoming["id"]:
                    continue
                if known["input"] != incoming["input"] or (
                    known["response"] is not None
                    and body.response is not None
                    and known["response"] != incoming["response"]
                ):
                    raise HistoryError(409, "ASSISTANT_TURN_CONFLICT", "Запрос чата уже сохранён")
                if body.response is None or known["response"] is not None:
                    return
                turns[index] = incoming
                break
            else:
                if body.response is not None:
                    raise HistoryError(404, "NOT_FOUND", "Запрос чата не найден")
                turns.append(incoming)
            row.turns = turns
            row.updated_at = func.clock_timestamp()

    def list(self, owner: UUID, code: str, page: int, size: int) -> SessionPage:
        self._require_client(code)
        row = AssistantSessionRow
        conditions = (row.kcr_code == code, row.user_id == owner)
        with Session(self.engine) as db:
            total = db.scalar(select(func.count()).select_from(row).where(*conditions))
            results = db.execute(
                select(row.id, row.kcr_code, row.user_role, row.created_at, row.updated_at)
                .where(*conditions)
                .order_by(row.updated_at.desc(), row.id.desc())
                .limit(size)
                .offset((page - 1) * size)
            ).mappings()
            return SessionPage(
                items=[SessionSummary.model_validate(result) for result in results],
                page=page,
                page_size=size,
                total=total or 0,
            )

    def get(self, owner: UUID, code: str, session_id: UUID) -> SessionDetail:
        self._require_client(code)
        row = AssistantSessionRow
        with Session(self.engine) as db:
            stored = db.scalar(
                select(row).where(
                    row.id == session_id,
                    row.kcr_code == code,
                    row.user_id == owner,
                )
            )
            if stored is None:
                raise HistoryError(404, "NOT_FOUND", "Сессия чата не найдена")
            return SessionDetail.model_validate(stored)


def identity(
    x_user_id: Annotated[UUID | None, Header()] = None,
    x_user_role: Annotated[str | None, Header()] = None,
) -> tuple[UUID, UserRole]:
    if x_user_id is None or x_user_role not in ("ADMIN", "OPERATOR"):
        raise HistoryError(403, "FORBIDDEN", "Недостаточно прав")
    return x_user_id, x_user_role


Identity = Annotated[tuple[UUID, UserRole], Depends(identity)]
router = APIRouter(prefix="/internal/v1")


@router.put(
    "/assistant/sessions/turns/{turn_id}", operation_id="saveAssistantTurn", status_code=204
)
def save_turn(request: Request, turn_id: UUID, body: TurnWrite, who: Identity) -> None:
    request.app.state.assistant_sessions.save(*who, turn_id, body)


@router.get(
    "/clients/{kcr_code:path}/assistant/sessions",
    operation_id="listAssistantSessions",
    response_model=SessionPage,
)
def list_sessions(
    request: Request,
    kcr_code: KcrCode,
    who: Identity,
    page: Annotated[int, Query(ge=1, le=1_000_000)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> SessionPage:
    return request.app.state.assistant_sessions.list(who[0], kcr_code, page, page_size)


@router.get(
    "/clients/{kcr_code:path}/assistant/sessions/{session_id}",
    operation_id="getAssistantSession",
    response_model=SessionDetail,
)
def get_session(
    request: Request,
    kcr_code: KcrCode,
    session_id: UUID,
    who: Identity,
) -> SessionDetail:
    return request.app.state.assistant_sessions.get(who[0], kcr_code, session_id)
